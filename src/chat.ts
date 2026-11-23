// SPDX-License-Identifier: MIT
import { type ChatRequest, type ChatStreamEvent, type ContentPart, type Message, type ToolDescriptor } from "@tinlynk/protocol";
import { type ProviderConfig } from "./config.js";
import { type ResolvedModel } from "./models.js";
import { CONNECT_API_TOKEN_NAME, SecretVault } from "./secrets.js";
import { fetchUpstream } from "./upstream.js";

export interface ChatCompletionRequest {
  model: string;
  messages: unknown[];
  stream?: boolean;
  [key: string]: unknown;
}

export interface ChatProviderResponse {
  status: number;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  json?: unknown;
}

export interface ChatProviderOptions {
  fetchImpl?: typeof fetch;
}

export class ConnectRequestError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export class ChatProvider {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly secrets: SecretVault, options: ChatProviderOptions = {}) {
    this.fetchImpl = options.fetchImpl || fetch;
  }

  async createCompletion(body: ChatCompletionRequest, resolved: ResolvedModel, query = "", signal?: AbortSignal): Promise<ChatProviderResponse> {
    validateRawBody(body);
    if (!Array.isArray(body.messages)) throw new ConnectRequestError("messages must be an array");
    if (!supportsOpenAICompatibleApi(resolved.provider)) {
      throw new ConnectRequestError(`provider ${resolved.providerName} does not support OpenAI-compatible chat completions`);
    }
    return this.rawRequest(body, resolved, "chat-completions", query, undefined, signal);
  }

  async createResponses(body: Record<string, unknown>, resolved: ResolvedModel, query = "", signal?: AbortSignal): Promise<ChatProviderResponse> {
    validateRawBody(body);
    if (resolved.provider.type !== "openai") {
      throw new ConnectRequestError(`provider ${resolved.providerName} does not support the OpenAI Responses API`);
    }
    if (!("input" in body)) throw new ConnectRequestError("input is required");
    return this.rawRequest(body, resolved, "responses", query, undefined, signal);
  }

  async createMessages(
    body: Record<string, unknown>,
    resolved: ResolvedModel,
    query: string,
    incomingHeaders: Headers,
    signal?: AbortSignal
  ): Promise<ChatProviderResponse> {
    validateRawBody(body);
    if (resolved.provider.type !== "anthropic") {
      throw new ConnectRequestError(`provider ${resolved.providerName} does not support the Anthropic Messages API`);
    }
    if (!Array.isArray(body.messages)) throw new ConnectRequestError("messages must be an array");
    if (typeof body.max_tokens !== "number" || !Number.isInteger(body.max_tokens) || body.max_tokens < 1) {
      throw new ConnectRequestError("max_tokens must be a positive integer");
    }
    return this.rawRequest(body, resolved, "messages", query, incomingHeaders, signal);
  }

  async createCanonical(body: ChatRequest, resolved: ResolvedModel, signal?: AbortSignal): Promise<ChatProviderResponse> {
    validateCanonicalRequest(body);
    if (!supportsCanonicalApi(resolved.provider)) {
      throw new ConnectRequestError(`provider ${resolved.providerName} does not support canonical chat`);
    }
    if (resolved.provider.type !== "anthropic" && body.messages.some((message) =>
      message.content.some((part) => part.type === "tool_result" && part.isError === true))) {
      throw new ConnectRequestError("tool_result.isError is not supported by this provider");
    }
    if (resolved.provider.type === "anthropic" && !resolved.model.limits?.max_output_tokens) {
      throw new ConnectRequestError(`model ${resolved.id} requires limits.max_output_tokens for Anthropic chat`);
    }

    const request = canonicalRequest(body, resolved);
    const response = await fetchUpstream(this.fetchImpl, providerEndpoint(resolved.provider, canonicalPath(resolved.provider)), {
      method: "POST",
      headers: await this.buildHeaders(resolved.provider),
      body: JSON.stringify(request),
    }, resolved.provider, signal);
    if (!response.ok) return { status: response.status, headers: response.headers, body: response.body };
    if (body.stream) return { status: response.status, headers: response.headers, body: response.body };
    const payload: unknown = await response.json();
    return {
      status: response.status,
      headers: response.headers,
      body: null,
      json: canonicalResponse(payload, resolved.provider.type),
    };
  }

  async writeCanonicalStream(res: NodeJS.WritableStream, response: ChatProviderResponse, provider: ProviderConfig): Promise<void> {
    if (response.status < 200 || response.status >= 300) {
      const body = response.body ? await new Response(response.body).text() : "";
      let message = `provider request failed with status ${response.status}`;
      if (body) {
        try {
          const error = JSON.parse(body);
          message = error.error?.message ?? error.message ?? message;
        } catch {
          message = body;
        }
      }
      res.write(`data: ${JSON.stringify({ type: "error", data: { message } } satisfies ChatStreamEvent)}\n\n`);
      res.end();
      return;
    }
    if (!response.body) {
      res.write(`data: ${JSON.stringify({ type: "error", data: { message: "provider returned no stream body" } } satisfies ChatStreamEvent)}\n\n`);
      res.end();
      return;
    }
    const events = provider.type === "anthropic" ? anthropicEvents(response.body) :
      provider.type === "openai" ? responsesEvents(response.body) : chatCompletionEvents(response.body);
    let terminal = false;
    try {
      for await (const event of events) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
        if (event.type === "done" || event.type === "error") {
          terminal = true;
          break;
        }
      }
      if (!terminal) {
        res.write(`data: ${JSON.stringify({ type: "error", data: { message: "provider stream ended before a terminal event" } } satisfies ChatStreamEvent)}\n\n`);
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "provider stream failed";
      res.write(`data: ${JSON.stringify({ type: "error", data: { message } } satisfies ChatStreamEvent)}\n\n`);
    }
    res.end();
  }

  async listModels(models: ResolvedModel[], signal?: AbortSignal): Promise<unknown> {
    const availability = await this.loadAvailableModelIds(models, signal);
    const data = models
      .filter((entry) => entry.provider.enabled !== false)
      .filter((entry) => supportsOpenAICompatibleApi(entry.provider))
      .filter((entry) => {
        const providerModels = availability.get(entry.providerName);
        return !providerModels || providerModels.has(entry.model.model_name);
      })
      .map((entry) => ({
        id: entry.id,
        object: "model",
        created: 0,
        owned_by: entry.providerName,
      }));
    return { object: "list", data };
  }

  anthropicModels(models: ResolvedModel[]): unknown {
    const data = models
      .filter((entry) => entry.provider.enabled !== false && entry.provider.type === "anthropic")
      .map((entry) => ({ id: entry.id, display_name: entry.id, type: "model" }));
    return {
      data,
      has_more: false,
      first_id: data[0]?.id ?? null,
      last_id: data.at(-1)?.id ?? null,
    };
  }

  private async rawRequest(
    body: Record<string, unknown>,
    resolved: ResolvedModel,
    api: "chat-completions" | "responses" | "messages",
    query = "",
    incomingHeaders?: Headers,
    signal?: AbortSignal
  ): Promise<ChatProviderResponse> {
    const path = api === "chat-completions" ? "/chat/completions" : api === "responses" ? "/responses" : "/messages";
    const url = `${providerEndpoint(resolved.provider, path)}${query}`;
    const headers = await this.buildHeaders(resolved.provider);
    const outgoingHeaders = new Headers(headers);
    if (api === "messages" && incomingHeaders) {
      if (!incomingHeaders.has("anthropic-version")) {
        throw new ConnectRequestError("anthropic-version header is required for Messages API requests");
      }
      for (const [name, value] of incomingHeaders) {
        if (name.toLowerCase().startsWith("anthropic-") && name.toLowerCase() !== "anthropic-api-key") {
          outgoingHeaders.set(name, value);
        }
      }
    }
    const response = await fetchUpstream(this.fetchImpl, url, {
      method: "POST",
      headers: outgoingHeaders,
      body: JSON.stringify({ ...body, model: resolved.model.model_name }),
    }, resolved.provider, signal);
    return { status: response.status, headers: response.headers, body: response.body };
  }

  private async loadAvailableModelIds(models: ResolvedModel[], signal?: AbortSignal): Promise<Map<string, Set<string>>> {
    const byProvider = new Map<string, ResolvedModel>();
    for (const model of models) {
      if (model.provider.enabled === false || !supportsOpenAICompatibleApi(model.provider)) continue;
      byProvider.set(model.providerName, model);
    }

    const availability = new Map<string, Set<string>>();
    for (const [providerName, model] of byProvider) {
      const response = await fetchUpstream(this.fetchImpl, providerEndpoint(model.provider, "/models"), {
        method: "GET",
        headers: await this.buildHeaders(model.provider),
      }, model.provider, signal);
      if (!response.ok) throw new Error(`failed to list models from ${providerName}: ${response.status}`);
      availability.set(providerName, normalizeModelIds(await response.json()));
    }
    return availability;
  }

  private async buildHeaders(config: ProviderConfig): Promise<Record<string, string>> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token = await this.resolveToken(config);
    if (token) {
      if (config.type === "anthropic") {
        headers["x-api-key"] = token;
        headers["anthropic-version"] = "2023-06-01";
      }
      else headers.Authorization = `Bearer ${token}`;
    } else if (config.type === "anthropic") {
      headers["anthropic-version"] = "2023-06-01";
    }
    return headers;
  }

  private async resolveToken(config: ProviderConfig): Promise<string | undefined> {
    if (!config.auth || config.auth.type === "none") return undefined;
    const ref = config.auth.secret_ref;
    if (!ref) throw new Error("bearer auth requires auth.secret_ref");
    if (ref === `system:${CONNECT_API_TOKEN_NAME}`) throw new Error("the Connect API token cannot be used as a provider credential");
    const token = ref.startsWith("env:") ? process.env[ref.slice("env:".length)] :
      ref.startsWith("system:") ? (await this.secrets.getSystem(ref.slice("system:".length)))?.key : undefined;
    if (!ref.startsWith("env:") && !ref.startsWith("system:")) throw new Error(`unsupported secret_ref ${ref}`);
    if (!token) throw new Error(`provider credential ${ref} is not available`);
    return token;
  }
}

