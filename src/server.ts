// SPDX-License-Identifier: MIT
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { TextDecoder } from "node:util";
import { ModelCatalog } from "./models.js";
import { SecretVault } from "./secrets.js";
import { TokenAuthority } from "./auth.js";
import { startAuthIpc } from "./auth-ipc.js";
import { UpstreamTimeoutError } from "./upstream.js";
import { ChatProvider, ConnectRequestError, type ChatCompletionRequest } from "./chat.js";
import { loadConnectConfig } from "./config.js";
import { PROTOCOL_VERSION, type ChatRequest } from "@tinlynk/protocol";

export interface ConnectServerOptions {
  configPath?: string;
  port?: number;
  host?: string;
  secretVault?: SecretVault;
  bodyLimitBytes?: number;
  fetchImpl?: typeof fetch;
  authSocketPath?: string;
}

export class ConnectServer {
  private readonly port: number;
  private readonly host: string;
  private readonly bodyLimit: number;
  private readonly catalog: ModelCatalog;
  private readonly secrets: SecretVault;
  private readonly chat: ChatProvider;
  private readonly auth: TokenAuthority;
  private readonly authSocketPath?: string;

  constructor(options: ConnectServerOptions = {}) {
    const { config } = loadConnectConfig(options.configPath);
    this.port = options.port ?? config.server?.port ?? 8730;
    this.host = options.host ?? config.server?.host ?? "127.0.0.1";
    if (this.host !== "127.0.0.1" && this.host !== "::1") throw new Error("Connect must bind to a loopback address: 127.0.0.1 or ::1");
    this.bodyLimit = options.bodyLimitBytes ?? config.server?.bodyLimitBytes ?? 1_000_000;
    this.catalog = new ModelCatalog({ models: config.models, providers: config.providers });
    this.secrets = options.secretVault ?? new SecretVault();
    this.auth = new TokenAuthority(this.secrets);
    this.authSocketPath = options.authSocketPath;
    this.chat = new ChatProvider(this.secrets, { fetchImpl: options.fetchImpl });
  }

  async start(): Promise<Server> {
    const ipc = await startAuthIpc(this.auth, this.authSocketPath);
    const server = createServer((req, res) => { void this.handleRequest(req, res); });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(this.port, this.host, () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
    } catch (error: unknown) {
      await ipc.close();
      throw error;
    }
    server.on("close", () => { void ipc.close().catch((error: unknown) => console.error("Connect token IPC cleanup failed", error)); });
    const address = server.address();
    const boundPort = typeof address === "object" && address ? address.port : this.port;
    console.log(`TinLynk Connect listening on ${this.host}:${boundPort}`);
    return server;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const tokenName = this.auth.authenticate(req.headers.authorization, req.headers["x-api-key"]);
    if (!tokenName) return this.fail(res, 401, "authentication required");
    const cancellation = new AbortController();
    const unregister = this.auth.track(tokenName, () => {
      cancellation.abort(new Error("client token revoked"));
      req.destroy();
      res.destroy();
    });
    res.on("close", () => { if (!res.writableFinished) cancellation.abort(new Error("client disconnected")); });
    try {
      if (!req.url) return this.fail(res, 400, "missing url");
      const requestUrl = new URL(req.url, "http://localhost");
      if (req.method === "GET" && requestUrl.pathname === "/v1/models") {
        if (requestUrl.searchParams.has("limit")) {
          return this.json(res, 200, this.chat.anthropicModels(this.catalog.entries()));
        }
        return this.json(res, 200, await this.chat.listModels(this.catalog.entries(), cancellation.signal));
      }
      if (req.method === "GET" && requestUrl.pathname === "/v1/catalog/models") {
        return this.json(res, 200, this.catalog.list());
      }
      if (req.method === "POST" && requestUrl.pathname === "/v1/chat") {
        res.setHeader("X-TinLynk-Protocol-Version", PROTOCOL_VERSION);
        const version = req.headers["x-tinlynk-protocol-version"];
        if (version !== PROTOCOL_VERSION) {
          return this.fail(res, 400, `X-TinLynk-Protocol-Version must be ${PROTOCOL_VERSION}`);
        }
        const body = await this.readBody<ChatRequest>(req);
        if (!body) return this.fail(res, 400, "missing chat payload");
        return await this.createCanonicalChat(res, body, cancellation.signal);
      }
      if (req.method === "POST" && requestUrl.pathname === "/v1/chat/completions") {
        const body = await this.readBody<ChatCompletionRequest>(req);
        if (!body) return this.fail(res, 400, "missing chat completion payload");
        return await this.createChatCompletion(res, body, requestUrl.search, cancellation.signal);
      }
      if (req.method === "POST" && requestUrl.pathname === "/v1/responses") {
        const body = await this.readBody<Record<string, unknown>>(req);
        if (!body) return this.fail(res, 400, "missing Responses payload");
        return await this.createRawFacade(res, body, "responses", requestUrl.search, undefined, cancellation.signal);
      }
      if (req.method === "POST" && requestUrl.pathname === "/v1/messages") {
        const body = await this.readBody<Record<string, unknown>>(req);
        if (!body) return this.fail(res, 400, "missing Messages payload");
        const incomingHeaders = new Headers();
        for (const [name, value] of Object.entries(req.headers)) {
          if (typeof value === "string") incomingHeaders.set(name, value);
        }
        return await this.createRawFacade(res, body, "messages", requestUrl.search, incomingHeaders, cancellation.signal);
      }
      return this.fail(res, 404, "not found");
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "internal error";
      const status = err instanceof ConnectRequestError ? err.status : (err instanceof UpstreamTimeoutError || (err instanceof Error && err.name === "TimeoutError")) ? 504 : 500;
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      return this.fail(res, status, message);
    } finally {
      unregister();
    }
  }

