import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectServer } from "../dist/server.js";
import { TokenAuthority } from "../dist/auth.js";

function createVault() {
  const secrets = new Map();
  return {
    secrets,
    async getSystem(name) { const key = secrets.get(name); return key === undefined ? undefined : { name, key }; },
    async put({ name, key }) { secrets.set(name, key); },
  };
}

test("authentication requires an exact named bearer token or Anthropic API key", async () => {
  const auth = new TokenAuthority(createVault());
  await auth.load();
  const token = await auth.execute("create", "client");
  assert.equal(auth.authenticate(undefined, undefined), undefined);
  assert.equal(auth.authenticate(`Bearer ${token}`, undefined), "client");
  assert.equal(auth.authenticate(undefined, token), "client");
  assert.equal(auth.authenticate("Bearer incorrect", undefined), undefined);
  assert.equal(auth.authenticate(undefined, [token]), undefined);
});

test("refuses non-loopback hosts and obsolete plaintext secret config", () => {
  const dir = mkdtempSync(join(tmpdir(), "tinlynk-auth-test-"));
  const config = join(dir, "config.yaml");
  try {
    writeFileSync(config, "providers: {}\nmodels: {}\n");
    assert.throws(() => new ConnectServer({ configPath: config, host: "0.0.0.0" }), /loopback/);
    writeFileSync(config, "providers: {}\nmodels: {}\nsecrets:\n  storagePath: /old/secrets.json\n");
    assert.throws(() => new ConnectServer({ configPath: config }), /import the legacy file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("request handler enforces authentication on routes without opening a socket", async () => {
  const { Readable, Writable } = await import("node:stream");
  class Response extends Writable {
    headers = {};
    chunks = [];
    setHeader(name, value) { this.headers[name] = value; }
    _write(chunk, _encoding, callback) { this.chunks.push(chunk); callback(); }
    get body() { return Buffer.concat(this.chunks).toString(); }
  }
  const dir = mkdtempSync(join(tmpdir(), "tinlynk-handler-test-"));
  const config = join(dir, "config.yaml");
  try {
    writeFileSync(config, "providers: {}\nmodels: {}\n");
    const server = new ConnectServer({ configPath: config, secretVault: createVault() });
    await server.auth.load();
    const token = await server.auth.execute("create", "client");
    const request = async (path, headers = {}, method = "GET") => {
      const req = Readable.from([]);
      Object.assign(req, { url: path, headers, method });
      const res = new Response();
      await server.handleRequest(req, res);
      return res;
    };
    assert.equal((await request("/v1/catalog/models")).statusCode, 401);
    assert.equal((await request("/v1/chat", { authorization: "Bearer incorrect" }, "POST")).statusCode, 401);
    assert.equal((await request("/v1/catalog/models", { authorization: `Bearer ${token}` })).statusCode, 200);
    assert.equal((await request("/v1/models?limit=20", { "x-api-key": token })).statusCode, 200);
    assert.equal((await request("/v1/secrets/put", { authorization: `Bearer ${token}` }, "POST")).statusCode, 404);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses to start if the token credential store is unavailable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tinlynk-token-test-"));
  const config = join(dir, "config.yaml");
  try {
    writeFileSync(config, "providers: {}\nmodels: {}\n");
    const vault = { async getSystem() { throw new Error("store unavailable"); } };
    await assert.rejects(new ConnectServer({ configPath: config, secretVault: vault, authSocketPath: join(dir, "auth.sock") }).start(), /store unavailable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("authenticated canonical request reaches provider without app metadata", async () => {
  const { Readable, Writable } = await import("node:stream");
  class Response extends Writable {
    headers = {};
    chunks = [];
    setHeader(name, value) { this.headers[name] = value; }
    _write(chunk, _encoding, callback) { this.chunks.push(chunk); callback(); }
  }
  const dir = mkdtempSync(join(tmpdir(), "tinlynk-canonical-test-"));
  const config = join(dir, "config.yaml");
  let upstream;
  try {
    writeFileSync(config, `providers:
  openai:
    type: openai
    base_url: https://example.test
    auth: { type: none }
models:
  alias:
    provider: openai
    model_name: model
`);
    const server = new ConnectServer({ configPath: config, secretVault: createVault(), fetchImpl: async (_url, init) => {
      upstream = JSON.parse(init.body);
      return globalThis.Response.json({ id: "answer", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
    } });
    await server.auth.load();
    const token = await server.auth.execute("create", "client");
    const payload = JSON.stringify({ model: "alias", metadata: { private: "secret" }, messages: [
      { id: "u1", role: "user", timestamp: "2026-01-01T00:00:00Z", metadata: { private: "private" }, content: [{ type: "text", text: "hello" }] },
    ] });
    const req = Readable.from([Buffer.from(payload)]);
    Object.assign(req, { url: "/v1/chat", method: "POST", headers: { authorization: `Bearer ${token}`, "x-tinlynk-protocol-version": "0.1.0" } });
    const res = new Response();
    await server.handleRequest(req, res, token);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(Buffer.concat(res.chunks).toString()).content, [{ type: "text", text: "ok" }]);
    assert.doesNotMatch(JSON.stringify(upstream), /secret|private|metadata/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("revocation and rotation cancel only the affected active requests", { timeout: 5000 }, async () => {
  const { Readable, Writable } = await import("node:stream");
  class Response extends Writable {
    setHeader() {}
    _write(_chunk, _encoding, callback) { callback(); }
  }
  const dir = mkdtempSync(join(tmpdir(), "tinlynk-cancellation-test-"));
  const config = join(dir, "config.yaml");
  const signals = [];
  let ready;
  const started = new Promise((resolve) => { ready = resolve; });
  try {
    writeFileSync(config, `providers:
  openai:
    type: openai
    base_url: https://example.test
    auth: { type: none }
models:
  alias:
    provider: openai
    model_name: model
`);
    const server = new ConnectServer({ configPath: config, secretVault: createVault(), fetchImpl: (_url, init) => {
      signals.push(init.signal);
      if (signals.length === 2) ready();
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      });
    } });
    await server.auth.load();
    const first = await server.auth.execute("create", "first");
    const second = await server.auth.execute("create", "second");
    function request(token) {
      const req = Readable.from([Buffer.from(JSON.stringify({ model: "alias", messages: [] }))]);
      Object.assign(req, { url: "/v1/chat/completions", method: "POST", headers: { authorization: `Bearer ${token}` } });
      const res = new Response();
      return { res, handled: server.handleRequest(req, res) };
    }
    const a = request(first);
    const b = request(second);
    await started;
    await server.auth.execute("revoke", "first");
    assert.equal(signals[0].aborted, true);
    assert.equal(a.res.destroyed, true);
    assert.equal(signals[1].aborted, false);
    assert.equal(server.auth.authenticate(`Bearer ${first}`, undefined), undefined);
    await server.auth.execute("rotate", "second");
    assert.equal(signals[1].aborted, true);
    assert.equal(b.res.destroyed, true);
    await Promise.all([a.handled, b.handled]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("named tokens are hashed, persist, and change independently under concurrent administration", async () => {
  const vault = createVault();
  const auth = new TokenAuthority(vault);
  await auth.load();
  const [first, second] = await Promise.all([
    auth.execute("create", "first"),
    auth.execute("create", "second"),
  ]);
  assert.notEqual(first, second);
  assert.equal(Buffer.from(first, "base64url").length, 32);
  assert.equal([...vault.secrets.values()].some((value) => value.includes(first) || value.includes(second)), false);
  assert.match(await auth.execute("list"), /first/);
  await assert.rejects(auth.execute("create", "first"), /already exists/i);
  await assert.rejects(auth.execute("revoke", "missing"), /unknown token/i);
  const replacement = await auth.execute("rotate", "first");
  assert.notEqual(replacement, first);
  assert.equal(auth.authenticate(`Bearer ${first}`, undefined), undefined);
  assert.equal(auth.authenticate(`Bearer ${replacement}`, undefined), "first");
  assert.equal(auth.authenticate(undefined, second), "second");
  const reloaded = new TokenAuthority(vault);
  await reloaded.load();
  assert.equal(reloaded.authenticate(`Bearer ${replacement}`, undefined), "first");
  assert.equal(reloaded.authenticate(undefined, second), "second");
  await auth.execute("revoke", "first");
  assert.equal(auth.authenticate(`Bearer ${replacement}`, undefined), undefined);
  assert.equal(auth.authenticate(undefined, second), "second");
});

test("failed token persistence fails closed and cancels active requests", async () => {
  const vault = createVault();
  const auth = new TokenAuthority(vault);
  await auth.load();
  const token = await auth.execute("create", "first");
  let cancelled = false;
  auth.track("first", () => { cancelled = true; });
  vault.put = async () => { throw new Error("store unavailable"); };
  await assert.rejects(auth.execute("revoke", "first"), /registry write failed/);
  assert.equal(cancelled, true);
  assert.equal(auth.authenticate(`Bearer ${token}`, undefined), undefined);
});

test("revocation interrupts an already-started response stream", { timeout: 5000 }, async () => {
  const { Readable, Writable } = await import("node:stream");
  let received;
  const started = new Promise((resolve) => { received = resolve; });
  class Response extends Writable {
    setHeader() {}
    _write(_chunk, _encoding, callback) { received(); callback(); }
  }
  const dir = mkdtempSync(join(tmpdir(), "tinlynk-stream-test-"));
  const config = join(dir, "config.yaml");
  let upstreamSignal;
  try {
    writeFileSync(config, `providers:
  openai:
    type: openai
    base_url: https://example.test
    auth: { type: none }
models:
  alias:
    provider: openai
    model_name: model
`);
    const server = new ConnectServer({ configPath: config, secretVault: createVault(), fetchImpl: async (_url, init) => {
      upstreamSignal = init.signal;
      return new globalThis.Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: first\n\n"));
          init.signal.addEventListener("abort", () => controller.error(init.signal.reason), { once: true });
        },
      }), { headers: { "content-type": "text/event-stream" } });
    } });
    await server.auth.load();
    const token = await server.auth.execute("create", "stream-client");
    const req = Readable.from([Buffer.from(JSON.stringify({ model: "alias", messages: [], stream: true }))]);
    Object.assign(req, { url: "/v1/chat/completions", method: "POST", headers: { authorization: `Bearer ${token}` } });
    const res = new Response();
    const handled = server.handleRequest(req, res);
    await started;
    await server.auth.execute("revoke", "stream-client");
    assert.equal(upstreamSignal.aborted, true);
    assert.equal(res.destroyed, true);
    await handled;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("other clients remain authenticated while a token update is being saved", async () => {
  const vault = createVault();
  const auth = new TokenAuthority(vault);
  await auth.load();
  const first = await auth.execute("create", "first");
  const second = await auth.execute("create", "second");
  const put = vault.put;
  let release;
  let started;
  const saving = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  vault.put = async (record) => { started(); await gate; await put(record); };
  const revocation = auth.execute("revoke", "first");
  await saving;
  assert.equal(auth.authenticate(`Bearer ${second}`, undefined), "second");
  let cancelled = false;
  auth.track("first", () => { cancelled = true; });
  release();
  await revocation;
  assert.equal(cancelled, true);
  assert.equal(auth.authenticate(`Bearer ${first}`, undefined), undefined);
  assert.equal(auth.authenticate(`Bearer ${second}`, undefined), "second");
});

test("local IPC manages tokens and cancels tracked requests before acknowledging revocation", async () => {
  const { startAuthIpc, sendAuthCommand } = await import("../dist/auth-ipc.js");
  const dir = mkdtempSync(join(tmpdir(), "tl-auth-"));
  const path = join(dir, "auth.sock");
  let ipc;
  try {
    const auth = new TokenAuthority(createVault());
    ipc = await startAuthIpc(auth, path);
    const token = await sendAuthCommand("create", "client", path);
    assert.equal(auth.authenticate(`Bearer ${token}`, undefined), "client");
    let cancelled = false;
    auth.track("client", () => { cancelled = true; });
    await assert.rejects(startAuthIpc(new TokenAuthority(createVault()), path), /in use/);
    assert.match(await sendAuthCommand("list", undefined, path), /client/);
    const replacement = await sendAuthCommand("rotate", "client", path);
    assert.equal(cancelled, true);
    assert.equal(auth.authenticate(`Bearer ${token}`, undefined), undefined);
    assert.equal(auth.authenticate(`Bearer ${replacement}`, undefined), "client");
    await sendAuthCommand("revoke", "client", path);
    assert.equal(auth.authenticate(`Bearer ${replacement}`, undefined), undefined);
  } finally {
    if (ipc) await ipc.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalidates an existing single token without migrating it", async () => {
  const vault = createVault();
  vault.secrets.set("connect-api-token", "a".repeat(43));
  const auth = new TokenAuthority(vault);
  await auth.load();
  assert.equal(auth.authenticate(`Bearer ${"a".repeat(43)}`, undefined), undefined);
  assert.equal(vault.secrets.get("connect-api-token"), "{}");
});