export function providerEndpoint(provider: ProviderConfig, path: string): string {
  const base = provider.base_url.replace(/\/$/, "");
  const versioned = base.endsWith("/v1") ? base : `${base}/v1`;
  if (provider.type === "anthropic" && path === "/messages") return `${versioned}${path}`;
  if (path === "/responses" && provider.type === "openai") return `${versioned}${path}`;
  return `${versioned}${path}`;
}

export function supportsOpenAICompatibleApi(provider: ProviderConfig): boolean {
  return provider.type === "openai" || provider.type === "openai-compatible" || provider.type === "ollama";
}

function supportsCanonicalApi(provider: ProviderConfig): boolean {
  return provider.type === "anthropic" || supportsOpenAICompatibleApi(provider);
}

function canonicalPath(provider: ProviderConfig): string {
  return provider.type === "anthropic" ? "/messages" : provider.type === "openai" ? "/responses" : "/chat/completions";
}

function validateRawBody(body: Record<string, unknown>): void {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ConnectRequestError("request body must be an object");
  if (typeof body.model !== "string" || !body.model) throw new ConnectRequestError("model is required");
}

function validateCanonicalRequest(body: ChatRequest): void {
  if (!isRecord(body)) throw new ConnectRequestError("chat request is required");
  if (typeof body.model !== "string" || !body.model) throw new ConnectRequestError("model is required");
  if (!Array.isArray(body.messages)) throw new ConnectRequestError("messages must be an array");
  if (body.stream !== undefined && typeof body.stream !== "boolean") throw new ConnectRequestError("stream must be a boolean");
  if (body.temperature !== undefined && (typeof body.temperature !== "number" || !Number.isFinite(body.temperature))) {
    throw new ConnectRequestError("temperature must be a finite number");
  }
  if (body.metadata !== undefined && !isRecord(body.metadata)) throw new ConnectRequestError("metadata must be an object");
  const allowedFields = new Set(["model", "messages", "tools", "stream", "temperature", "metadata"]);
  if (Object.keys(body).some((field) => !allowedFields.has(field))) {
    throw new ConnectRequestError("unsupported canonical chat field");
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) throw new ConnectRequestError("tools must be an array");
    for (const value of body.tools as unknown[]) {
      if (!isRecord(value) || typeof value.name !== "string" || !value.name || !isRecord(value.inputSchema)) {
        throw new ConnectRequestError("tool descriptors require a name and object inputSchema");
      }
      const fields = new Set(["name", "title", "description", "inputSchema", "outputSchema"]);
      if (Object.keys(value).some((field) => !fields.has(field)) ||
          (value.title !== undefined && typeof value.title !== "string") ||
          (value.description !== undefined && typeof value.description !== "string") ||
          (value.outputSchema !== undefined && !isRecord(value.outputSchema))) {
        throw new ConnectRequestError("tool descriptor contains unsupported fields");
      }
    }
  }
  const allowedMessageFields = new Set(["id", "role", "content", "timestamp", "metadata"]);
  for (const value of body.messages as unknown[]) {
    if (!isRecord(value) || typeof value.id !== "string" || !value.id || typeof value.timestamp !== "string" ||
        Number.isNaN(Date.parse(value.timestamp)) || !["system", "user", "assistant", "tool"].includes(String(value.role)) ||
        !Array.isArray(value.content)) {
      throw new ConnectRequestError("each message must contain valid role, id, timestamp, and ordered content parts");
    }
    if (Object.keys(value).some((field) => !allowedMessageFields.has(field)) ||
        (value.metadata !== undefined && !isRecord(value.metadata))) {
      throw new ConnectRequestError("message contains unsupported fields");
    }
    for (const part of value.content) {
      if (!isRecord(part) || typeof part.type !== "string" ||
          !["text", "tool_call", "tool_result"].includes(part.type)) {
        throw new ConnectRequestError("unsupported content part");
      }
      const fields = part.type === "text" ? ["type", "text"] :
        part.type === "tool_call" ? ["type", "callId", "name", "arguments"] :
          ["type", "callId", "result", "isError"];
      if (Object.keys(part).some((field) => !fields.includes(field))) {
        throw new ConnectRequestError("unsupported content part field");
      }
      if (part.type === "text" && typeof part.text !== "string") throw new ConnectRequestError("text parts require text");
      if ((part.type === "tool_call" || part.type === "tool_result") && (typeof part.callId !== "string" || !part.callId)) {
        throw new ConnectRequestError(`${part.type} parts require callId`);
      }
      if (part.type === "tool_call" && (typeof part.name !== "string" || !part.name || !("arguments" in part))) {
        throw new ConnectRequestError("tool_call parts require name and arguments");
      }
      if (part.type === "tool_call" && value.role !== "assistant") {
        throw new ConnectRequestError("tool_call parts are only valid in assistant messages");
      }
      if (part.type === "tool_result" && (!("result" in part) ||
          (part.isError !== undefined && typeof part.isError !== "boolean"))) {
        throw new ConnectRequestError("tool_result parts require a result and optional boolean isError");
      }
      if (part.type === "tool_result" && value.role !== "user" && value.role !== "tool") {
        throw new ConnectRequestError("tool_result parts are only valid in user or tool messages");
      }
      if (value.role === "tool" && part.type !== "tool_result") {
        throw new ConnectRequestError("tool messages must contain only tool_result parts");
      }
    }
  }
}
function canonicalRequest(body: ChatRequest, resolved: ResolvedModel): Record<string, unknown> {
  if (resolved.provider.type === "anthropic") {
    return {
      model: resolved.model.model_name,
      max_tokens: resolved.model.limits!.max_output_tokens,
      messages: anthropicMessages(body.messages),
      ...anthropicSystem(body.messages),
      ...(body.tools ? { tools: body.tools.map(anthropicTool) } : {}),
      ...(body.temperature === undefined ? {} : { temperature: body.temperature }),
      ...(body.stream ? { stream: true } : {}),
    };
  }
  if (resolved.provider.type === "openai") {
    return {
      model: resolved.model.model_name,
      input: responsesInput(body.messages),
      ...(body.tools ? { tools: body.tools.map(responsesTool) } : {}),
      ...(body.temperature === undefined ? {} : { temperature: body.temperature }),
      ...(body.stream ? { stream: true } : {}),
      store: false,
    };
  }
  return {
    model: resolved.model.model_name,
    messages: completionMessages(body.messages),
    ...(body.tools ? { tools: body.tools.map(completionTool) } : {}),
    ...(body.temperature === undefined ? {} : { temperature: body.temperature }),
    ...(body.stream ? { stream: true } : {}),
  };
}

