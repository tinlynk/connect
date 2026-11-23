import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "../dist/cli.js";
import { CONNECT_API_TOKEN_NAME, createSystemStore, SecretVault } from "../dist/secrets.js";

function memoryStore() {
  const entries = new Map();
  return {
    entries,
    async put({ name, key }) { entries.set(name, key); },
    async get(name) { return entries.get(name); },
    async delete(name) { entries.delete(name); },
  };
}

test("vault stores, retrieves and deletes independent secrets", async () => {
  const store = memoryStore();
  const vault = new SecretVault({ store });
  await Promise.all([
    vault.put({ name: "one", key: "first" }),
    vault.put({ name: "two", key: "second" }),
  ]);
  assert.deepEqual(await vault.getSystem("one"), { name: "one", key: "first" });
  await vault.delete("one");
  assert.equal(await vault.getSystem("one"), undefined);
  assert.equal((await vault.getSystem("two")).key, "second");
  await assert.rejects(vault.put({ name: "bad", key: "multiline\nsecret" }), /line breaks/);
  assert.throws(() => new SecretVault({ storagePath: "/legacy" }), /explicitly/);
});

test("legacy import validates before writing and preserves the file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "connect-import-test-"));
  const path = join(dir, "legacy.json");
  const store = memoryStore();
  const vault = new SecretVault({ store });
  try {
    const content = JSON.stringify({ secrets: [{ name: "one", key: "value" }, { name: "two", key: "other" }] });
    await writeFile(path, content);
    assert.equal(await vault.importLegacy(path), 2);
    assert.equal(await readFile(path, "utf8"), content);
    assert.equal(store.entries.get("one"), "value");
    await writeFile(path, JSON.stringify({ secrets: [{ name: "new", key: "ok" }, { name: "invalid" }] }));
    await assert.rejects(vault.importLegacy(path), /key is required/);
    assert.equal(store.entries.has("new"), false);
    await writeFile(path, JSON.stringify({ secrets: [{ name: CONNECT_API_TOKEN_NAME, key: "bad" }] }));
    await assert.rejects(vault.importLegacy(path), /reserved/);
    await writeFile(path, "{");
    await assert.rejects(vault.importLegacy(path), /invalid JSON/);
    await assert.rejects(vault.importLegacy(join(dir, "missing")), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy import reports partial store failures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "connect-import-test-"));
  const path = join(dir, "legacy.json");
  const store = memoryStore();
  const original = store.put;
  store.put = async (secret) => {
    if (secret.name === "two") throw new Error("sensitive store failure");
    await original(secret);
  };
  try {
    await writeFile(path, JSON.stringify({ secrets: [{ name: "one", key: "a" }, { name: "two", key: "b" }] }));
    await assert.rejects(new SecretVault({ store }).importLegacy(path), /failed after 1 of 2/);
    assert.equal(store.entries.get("one"), "a");
    assert.ok(await readFile(path));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Linux credential utility receives passwords only on stdin and errors are surfaced", async () => {
  const calls = [];
  let response = { code: 0, stdout: "", stderr: "" };
  const store = createSystemStore("linux", async (command, args, input) => {
    calls.push({ command, args, input });
    return response;
  });
  await store.put({ name: "provider", key: "password" });
  assert.equal(calls[0].command, "secret-tool");
  assert.equal(calls[0].input, "password");
  assert.equal(calls[0].args.includes("password"), false);
  response = { code: 0, stdout: "password\n", stderr: "" };
  assert.equal(await store.get("provider"), "password");
  response = { code: 1, stdout: "", stderr: "" };
  assert.equal(await store.get("missing"), undefined);
  response = { code: 1, stdout: "", stderr: "password must not be logged" };
  await assert.rejects(store.get("provider"), (error) => !error.message.includes("password"));
  await assert.rejects(store.delete("provider"), /failed to delete/);
});

test("macOS credential utility receives all values on stdin and reports failures", async () => {
  const calls = [];
  let response = { code: 0, stdout: '{"status":0}', stderr: "" };
  const store = createSystemStore("darwin", async (command, args, input) => {
    calls.push({ command, args, input });
    return response;
  });
  await store.put({ name: "provider", key: "password" });
  assert.equal(calls[0].command, "/usr/bin/osascript");
  assert.equal(calls[0].args.some((arg) => arg.includes("password")), false);
  assert.deepEqual(JSON.parse(calls[0].input), { op: "put", name: "provider", key: "password" });
  response = { code: 0, stdout: '{"status":0,"key":"password"}', stderr: "" };
  assert.equal(await store.get("provider"), "password");
  response = { code: 0, stdout: '{"status":-25300}', stderr: "" };
  assert.equal(await store.get("missing"), undefined);
  await store.delete("missing");
  response = { code: 0, stdout: '{"status":-25293}', stderr: "" };
  await assert.rejects(store.get("provider"), /-25293/);
  response = { code: 1, stdout: "", stderr: "password" };
  await assert.rejects(store.put({ name: "provider", key: "password" }), (error) => !error.message.includes("password"));
  assert.throws(() => createSystemStore("win32"), /not supported/);
});

