import { strict as assert } from "node:assert";
import { test } from "node:test";
import { fetchUpstream, UpstreamTimeoutError } from "../dist/upstream.js";
import { ChatProvider } from "../dist/chat.js";

const provider = { type: "openai", base_url: "https://example.test", auth: { type: "none" }, defaults: { timeout_seconds: 2, max_retries: 2 } };

test("retries rate limits only before a response is returned", async () => {
  let calls = 0;
  const response = await fetchUpstream(async () => {
    calls++;
    return calls === 1 ? new Response("limited", { status: 429, headers: { "Retry-After": "0" } }) : new Response("ok");
  }, "https://example.test", { method: "POST" }, provider);
  assert.equal(await response.text(), "ok");
  assert.equal(calls, 2);
});

test("does not retry ambiguous network failures or rates exceeding the deadline", async () => {
  let calls = 0;
  await assert.rejects(fetchUpstream(async () => { calls++; throw new TypeError("connection failed"); }, "https://example.test", {}, provider), /connection failed/);
  assert.equal(calls, 1);
  const response = await fetchUpstream(async () => { calls++; return new Response("limited", { status: 429, headers: { "Retry-After": "20" } }); }, "https://example.test", {}, provider);
  assert.equal(response.status, 429);
  assert.equal(calls, 2);
});

test("propagates cancellation and enforces the total timeout", async () => {
  const fetchMock = async (_url, init) => new Promise((_resolve, reject) => {
    if (init.signal.aborted) reject(init.signal.reason);
    else init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
  });
  const controller = new AbortController();
  const pending = fetchUpstream(fetchMock, "https://example.test", {}, provider, controller.signal);
  controller.abort(new Error("client disconnected"));
  await assert.rejects(pending, /client disconnected/);
  const keepAlive = setTimeout(() => {}, 1500);
  try {
    await assert.rejects(fetchUpstream(fetchMock, "https://example.test", {}, { ...provider, defaults: { timeout_seconds: 1 } }), UpstreamTimeoutError);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("canonical metadata is not forwarded upstream", async () => {
  let sent;
  const client = new ChatProvider({ getSystem: async () => undefined }, { fetchImpl: async (_url, init) => {
    sent = JSON.parse(init.body);
    return Response.json({ id: "response", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
  } });
  await client.createCanonical({
    model: "alias", metadata: { private: "request-secret" },
    messages: [{ id: "u1", role: "user", timestamp: "2026-01-01T00:00:00Z", metadata: { private: "message-secret" }, content: [{ type: "text", text: "hello" }] }],
  }, { id: "alias", providerName: "openai", provider, model: { provider: "openai", model_name: "model" } });
  assert.doesNotMatch(JSON.stringify(sent), /request-secret|message-secret|metadata/);
});

test("timeout after headers fails the response body without retrying", async () => {
  let calls = 0;
  const response = await fetchUpstream(async (_url, init) => {
    calls++;
    return new Response(new ReadableStream({
      start(controller) { init.signal.addEventListener("abort", () => controller.error(new Error("stream aborted")), { once: true }); },
    }));
  }, "https://example.test", {}, { ...provider, defaults: { timeout_seconds: 1, max_retries: 2 } });
  const keepAlive = setTimeout(() => {}, 1500);
  try {
    await assert.rejects(response.text(), UpstreamTimeoutError);
    assert.equal(calls, 1);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("refuses to forward the local API token as a provider credential", async () => {
  const client = new ChatProvider({ getSystem: async () => ({ name: "connect-api-token", key: "local-token" }) }, {
    fetchImpl: async () => { throw new Error("must not send an upstream request"); },
  });
  const configured = { ...provider, auth: { type: "bearer", secret_ref: "system:connect-api-token" } };
  await assert.rejects(client.createCanonical({ model: "alias", messages: [] }, {
    id: "alias", providerName: "openai", provider: configured, model: { provider: "openai", model_name: "model" },
  }), /cannot be used as a provider credential/);
});
