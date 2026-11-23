// SPDX-License-Identifier: MIT
import { type ModelConfig, type ProviderConfig } from "./config.js";

export interface ResolvedModel {
  id: string;
  providerName: string;
  provider: ProviderConfig;
  model: ModelConfig;
}

export interface ModelCatalogOptions {
  models?: Record<string, ModelConfig>;
  providers?: Record<string, ProviderConfig>;
}

export class ModelCatalog {
  private readonly models: Record<string, ModelConfig>;
  private readonly providers: Record<string, ProviderConfig>;

  constructor(options: ModelCatalogOptions = {}) {
    this.models = options.models ?? {};
    this.providers = options.providers ?? {};
  }

  list(): Array<{ id: string } & ModelConfig> {
    return Object.entries(this.models).map(([id, model]) => ({ id, ...cleanModel(model) }));
  }

  resolve(id: string): ResolvedModel | undefined {
    const model = this.models[id.trim()];
    if (!model) return undefined;
    const provider = this.providers[model.provider];
    if (!provider) return undefined;
    return {
      id: id.trim(),
      providerName: model.provider,
      provider,
      model: cleanModel(model),
    };
  }

  entries(): ResolvedModel[] {
    return Object.keys(this.models)
      .map((id) => this.resolve(id))
      .filter((entry): entry is ResolvedModel => Boolean(entry));
  }
}

function cleanModel(model: ModelConfig): ModelConfig {
  return {
    provider: model.provider,
    model_name: model.model_name.trim(),
    capabilities: model.capabilities?.slice(),
    limits: model.limits ? { ...model.limits } : undefined,
  };
}
