// SPDX-License-Identifier: MIT
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { parse, stringify } from "yaml";

export type ProviderType = "openai" | "openai-compatible" | "ollama" | "anthropic";
export type AuthType = "none" | "bearer";

export interface ProviderAuthConfig {
  type: AuthType;
  secret_ref?: string;
}

export interface ProviderDefaults {
  timeout_seconds?: number;
  max_retries?: number;
}

export interface ProviderConfig {
  type: ProviderType;
  enabled?: boolean;
  base_url: string;
  auth?: ProviderAuthConfig;
  defaults?: ProviderDefaults;
}

export interface ModelConfig {
  provider: string;
  model_name: string;
  capabilities?: string[];
  limits?: {
    context_window?: number;
    max_output_tokens?: number;
  };
}

export interface ConnectConfig {
  server?: {
    host?: string;
    port?: number;
    bodyLimitBytes?: number;
  };
  providers?: Record<string, ProviderConfig>;
  models?: Record<string, ModelConfig>;
  secrets?: {
    storagePath?: string;
  };
}

export interface ConnectConfigLoadResult {
  path: string;
  config: ConnectConfig;
}

export const DEFAULT_CONNECT_CONFIG_PATH = join(homedir(), ".tinlynk", "connect", "config.yaml");

export function loadConnectConfig(configPath?: string): ConnectConfigLoadResult {
  const path = resolve(configPath || DEFAULT_CONNECT_CONFIG_PATH);
  if (!existsSync(path)) createMinimalConfig(path);
  const parsed = parse(readFileSync(path, "utf8")) as ConnectConfig;
  normalizeConnectConfig(parsed);
  validateConnectConfig(parsed);
  return { path, config: parsed };
}

function createMinimalConfig(path: string): void {
  const config: ConnectConfig = {
    server: {
      host: "127.0.0.1",
      port: 8730,
    },
    providers: {},
    models: {},
  };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, stringify(config), { encoding: "utf8", mode: 0o600 });
}

function normalizeConnectConfig(config: ConnectConfig): void {
  if (config.secrets?.storagePath) {
    config.secrets.storagePath = expandHome(config.secrets.storagePath);
  }
}

function validateConnectConfig(config: ConnectConfig): void {
  if (!config || typeof config !== "object") throw new Error("connect config must be an object");
  if (config.server) {
    if (config.server.host !== undefined && typeof config.server.host !== "string") {
      throw new Error("server.host must be a string");
    }
    if (config.server.port !== undefined && !isPort(config.server.port)) {
      throw new Error("server.port must be an integer from 0 to 65535");
    }
    if (config.server.bodyLimitBytes !== undefined && !isPositiveInteger(config.server.bodyLimitBytes)) {
      throw new Error("server.bodyLimitBytes must be a positive integer");
    }
  }
  if (config.providers === undefined) config.providers = {};
  if (config.models === undefined) config.models = {};
  if (!isRecord(config.providers)) {
    throw new Error("providers must be an object");
  }
  if (!isRecord(config.models)) {
    throw new Error("models must be an object");
  }
  for (const [name, provider] of Object.entries(config.providers)) {
    validateProvider(name, provider);
  }
  for (const [name, model] of Object.entries(config.models)) {
    validateModel(name, model, config.providers);
  }
  if (config.secrets?.storagePath !== undefined) {
    throw new Error("secrets.storagePath is no longer supported; import the legacy file with the secret CLI and remove this setting");
  }
}

function validateProvider(name: string, provider: unknown): asserts provider is ProviderConfig {
  if (!isRecord(provider)) throw new Error(`providers.${name} must be an object`);
  if (!isNonEmptyString(provider.type)) throw new Error(`providers.${name}.type must be a non-empty string`);
  if (!["openai", "openai-compatible", "ollama", "anthropic"].includes(provider.type)) {
    throw new Error(`providers.${name}.type is not supported`);
  }
  if (provider.enabled !== undefined && typeof provider.enabled !== "boolean") {
    throw new Error(`providers.${name}.enabled must be a boolean`);
  }
  if (!isNonEmptyString(provider.base_url)) throw new Error(`providers.${name}.base_url must be a non-empty string`);
  if (provider.auth !== undefined) {
    if (!isRecord(provider.auth)) throw new Error(`providers.${name}.auth must be an object`);
    if (!["none", "bearer"].includes(String(provider.auth.type))) {
      throw new Error(`providers.${name}.auth.type must be none or bearer`);
    }
    if (provider.auth.secret_ref !== undefined && typeof provider.auth.secret_ref !== "string") {
      throw new Error(`providers.${name}.auth.secret_ref must be a string`);
    }
  }
  if (provider.defaults !== undefined) {
    if (!isRecord(provider.defaults)) throw new Error(`providers.${name}.defaults must be an object`);
    if (provider.defaults.timeout_seconds !== undefined && (!isPositiveInteger(provider.defaults.timeout_seconds) || provider.defaults.timeout_seconds > 2_147_483)) {
      throw new Error(`providers.${name}.defaults.timeout_seconds must be an integer from 1 to 2147483`);
    }
    if (provider.defaults.max_retries !== undefined && (typeof provider.defaults.max_retries !== "number" || !Number.isInteger(provider.defaults.max_retries) || provider.defaults.max_retries < 0 || provider.defaults.max_retries > 10)) {
      throw new Error(`providers.${name}.defaults.max_retries must be an integer from 0 to 10`);
    }
  }
}

function validateModel(name: string, model: unknown, providers: Record<string, ProviderConfig>): asserts model is ModelConfig {
  if (!isRecord(model)) throw new Error(`models.${name} must be an object`);
  if (!isNonEmptyString(model.provider)) throw new Error(`models.${name}.provider must be a non-empty string`);
  if (!providers[model.provider]) throw new Error(`models.${name}.provider references unknown provider`);
  if (!isNonEmptyString(model.model_name)) throw new Error(`models.${name}.model_name must be a non-empty string`);
  if (model.capabilities !== undefined) {
    if (!Array.isArray(model.capabilities) || !model.capabilities.every(isNonEmptyString)) {
      throw new Error(`models.${name}.capabilities must be an array of strings`);
    }
  }
  if (model.limits !== undefined) {
    if (!isRecord(model.limits)) throw new Error(`models.${name}.limits must be an object`);
    if (model.limits.context_window !== undefined && !isPositiveInteger(model.limits.context_window)) {
      throw new Error(`models.${name}.limits.context_window must be a positive integer`);
    }
    if (model.limits.max_output_tokens !== undefined && !isPositiveInteger(model.limits.max_output_tokens)) {
      throw new Error(`models.${name}.limits.max_output_tokens must be a positive integer`);
    }
  }
}

function isPositiveInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isPort(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 65535;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}