function responsesInput(messages: Message[]): unknown[] {
  const items: unknown[] = [];
  for (const message of messages) {
    let text = "";
    const flushText = () => {
      if (text) items.push({ role: message.role === "tool" ? "user" : message.role, content: text });
      text = "";
    };
    for (const part of message.content) {
      if (part.type === "text") text += part.text;
      else if (part.type === "tool_call") {
        flushText();
        items.push({ type: "function_call", call_id: part.callId, name: part.name, arguments: JSON.stringify(part.arguments) });
      } else {
        flushText();
        items.push({ type: "function_call_output", call_id: part.callId, output: stringifyResult(part.result) });
      }
    }
    flushText();
  }
  return items;
}

function completionMessages(messages: Message[]): unknown[] {
  const mapped: unknown[] = [];
  for (const message of messages) {
    let text = "";
    let calls: Extract<ContentPart, { type: "tool_call" }>[] = [];
    const flushText = () => {
      if (text) mapped.push({ role: message.role, content: text });
      text = "";
    };
    const flushCalls = () => {
      if (calls.length) {
        mapped.push({
          role: "assistant",
          content: null,
          tool_calls: calls.map((part) => ({
            id: part.callId,
            type: "function",
            function: { name: part.name, arguments: JSON.stringify(part.arguments) },
          })),
        });
      }
      calls = [];
    };
    for (const part of message.content) {
      if (part.type === "text") {
        if (calls.length && part.text.length > 0) {
          throw new ConnectRequestError("OpenAI Chat Completions cannot preserve text after a tool call in one message");
        }
        if (message.role === "tool") throw new ConnectRequestError("tool messages must use tool_result content parts");
        text += part.text;
      } else if (part.type === "tool_call") {
        flushText();
        calls.push(part);
      } else {
        flushText();
        flushCalls();
        mapped.push({ role: "tool", tool_call_id: part.callId, content: stringifyResult(part.result) });
      }
    }
    flushText();
    flushCalls();
  }
  return mapped;
}

