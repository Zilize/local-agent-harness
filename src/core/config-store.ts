import fs from 'node:fs';
import { HarnessConfig } from '../shared/types.js';
import { ensureHarnessDirs, HarnessPaths } from './paths.js';

export const DEFAULT_HARNESS_CONFIG: HarnessConfig = {
  openRouterBaseUrl: 'https://openrouter.ai/api/v1',
  defaultModel: 'deepseek/deepseek-chat-v3-0324',
  pluginTimeoutMs: 5000,
  maxStepsPerTurn: 12
};

export function maskSecret(value?: string): string {
  if (!value || value.length === 0) {
    return '(not set)';
  }
  if (value.length <= 10) {
    return '****';
  }
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

export class ConfigStore {
  constructor(private readonly paths: HarnessPaths) {}

  loadStored(): Partial<HarnessConfig> {
    if (!fs.existsSync(this.paths.configFile)) {
      return {};
    }
    try {
      const raw = fs.readFileSync(this.paths.configFile, 'utf8');
      return JSON.parse(raw) as Partial<HarnessConfig>;
    } catch {
      return {};
    }
  }

  load(): HarnessConfig {
    const stored = this.loadStored();
    return {
      openRouterApiKey:
        process.env.OPENROUTER_API_KEY?.trim() || stored.openRouterApiKey,
      openRouterBaseUrl:
        process.env.OPENROUTER_BASE_URL?.trim() ||
        stored.openRouterBaseUrl ||
        DEFAULT_HARNESS_CONFIG.openRouterBaseUrl,
      defaultModel:
        process.env.OPENROUTER_MODEL?.trim() ||
        stored.defaultModel ||
        DEFAULT_HARNESS_CONFIG.defaultModel,
      pluginTimeoutMs:
        typeof stored.pluginTimeoutMs === 'number' && stored.pluginTimeoutMs > 0
          ? stored.pluginTimeoutMs
          : DEFAULT_HARNESS_CONFIG.pluginTimeoutMs,
      maxStepsPerTurn:
        typeof stored.maxStepsPerTurn === 'number' && stored.maxStepsPerTurn > 0
          ? stored.maxStepsPerTurn
          : DEFAULT_HARNESS_CONFIG.maxStepsPerTurn
    };
  }

  update(patch: Partial<HarnessConfig>): HarnessConfig {
    ensureHarnessDirs(this.paths);
    const current = this.loadStored();
    const merged: Partial<HarnessConfig> = {
      ...current,
      ...patch
    };

    const tempPath = `${this.paths.configFile}.tmp.${process.pid}`;
    fs.writeFileSync(tempPath, `${JSON.stringify(merged, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    });
    fs.renameSync(tempPath, this.paths.configFile);
    fs.chmodSync(this.paths.configFile, 0o600);
    return this.load();
  }
}
