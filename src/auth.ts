// SPDX-License-Identifier: MIT
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { CONNECT_API_TOKEN_NAME, type SecretVault } from "./secrets.js";

export const TOKEN_REGISTRY_NAME = CONNECT_API_TOKEN_NAME;
export type AuthAction = "create" | "rotate" | "revoke" | "list";

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_TOKENS = 256;

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function validateName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) {
    throw new Error("token name must be 1-64 letters, digits, dots, underscores or hyphens, starting with a letter or digit");
  }
}

export class TokenAuthority {
  private tokens = new Map<string, string>();
  private readonly requests = new Map<string, Set<() => void>>();
  private pending: Promise<void> = Promise.resolve();
  private loaded = false;
  private unavailable = false;

  constructor(private readonly vault: Pick<SecretVault, "getSystem" | "put">) {}

  async load(): Promise<void> {
    if (this.requests.size) throw new Error("cannot reload token registry with active requests");
    this.loaded = false;
    this.unavailable = true;
    const stored = await this.vault.getSystem(TOKEN_REGISTRY_NAME);
    const tokens = new Map<string, string>();
    if (stored && TOKEN_PATTERN.test(stored.key)) {
      await this.vault.put({ name: TOKEN_REGISTRY_NAME, key: "{}" });
    } else if (stored) {
      let data: unknown;
      try {
        data = JSON.parse(stored.key);
      } catch {
        throw new Error("stored token registry is invalid JSON");
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("stored token registry is invalid");
      const entries = Object.entries(data);
      if (entries.length > MAX_TOKENS) throw new Error("stored token registry has too many tokens");
      const hashes = new Set<string>();
      for (const [name, hash] of entries) {
        validateName(name);
        if (typeof hash !== "string" || !HASH_PATTERN.test(hash) || hashes.has(hash)) {
          throw new Error("stored token registry has invalid or duplicate hashes");
        }
        tokens.set(name, hash);
        hashes.add(hash);
      }
    }
    this.tokens = tokens;
    this.loaded = true;
    this.unavailable = false;
  }

  authenticate(authorization: string | undefined, apiKey: string | string[] | undefined): string | undefined {
    if (!this.loaded || this.unavailable) return undefined;
    const bearer = authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/i)?.[1];
    const token = bearer ?? (typeof apiKey === "string" ? apiKey : undefined);
    if (!token || !TOKEN_PATTERN.test(token)) return undefined;
    const actual = Buffer.from(hashToken(token), "hex");
    for (const [name, hash] of this.tokens) {
      if (timingSafeEqual(actual, Buffer.from(hash, "hex"))) return name;
    }
    return undefined;
  }

  // Call immediately after authenticate, without an intervening await.
  track(name: string, cancel: () => void): () => void {
    if (!this.loaded || this.unavailable || !this.tokens.has(name)) {
      cancel();
      return () => {};
    }
    let active = this.requests.get(name);
    if (!active) {
      active = new Set();
      this.requests.set(name, active);
    }
    active.add(cancel);
    return () => {
      active.delete(cancel);
      if (active.size === 0 && this.requests.get(name) === active) this.requests.delete(name);
    };
  }

  execute(action: AuthAction, name?: string): Promise<string> {
    const result = this.pending.then(() => this.run(action, name));
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  private async run(action: AuthAction, name?: string): Promise<string> {
    if (!this.loaded || this.unavailable) throw new Error("token authority is unavailable; restart Connect");
    if (action === "list") {
      if (name !== undefined) throw new Error("list does not accept a token name");
      return [...this.tokens.keys()].sort().join("\n");
    }
    if (action !== "create" && action !== "rotate" && action !== "revoke") throw new Error("invalid token action");
    validateName(name);
    const exists = this.tokens.has(name);
    if (action === "create" && exists) throw new Error("token name already exists");
    if (action !== "create" && !exists) throw new Error("unknown token name");
    if (action === "create" && this.tokens.size >= MAX_TOKENS) throw new Error("token registry is full");

    const next = new Map(this.tokens);
    const token = action === "revoke" ? undefined : randomBytes(32).toString("base64url");
    if (token) next.set(name, hashToken(token));
    else next.delete(name);

    try {
      await this.vault.put({ name: TOKEN_REGISTRY_NAME, key: JSON.stringify(Object.fromEntries(next)) });
    } catch {
      // A store may have written before reporting failure; don't use a possibly stale snapshot.
      this.unavailable = true;
      this.cancelAll();
      throw new Error("token registry write failed; authority disabled, restart Connect and verify token state");
    }
    this.tokens = next;
    if (action !== "create" && !this.cancelName(name)) {
      this.unavailable = true;
      this.cancelAll();
      throw new Error("request cancellation failed; authority disabled, restart Connect");
    }
    this.unavailable = false;
    return token ?? `Token "${name}" revoked.`;
  }

  private cancelName(name: string): boolean {
    const active = this.requests.get(name);
    if (!active) return true;
    this.requests.delete(name);
    let succeeded = true;
    for (const cancel of active) {
      try { cancel(); } catch { succeeded = false; }
    }
    return succeeded;
  }

  private cancelAll(): void {
    for (const name of this.requests.keys()) this.cancelName(name);
  }
}