  private async createChatCompletion(res: ServerResponse, body: ChatCompletionRequest, query = "", signal?: AbortSignal): Promise<void> {
    const resolved = this.resolveModel(body.model);
    const upstream = await this.chat.createCompletion(body, resolved, query, signal);
    await this.relay(upstream, res);
  }

  private async createRawFacade(
    res: ServerResponse,
    body: Record<string, unknown>,
    api: "responses" | "messages",
    query = "",
    headers?: Headers,
    signal?: AbortSignal
  ): Promise<void> {
    if (typeof body.model !== "string") return this.fail(res, 400, "model is required");
    const resolved = this.resolveModel(body.model);
    const upstream = api === "responses"
      ? await this.chat.createResponses(body, resolved, query, signal)
      : await this.chat.createMessages(body, resolved, query, headers ?? new Headers(), signal);
    await this.relay(upstream, res);
  }

  private async createCanonicalChat(res: ServerResponse, body: ChatRequest, signal?: AbortSignal): Promise<void> {
    const resolved = this.resolveModel(body.model);
    const upstream = await this.chat.createCanonical(body, resolved, signal);
    if (body.stream) {
      res.statusCode = upstream.status;
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      await this.chat.writeCanonicalStream(res, upstream, resolved.provider);
      return;
    }
    if (upstream.json !== undefined) return this.json(res, upstream.status, upstream.json);
    await this.relay(upstream, res);
  }

  private resolveModel(id: string) {
    const resolved = this.catalog.resolve(id);
    if (!resolved) throw new ConnectRequestError(`model ${id} is not configured`);
    if (resolved.provider.enabled === false) throw new ConnectRequestError(`provider ${resolved.providerName} is disabled`);
    return resolved;
  }

  private async relay(upstream: { status: number; headers: Headers; body: ReadableStream<Uint8Array> | null }, res: ServerResponse): Promise<void> {
    res.statusCode = upstream.status;
    for (const header of ["content-type", "cache-control", "retry-after"]) {
      const value = upstream.headers.get(header);
      if (value) res.setHeader(header, value);
    }
    if (upstream.body) await writeStream(res, upstream.body);
    else res.end();
  }

  private async readBody<T>(req: IncomingMessage): Promise<T | undefined> {
    const decoder = new TextDecoder();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = chunk as Uint8Array;
      size += buf.length;
      if (size > this.bodyLimit) throw new ConnectRequestError("request body too large", 413);
      chunks.push(buf);
    }
    if (!chunks.length) return undefined;
    const text = decoder.decode(Buffer.concat(chunks));
    if (!text) return undefined;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ConnectRequestError("invalid JSON body");
    }
  }

  private json(res: ServerResponse, status: number, obj: unknown): void {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(obj));
  }

  private fail(res: ServerResponse, status: number, message: string): void {
    this.json(res, status, { error: { message } });
  }
}

async function writeStream(res: ServerResponse, stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) res.write(Buffer.from(value));
  }
  res.end();
}

