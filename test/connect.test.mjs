import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import { ConnectServer } from "../dist/server.js";
import { TokenAuthority } from "../dist/auth.js";
import { loadConnectConfig } from "../dist/config.js";

function buildUrl(server, path) {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return `http://127.0.0.1:${port}${path}`;
}

let apiToken;

function createVault() {
  const secrets = new Map([["mys-anthropic-key", "anthropic-test-key"]]);
  return {
    async getSystem(name) { const key = secrets.get(name); return key === undefined ? undefined : { name, key }; },
    async put({ name, key }) { secrets.set(name, key); },
  };
}

function connectFetch(url, options = {}) {
  const headers = new Headers(options.headers);
  headers.set("Authorization", "Bearer " + apiToken);
  return fetch(url, { ...options, headers });
}

function createTempConfig() {
  const dir = mkdtempSync(join(tmpdir(), "tinlynk-connect-"));
  const configPath = join(dir, "config.yaml");

  writeFileSync(
    configPath,
    stringify({
      server: {
        host: "127.0.0.1",
        port: 0,
      },
      providers: {
        openai: {
          type: "openai",
          enabled: true,
          base_url: "https://api.openai.com/v1",
          auth: {
            type: "bearer",
            secret_ref: "env:OPENAI_API_KEY",
          },
          defaults: {
            timeout_seconds: 180,
            max_retries: 3,
          },
        },
        anthropic: {
          type: "anthropic",
          enabled: true,
          base_url: "https://api.anthropic.com",
          auth: {
            type: "bearer",
            secret_ref: "system:mys-anthropic-key",
          },
          defaults: {
            timeout_seconds: 180,
            max_retries: 3,
          },
        },
        "ollama-local": {
          type: "ollama",
          enabled: true,
          base_url: "http://127.0.0.1:11434",
          auth: {
            type: "none",
          },
          defaults: {
            timeout_seconds: 900,
            max_retries: 1,
          },
        },
        "llama-cpp": {
          type: "openai-compatible",
          enabled: true,
          base_url: "http://10.3.1.20:9000/v1",
          auth: {
            type: "none",
          },
          defaults: {
            timeout_seconds: 900,
            max_retries: 1,
          },
        },
      },
      models: {
        "gpt-5-mini": {
          provider: "openai",
          model_name: "gpt-5.4-mini",
          capabilities: ["chat", "reasoning", "coding", "tools", "json", "streaming"],
        },
        "qwen3.6-coder": {
          provider: "llama-cpp",
          model_name: "Qwen3.6-35B-A3B-UD-IQ2",
          capabilities: ["chat", "coding", "tools", "streaming"],
        },
        "qwen2.5-coder-3b": {
          provider: "ollama-local",
          model_name: "qwen2.5-coder:3b",
          capabilities: ["chat", "reasoning", "coding", "streaming"],
          limits: {
            context_window: 131072,
            max_output_tokens: 8192,
          },
        },
        "claude-code": {
          provider: "anthropic",
          model_name: "claude-test",
          capabilities: ["chat", "tools", "streaming"],
          limits: {
            max_output_tokens: 2048,
          },
        },
      },
    }),
    "utf8"
  );

  return { dir, configPath };
}