function anthropicMessages(messages: Message[]): unknown[] {
  return messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: message.role === "assistant" ? "assistant" : "user",
      content: message.content.map((part) => anthropicPart(part)).filter(Boolean),
    }));
}

function anthropicSystem(messages: Message[]): Record<string, string> {
  const text = messages
    .filter((message) => message.role === "system")
    .flatMap((message) => message.content)
    .filter((part) => part.type === "text")
    .map((part) => part.type === "text" ? part.text : "")
    .join("");
  return text ? { system: text } : {};
}

function anthropicPart(part: ContentPart): unknown {
  if (part.type === "text") return { type: "text", text: part.text };
  if (part.type === "tool_call") return { type: "tool_use", id: part.callId, name: part.name, input: part.arguments };
  return { type: "tool_result", tool_use_id: part.callId, content: stringifyResult(part.result), is_error: part.isError };
}

function responsesTool(tool: ToolDescriptor): unknown {
  return { type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false };
}

function completionTool(tool: ToolDescriptor): unknown {
  return { type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } };
}

function anthropicTool(tool: ToolDescriptor): unknown {
  return { name: tool.name, description: tool.description, input_schema: tool.inputSchema };
}

function canonicalResponse(payload: unknown, providerType: ProviderConfig["type"]): Message {
  if (!isRecord(payload)) throw new Error("provider returned an invalid response object");
  const parts: ContentPart[] = [];
  if (providerType === "anthropic") {
    if (!Array.isArray(payload.content)) throw new Error("Anthropic response has no content blocks");
    for (const block of payload.content) {
      if (!isRecord(block)) throw new Error("Anthropic response contains an invalid content block");
      if (block.type === "text" && typeof block.text === "string") parts.push({ type: "text", text: block.text });
      else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string" && "input" in block) {
        parts.push({ type: "tool_call", callId: block.id, name: block.name, arguments: block.input });
      } else throw new Error(`unsupported or invalid Anthropic response content block: ${String(block.type)}`);
    }
  } else if (providerType === "openai") {
    if (!Array.isArray(payload.output)) throw new Error("Responses API response has no output items");
    for (const item of payload.output) {
      if (!isRecord(item)) throw new Error("Responses API returned an invalid output item");
      if (item.type === "message") {
        if (!Array.isArray(item.content)) throw new Error("Responses API message has no content blocks");
        for (const block of item.content) {
          if (!isRecord(block) || block.type !== "output_text" || typeof block.text !== "string") {
            throw new Error(`unsupported or invalid Responses output content: ${String(isRecord(block) ? block.type : undefined)}`);
          }
          parts.push({ type: "text", text: block.text });
        }
      } else if (item.type === "function_call" && typeof item.call_id === "string" &&
          typeof item.name === "string" && typeof item.arguments === "string") {
        parts.push({ type: "tool_call", callId: item.call_id, name: item.name, arguments: JSON.parse(item.arguments) });
      } else throw new Error(`unsupported or invalid Responses output item: ${String(item.type)}`);
    }
  } else {
    if (!Array.isArray(payload.choices) || !isRecord(payload.choices[0]) || !isRecord(payload.choices[0].message)) {
      throw new Error("provider response has no assistant message");
    }
    const message = payload.choices[0].message;
    if (typeof message.content === "string" && message.content) parts.push({ type: "text", text: message.content });
    else if (message.content !== null && message.content !== undefined) throw new Error("unsupported Chat Completions response content");
    if (message.tool_calls !== undefined && !Array.isArray(message.tool_calls)) throw new Error("invalid Chat Completions tool calls");
    for (const call of message.tool_calls ?? []) {
      if (!isRecord(call) || typeof call.id !== "string" || !isRecord(call.function) ||
          typeof call.function.name !== "string" || typeof call.function.arguments !== "string") {
        throw new Error("invalid Chat Completions tool call");
      }
      parts.push({ type: "tool_call", callId: call.id, name: call.function.name, arguments: JSON.parse(call.function.arguments) });
    }
  }
  return { id: typeof payload.id === "string" ? payload.id : `msg_${Date.now()}`, role: "assistant", content: parts, timestamp: new Date().toISOString() };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function stringifyResult(result: unknown): string {
  return typeof result === "string" ? result : JSON.stringify(result);
}