test("macOS bridge marshals native data without accessing Keychain", { skip: process.platform !== "darwin" }, async () => {
  const store = createSystemStore("darwin", async (command, args, input) => {
    const stub = `
ObjC.bindFunction('CFDictionaryGetValueIfPresent', ['bool', ['id', 'id', '^@']]);
var mock = {
  copy: function(query, result) {
    var data = $('fake-key').dataUsingEncoding($.NSUTF8StringEncoding);
    var values = $.NSDictionary.dictionaryWithObjectsForKeys($([data]), $([$('data')]));
    $.CFDictionaryGetValueIfPresent(values, $('data'), result);
    return 0;
  },
  update: function() { return -25300; },
  add: function() { return 0; },
  remove: function() { return 0; }
};
function run() {`;
    const script = args[3].replace("function run() {", stub)
      .replaceAll("$.SecItemCopyMatching", "mock.copy")
      .replaceAll("$.SecItemUpdate", "mock.update")
      .replaceAll("$.SecItemAdd", "mock.add")
      .replaceAll("$.SecItemDelete", "mock.remove");
    const result = spawnSync(command, [args[0], args[1], args[2], script], { input, encoding: "utf8" });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  });
  await store.put({ name: "example", key: "fake-key" });
  assert.equal(await store.get("example"), "fake-key");
  await store.delete("example");
});

test("CLI protects provider secrets and dispatches named token operations", async () => {
  const store = memoryStore();
  const vault = new SecretVault({ store });
  const messages = [];
  const calls = [];
  const dependencies = {
    vault,
    readSecret: async () => "provider-key",
    output: (message) => messages.push(message),
    authCommand: async (action, name) => { calls.push([action, name]); return action === "create" || action === "rotate" ? "new-token" : "done"; },
  };
  await runCli(["secret", "set", "provider"], dependencies);
  assert.equal(store.entries.get("provider"), "provider-key");
  await assert.rejects(runCli(["secret", "set", "provider", "value"], dependencies), /usage/);
  await assert.rejects(runCli(["secret", "set", CONNECT_API_TOKEN_NAME], dependencies), /reserved/);
  await assert.rejects(runCli(["secret", "delete", CONNECT_API_TOKEN_NAME], dependencies), /reserved/);
  for (const action of ["create", "rotate", "revoke"]) await runCli(["auth", action, "token-name"], dependencies);
  await runCli(["auth", "list"], dependencies);
  assert.deepEqual(calls, [["create", "token-name"], ["rotate", "token-name"], ["revoke", "token-name"], ["list", undefined]]);
  assert.deepEqual(messages.slice(-4), ["new-token", "new-token", "done", "done"]);
  await assert.rejects(runCli(["auth", "rotate"], dependencies), /usage/);
  await assert.rejects(runCli(["auth", "token"], dependencies), /usage/);
  await assert.rejects(runCli(["auth", "list", "extra"], dependencies), /usage/);
  await runCli(["secret", "delete", "provider"], dependencies);
  assert.equal(store.entries.has("provider"), false);
});

test("CLI surfaces token management failures without claiming success", async () => {
  const messages = [];
  await assert.rejects(runCli(["auth", "revoke", "token-name"], {
    authCommand: async () => { throw new Error("authority unavailable"); },
    output: (message) => messages.push(message),
  }), /authority unavailable/);
  assert.deepEqual(messages, []);
});

test("CLI reads piped input and refuses interactive input", () => {
  const script = `
    import { runCli } from "./dist/cli.js";
    if (process.argv[1] === "tty") Object.defineProperty(process.stdin, "isTTY", { value: true });
    const vault = { async put(secret) {
      if (secret.name !== "provider" || secret.key !== "fake-key") throw new Error("incorrect input");
    } };
    try { await runCli(["secret", "set", "provider"], { vault, output: () => {} }); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  `;
  const piped = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: new URL("..", import.meta.url),
    input: "fake-key\n",
    encoding: "utf8",
  });
  assert.equal(piped.status, 0, piped.stderr);
  assert.equal(piped.stdout, "");
  const tty = spawnSync(process.execPath, ["--input-type=module", "-e", script, "tty"], {
    cwd: new URL("..", import.meta.url),
    input: "fake-key\n",
    encoding: "utf8",
  });
  assert.equal(tty.status, 1);
  assert.match(tty.stderr, /pipe the secret/);
});
