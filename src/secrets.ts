// SPDX-License-Identifier: MIT
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join, resolve } from "node:path";

export interface SecretRecord {
  name: string;
  key: string;
}

export interface CredentialStore {
  put(secret: SecretRecord): Promise<void>;
  get(name: string): Promise<string | undefined>;
  delete(name: string): Promise<void>;
}

export interface SecretVaultOptions {
  store?: CredentialStore;
  /** Legacy files are only read by importLegacy, never used as a vault. */
  storagePath?: string;
}

export const DEFAULT_LEGACY_SECRET_PATH = join(homedir(), ".tinlynk", "connect", "secrets.json");
export const CONNECT_API_TOKEN_NAME = "connect-api-token";

export class SecretVault {
  private readonly store: CredentialStore;

  constructor(options: SecretVaultOptions = {}) {
    if (options.storagePath) {
      throw new Error("plaintext secret storage is no longer supported; use 'tlconnect secret import' explicitly");
    }
    this.store = options.store ?? createSystemStore();
  }

  async put(secret: SecretRecord): Promise<void> {
    validateSecret(secret);
    await this.store.put(secret);
  }

  async getSystem(name: string): Promise<SecretRecord | undefined> {
    validateName(name);
    const key = await this.store.get(name);
    return key === undefined ? undefined : { name, key };
  }

  async delete(name: string): Promise<void> {
    validateName(name);
    await this.store.delete(name);
  }

  async importLegacy(path = DEFAULT_LEGACY_SECRET_PATH): Promise<number> {
    const content = await readFile(resolve(path), "utf8");
    let data: unknown;
    try {
      data = JSON.parse(content);
    } catch {
      throw new Error("legacy secrets file contains invalid JSON");
    }
    if (!data || typeof data !== "object" || !Array.isArray((data as { secrets?: unknown }).secrets)) {
      throw new Error("legacy secrets file must contain a secrets array");
    }
    const secrets = (data as { secrets: SecretRecord[] }).secrets;
    const names = new Set<string>();
    for (const secret of secrets) {
      validateSecret(secret);
      if (secret.name === CONNECT_API_TOKEN_NAME) throw new Error("legacy secrets file contains the reserved Connect API token name");
      if (names.has(secret.name)) throw new Error("legacy secrets file contains duplicate names");
      names.add(secret.name);
    }
    for (let i = 0; i < secrets.length; i++) {
      try {
        await this.put(secrets[i]);
      } catch (error: unknown) {
        throw new Error(`legacy import failed after ${i} of ${secrets.length} secrets; earlier imports remain in the credential store`, { cause: error });
      }
    }
    return secrets.length;
  }
}

function validateName(name: string): void {
  if (typeof name !== "string" || !name || name.includes("\0")) throw new Error("secret name is required and must not contain NUL");
}

function validateSecret(secret: SecretRecord): void {
  if (!secret || typeof secret !== "object") throw new Error("invalid secret record");
  validateName(secret.name);
  if (typeof secret.key !== "string" || !secret.key || /[\0\r\n]/.test(secret.key)) {
    throw new Error("key is required and must not contain NUL or line breaks");
  }
}

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type CredentialCommand = (command: string, args: string[], input: string) => Promise<CommandResult>;

const runCommand: CredentialCommand = (command, args, input) => new Promise((resolveCommand, reject) => {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  child.on("error", () => reject(new Error(`could not start ${command}; ensure the OS credential store utility is installed`)));
  child.stdin.on("error", () => { /* The child exit status reports failures. */ });
  child.on("close", (code) => resolveCommand({ code, stdout, stderr }));
  child.stdin.end(input);
});

// The script is constant; names and credentials are passed only over stdin.
const MAC_SCRIPT = `
ObjC.import('Foundation');
ObjC.import('Security');
ObjC.bindFunction('SecItemCopyMatching', ['int', ['id', '^@']]);
ObjC.bindFunction('SecItemUpdate', ['int', ['id', 'id']]);
ObjC.bindFunction('SecItemAdd', ['int', ['id', '^@']]);
ObjC.bindFunction('SecItemDelete', ['int', ['id']]);
function run() {
  var input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  var request = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(input, $.NSUTF8StringEncoding)));
  function dict(keys, values) {
    return $.NSDictionary.dictionaryWithObjectsForKeys($(values), $(keys));
  }
  var keys = [$('class'), $('svce'), $('acct')];
  var values = [$('genp'), $('tinlynk-connect'), $(request.name)];
  var query = dict(keys, values);
  var status;
  if (request.op === 'get') {
    var result = Ref();
    status = $.SecItemCopyMatching(dict(keys.concat([$('r_Data')]), values.concat([$(true)])), result);
    if (status === 0) {
      var text = $.NSString.alloc.initWithDataEncoding(result[0], $.NSUTF8StringEncoding);
      if (!text) return JSON.stringify({ status: 'invalid-data' });
      return JSON.stringify({ status: 0, key: ObjC.unwrap(text) });
    }
  } else if (request.op === 'delete') {
    status = $.SecItemDelete(query);
  } else {
    var data = $.NSString.stringWithString(request.key).dataUsingEncoding($.NSUTF8StringEncoding);
    var update = dict([$('v_Data')], [data]);
    status = $.SecItemUpdate(query, update);
    if (status === -25300) {
      status = $.SecItemAdd(dict(keys.concat([$('v_Data')]), values.concat([data])), null);
      if (status === -25299) status = $.SecItemUpdate(query, update);
    }
  }
  return JSON.stringify({ status: Number(status) });
}`;

export function createSystemStore(os = platform(), run: CredentialCommand = runCommand): CredentialStore {
  if (os === "linux") {
    const args = (name: string) => ["service", "tinlynk-connect", "name", name];
    return {
      async put(secret) {
        const result = await run("secret-tool", ["store", "--label=TinLynk Connect", ...args(secret.name)], secret.key);
        if (result.code !== 0) throw new Error("OS credential store failed to save secret");
      },
      async get(name) {
        const result = await run("secret-tool", ["lookup", ...args(name)], "");
        if (result.code === 1 && !result.stderr) return undefined;
        if (result.code !== 0) throw new Error("OS credential store failed to look up secret");
        return result.stdout.replace(/\n$/, "");
      },
      async delete(name) {
        const result = await run("secret-tool", ["clear", ...args(name)], "");
        if (result.code !== 0) throw new Error("OS credential store failed to delete secret");
      },
    };
  }
  if (os === "darwin") {
    const invoke = async (op: string, name: string, key?: string): Promise<{ status: number; key?: string }> => {
      const result = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_SCRIPT], JSON.stringify({ op, name, key }));
      if (result.code !== 0) throw new Error("macOS Keychain operation failed");
      let payload: { status: number; key?: string };
      try {
        payload = JSON.parse(result.stdout);
      } catch {
        throw new Error("macOS Keychain returned an invalid response");
      }
      if (payload?.status !== 0 && payload?.status !== -25300) {
        throw new Error(`macOS Keychain operation failed (status ${typeof payload?.status === "number" ? payload.status : "unknown"})`);
      }
      return payload;
    };
    return {
      async put(secret) {
        const result = await invoke("put", secret.name, secret.key);
        if (result.status !== 0) throw new Error("macOS Keychain failed to save secret");
      },
      async get(name) {
        const result = await invoke("get", name);
        if (result.status === -25300) return undefined;
        if (typeof result.key !== "string") throw new Error("macOS Keychain returned invalid secret data");
        return result.key;
      },
      async delete(name) { await invoke("delete", name); },
    };
  }
  throw new Error(`OS credential storage is not supported on ${os}`);
}