function normalizeModelIds(payload: unknown): Set<string> {
  const data = typeof payload === "object" && payload !== null && "data" in payload ? (payload as { data?: unknown }).data : undefined;
  const entries = Array.isArray(data) ? data : [];
  return new Set(entries.map((entry) => typeof entry === "object" && entry !== null ? (entry as { id?: unknown }).id : undefined)
    .filter((id): id is string => typeof id === "string" && id.length > 0));
}

async function writeStream(res: NodeJS.WritableStream, stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) res.write(Buffer.from(value));
  }
  res.end();
}

async function* sseFrames(stream: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  let data: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line) {
          if (data.length) yield { event, data: data.join("\n") };
          event = "";
          data = [];
        } else if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      }
      if (done) break;
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

async function* chatCompletionEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<ChatStreamEvent> {
  const calls = new Map<number, { id: string; name: string; arguments: string }>();
  for await (const frame of sseFrames(stream)) {
    if (frame.data === "[DONE]") continue;
    const chunk = JSON.parse(frame.data);
    if (chunk.error) {
      yield { type: "error", data: { message: chunk.error.message ?? "provider stream error" } };
      continue;
    }
    const delta = chunk.choices?.[0]?.delta;
    if (delta?.content) yield { type: "token", data: delta.content };
    for (const call of delta?.tool_calls ?? []) {
      const current = calls.get(call.index) ?? { id: "", name: "", arguments: "" };
      if (call.id) current.id = call.id;
      if (call.function?.name) current.name += call.function.name;
      if (call.function?.arguments) current.arguments += call.function.arguments;
      calls.set(call.index, current);
    }
    if (chunk.choices?.[0]?.finish_reason) {
      for (const call of calls.values()) yield { type: "tool_call", data: { callId: call.id, name: call.name, arguments: JSON.parse(call.arguments || "{}") } };
      yield { type: "done" };
    }
  }
}