test("connect creates a minimal yaml config file when missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "tinlynk-connect-missing-"));
  const configPath = join(dir, "nested", "config.yaml");
  try {
    const loaded = loadConnectConfig(configPath);
    assert.equal(loaded.path, configPath);
    assert.equal(existsSync(configPath), true);
    assert.deepEqual(loaded.config.providers, {});
    assert.deepEqual(loaded.config.models, {});
    assert.equal(loaded.config.server?.host, "127.0.0.1");
    assert.equal(loaded.config.server?.port, 8730);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("connect identifies configured model aliases and providers", async (t) => {
  const { dir, configPath } = createTempConfig();
  const upstreamCalls = [];
  const previousOpenAIKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "openai-test-key";

  const fetchMock = async (url, init) => {
    upstreamCalls.push({ url, init, body: init?.body ? JSON.parse(init.body) : undefined });
    if (init?.method === "GET") {
      const data = {
        "https://api.openai.com/v1/models": [{ id: "gpt-5.4-mini", object: "model", created: 1 }],
        "http://127.0.0.1:11434/v1/models": [{ id: "qwen2.5-coder:3b", object: "model", created: 1 }],
        "http://10.3.1.20:9000/v1/models": [{ id: "Qwen3.6-35B-A3B-UD-IQ2", object: "model", created: 1 }],
      }[url];
      assert.ok(data, `unexpected models URL ${url}`);
      return new Response(JSON.stringify({ object: "list", data }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion",
        model: upstreamCalls.at(-1).body.model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const vault = createVault();
  const authority = new TokenAuthority(vault);
  await authority.load();
  apiToken = await authority.execute("create", "test");
  const server = await new ConnectServer({ configPath, fetchImpl: fetchMock, secretVault: vault, authSocketPath: join(dir, "auth.sock") }).start();
  t.after(() => {
    if (previousOpenAIKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousOpenAIKey;
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const modelsRes = await connectFetch(buildUrl(server, "/v1/models"));
  assert.equal(modelsRes.status, 200);
  const models = await modelsRes.json();
  assert.deepEqual(
    models.data.map((model) => model.id).sort(),
    ["gpt-5-mini", "qwen2.5-coder-3b", "qwen3.6-coder"].sort()
  );
  assert.equal(upstreamCalls[0].url, "https://api.openai.com/v1/models");
  assert.equal(new Headers(upstreamCalls[0].init.headers).get("Authorization"), "Bearer openai-test-key");
  assert.equal(upstreamCalls[1].url, "http://10.3.1.20:9000/v1/models");
  assert.equal(new Headers(upstreamCalls[1].init.headers).get("Authorization"), null);
  assert.equal(upstreamCalls[2].url, "http://127.0.0.1:11434/v1/models");
  assert.equal(upstreamCalls.some((call) => call.url.startsWith("https://api.anthropic.com")), false);

  const catalogRes = await connectFetch(buildUrl(server, "/v1/catalog/models"));
  assert.equal(catalogRes.status, 200);
  const catalog = await catalogRes.json();
  assert.equal(catalog.find((model) => model.id === "qwen2.5-coder-3b").provider, "ollama-local");
  assert.equal(catalog.find((model) => model.id === "qwen2.5-coder-3b").model_name, "qwen2.5-coder:3b");

  const chatRes = await connectFetch(buildUrl(server, "/v1/chat/completions"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "gpt-5-mini",
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  assert.equal(chatRes.status, 200);
  assert.equal(upstreamCalls[3].url, "https://api.openai.com/v1/chat/completions");
  assert.equal(new Headers(upstreamCalls[3].init.headers).get("Authorization"), "Bearer openai-test-key");
  assert.equal(upstreamCalls[3].body.model, "gpt-5.4-mini");

  const ollamaRes = await connectFetch(buildUrl(server, "/v1/chat/completions"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "qwen2.5-coder-3b",
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  assert.equal(ollamaRes.status, 200);
  assert.equal(upstreamCalls[4].url, "http://127.0.0.1:11434/v1/chat/completions");
  assert.equal(new Headers(upstreamCalls[4].init.headers).get("Authorization"), null);
  assert.equal(upstreamCalls[4].body.model, "qwen2.5-coder:3b");

  const oldCatalogRes = await connectFetch(buildUrl(server, "/v1/tinlynk/models"));
  assert.equal(oldCatalogRes.status, 404);

  const claudeModelsRes = await connectFetch(buildUrl(server, "/v1/models?limit=20"));
  assert.equal(claudeModelsRes.status, 200);
  const claudeModels = await claudeModelsRes.json();
  assert.deepEqual(claudeModels.data.map((model) => model.id), ["claude-code"]);
  assert.equal(claudeModels.data[0].type, "model");
});

test("canonical chat maps aliases and parts, and standard facades enforce provider formats", async (t) => {
  const { dir, configPath } = createTempConfig();
  const calls = [];
  const fetchMock = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, init, body });
    if (url.startsWith("https://api.openai.com/v1/responses")) {
      return new Response(JSON.stringify({
        id: "resp-1",
        output: [
          { type: "message", content: [{ type: "output_text", text: "answer" }] },
          { type: "function_call", call_id: "call-1", name: "lookup", arguments: "{\"q\":\"x\"}" },
        ],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "http://10.3.1.20:9000/v1/chat/completions") {
      return new Response(
        'data: {"choices":[{"delta":{"content":"streamed"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      );
    }
    if (url.startsWith("https://api.anthropic.com/v1/messages")) {
      if (body.model === "claude-test") {
        return new Response(JSON.stringify({
          id: "msg-1",
          content: [
            { type: "text", text: "hello" },
            { type: "tool_use", id: "tool-7", name: "lookup", input: { key: "value" } },
          ],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ type: "message", content: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`unexpected URL ${url}`);
  };
  const previousOpenAIKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "openai-test-key";
  const vault = createVault();
  const authority = new TokenAuthority(vault);
  await authority.load();
  apiToken = await authority.execute("create", "test");
  const server = await new ConnectServer({ configPath, fetchImpl: fetchMock, secretVault: vault, authSocketPath: join(dir, "auth.sock") }).start();
  t.after(() => {
    if (previousOpenAIKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousOpenAIKey;
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const canonicalRes = await connectFetch(buildUrl(server, "/v1/chat"), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-TinLynk-Protocol-Version": "0.1.0" },
    body: JSON.stringify({
      model: "gpt-5-mini",
      messages: [{
        id: "user-1", role: "user", timestamp: "2026-01-01T00:00:00Z",
        content: [{ type: "text", text: "hello" }, { type: "tool_result", callId: "call-0", result: "done" }],
      }],
      tools: [{ name: "lookup", inputSchema: { type: "object" } }],
    }),
  });
  assert.equal(canonicalRes.status, 200);
  assert.equal(canonicalRes.headers.get("X-TinLynk-Protocol-Version"), "0.1.0");
  assert.deepEqual((await canonicalRes.json()).content, [
    { type: "text", text: "answer" },
    { type: "tool_call", callId: "call-1", name: "lookup", arguments: { q: "x" } },
  ]);
  assert.equal(calls[0].body.model, "gpt-5.4-mini");
  assert.equal(calls[0].body.store, false);
  assert.deepEqual(calls[0].body.input.map((item) => item.type ?? item.role), ["user", "function_call_output"]);

  const streamRes = await connectFetch(buildUrl(server, "/v1/chat?mode=stream"), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-TinLynk-Protocol-Version": "0.1.0" },
    body: JSON.stringify({ model: "qwen3.6-coder", messages: [], stream: true }),
  });
  assert.equal(streamRes.status, 200);
  assert.match(await streamRes.text(), /data: \{"type":"token","data":"streamed"\}/);

  const anthropicRes = await connectFetch(buildUrl(server, "/v1/chat"), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-TinLynk-Protocol-Version": "0.1.0" },
    body: JSON.stringify({
      model: "claude-code",
      messages: [{ id: "sys-1", role: "system", timestamp: "2026-01-01T00:00:00Z", content: [{ type: "text", text: "policy" }] }],
    }),
  });
  assert.equal(anthropicRes.status, 200);
  assert.equal((await anthropicRes.json()).content[1].callId, "tool-7");
  assert.equal(calls[2].body.max_tokens, 2048);
  assert.equal(calls[2].body.system, "policy");
  assert.equal(calls[2].init.headers["x-api-key"], "anthropic-test-key");

  const rawMessagesRes = await connectFetch(buildUrl(server, "/v1/messages?beta=true"), {
    method: "POST",
    headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": "test-beta" },
    body: JSON.stringify({ model: "claude-code", max_tokens: 100, messages: [], stream: false }),
  });
  assert.equal(rawMessagesRes.status, 200);
  assert.equal(calls[3].url, "https://api.anthropic.com/v1/messages?beta=true");
  assert.equal(calls[3].init.headers.get("x-api-key"), "anthropic-test-key");
  assert.equal(calls[3].init.headers.get("anthropic-version"), "2023-06-01");
  assert.equal(calls[3].init.headers.get("anthropic-beta"), "test-beta");
  assert.equal(calls[3].body.max_tokens, 100);

  const rawResponsesRes = await connectFetch(buildUrl(server, "/v1/responses?route=test"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-5-mini", input: "native input", store: true }),
  });
  assert.equal(rawResponsesRes.status, 200);
  assert.equal(calls[4].url, "https://api.openai.com/v1/responses?route=test");
  assert.equal(calls[4].body.model, "gpt-5.4-mini");
  assert.equal(calls[4].body.input, "native input");
  assert.equal(calls[4].body.store, true);

  const badVersion = await connectFetch(buildUrl(server, "/v1/chat"), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-TinLynk-Protocol-Version": "99.0.0" },
    body: JSON.stringify({ model: "gpt-5-mini", messages: [] }),
  });
  assert.equal(badVersion.status, 400);
  assert.equal(calls.length, 5);

  const mismatch = await connectFetch(buildUrl(server, "/v1/responses"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "claude-code", input: "hi" }),
  });
  assert.equal(mismatch.status, 400);
  assert.equal(calls.length, 5);
});

test("connect requires authentication and does not expose a secret-write route", async (t) => {
  const { dir, configPath } = createTempConfig();
  const vault = createVault();
  const authority = new TokenAuthority(vault);
  await authority.load();
  apiToken = await authority.execute("create", "test");
  const server = await new ConnectServer({ configPath, secretVault: vault, authSocketPath: join(dir, "auth.sock") }).start();
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  const noToken = await fetch(buildUrl(server, "/v1/catalog/models"));
  assert.equal(noToken.status, 401);
  const wrongToken = await fetch(buildUrl(server, "/v1/catalog/models"), { headers: { Authorization: "Bearer wrong" } });
  assert.equal(wrongToken.status, 401);
  const anthroToken = await fetch(buildUrl(server, "/v1/models?limit=20"), { headers: { "x-api-key": apiToken } });
  assert.equal(anthroToken.status, 200);
  const oldEndpoint = await connectFetch(buildUrl(server, "/v1/secrets/put"), { method: "POST" });
  assert.equal(oldEndpoint.status, 404);
});