async function* responsesEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<ChatStreamEvent> {
  const calls = new Map<number, { id: string; name: string; arguments: string }>();
  for await (const frame of sseFrames(stream)) {
    if (!frame.data) continue;
    const data = JSON.parse(frame.data);
    if (frame.event === "error" || frame.event === "response.failed") {
      yield { type: "error", data: { message: data.error?.message ?? data.response?.error?.message ?? "provider stream error" } };
    } else if (frame.event === "response.output_text.delta") yield { type: "token", data: data.delta };
    else if (frame.event === "response.output_item.added" && data.item?.type === "function_call") {
      calls.set(data.output_index, { id: data.item.call_id, name: data.item.name, arguments: "" });
    } else if (frame.event === "response.function_call_arguments.delta") {
      const call = calls.get(data.output_index);
      if (call) call.arguments += data.delta;
    } else if (frame.event === "response.completed") {
      for (const call of calls.values()) yield { type: "tool_call", data: { callId: call.id, name: call.name, arguments: JSON.parse(call.arguments || "{}") } };
      yield { type: "done" };
    }
  }
}

async function* anthropicEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<ChatStreamEvent> {
  const calls = new Map<number, { id: string; name: string; arguments: string }>();
  for await (const frame of sseFrames(stream)) {
    if (!frame.data) continue;
    const data = JSON.parse(frame.data);
    if (frame.event === "content_block_start" && data.content_block?.type === "tool_use") {
      calls.set(data.index, { id: data.content_block.id, name: data.content_block.name, arguments: "" });
    } else if (frame.event === "content_block_delta" && data.delta?.type === "text_delta") {
      yield { type: "token", data: data.delta.text };
    } else if (frame.event === "content_block_delta" && data.delta?.type === "input_json_delta") {
      const call = calls.get(data.index);
      if (call) call.arguments += data.delta.partial_json;
    } else if (frame.event === "message_stop") {
      for (const call of calls.values()) yield { type: "tool_call", data: { callId: call.id, name: call.name, arguments: JSON.parse(call.arguments || "{}") } };
      yield { type: "done" };
    } else if (frame.event === "error") {
      yield { type: "error", data: { message: data.error?.message ?? "provider stream error" } };
    }
  }
}
