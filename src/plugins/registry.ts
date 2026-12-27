import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AuditLog } from '../core/audit-log.js';
import { ensureHarnessDirs, HarnessPaths } from '../core/paths.js';
import {
  InstalledPluginRecord,
  PluginLifecycleState,
  PluginManifest,
  PluginSummary
} from '../shared/types.js';
import { PluginCatalog } from './catalog.js';

interface RegistryFileShape {
  version: 1;
  plugins: Record<string, InstalledPluginRecord>;
}

export function parseCliConfigValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  if (
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return raw;
    }
  }
  return raw;
}

export function validateConfigAgainstSchema(
  config: Record<string, unknown>,
  schema: Record<string, unknown>
): void {
  const properties = schema.properties as
    | Record<string, { type?: string; enum?: unknown[] }>
    | undefined;
  if (!properties) {
    return;
  }

  for (const [key, value] of Object.entries(config)) {
    const propSchema = properties[key];
    if (!propSchema) {
      throw new Error(`Unknown configuration key "${key}". Allowed keys: ${Object.keys(properties).join(', ')}`);
    }
    if (propSchema.type) {
      const valid =
        (propSchema.type === 'boolean' && typeof value === 'boolean') ||
        (propSchema.type === 'number' && typeof value === 'number' && !Number.isNaN(value)) ||
        (propSchema.type === 'integer' && typeof value === 'number' && Number.isInteger(value)) ||
        (propSchema.type === 'string' && typeof value === 'string') ||
        (propSchema.type === 'array' && Array.isArray(value)) ||
        (propSchema.type === 'object' &&
          value !== null &&
          typeof value === 'object' &&
          !Array.isArray(value));
      if (!valid) {
        throw new Error(
          `Invalid type for config key "${key}": expected ${propSchema.type}, received ${Array.isArray(value) ? 'array' : typeof value}`
        );
      }
    }
    if (propSchema.enum && !propSchema.enum.includes(value)) {
      throw new Error(
        `Invalid value for config key "${key}": must be one of ${propSchema.enum.map(String).join(', ')}`
      );
    }
  }
}

export class PluginRegistry {
  private readonly catalog: PluginCatalog;
  private state: RegistryFileShape;

  constructor(
    private readonly paths: HarnessPaths,
    private readonly auditLog: AuditLog
  ) {
    this.catalog = new PluginCatalog(paths.catalogDir);
    this.state = this.readStateFromDisk();
  }

  getCatalog(): PluginCatalog {
    return this.catalog;
  }

  reloadFromDisk(): void {
    this.state = this.readStateFromDisk();
  }

  private readStateFromDisk(): RegistryFileShape {
    if (!fs.existsSync(this.paths.pluginRegistryFile)) {
      return { version: 1, plugins: {} };
    }
    try {
      const raw = fs.readFileSync(this.paths.pluginRegistryFile, 'utf8');
      const parsed = JSON.parse(raw) as RegistryFileShape;
      return {
        version: 1,
        plugins: parsed.plugins ?? {}
      };
    } catch {
      return { version: 1, plugins: {} };
    }
  }

  private writeStateToDisk(): void {
    ensureHarnessDirs(this.paths);
    const tmp = `${this.paths.pluginRegistryFile}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, this.paths.pluginRegistryFile);
  }

  install(pluginId: string, options?: { enable?: boolean }): InstalledPluginRecord {
    this.reloadFromDisk();
    const item = this.catalog.get(pluginId);
    if (!item) {
      throw new Error(`Built-in plugin "${pluginId}" not found in catalog.`);
    }

    ensureHarnessDirs(this.paths);
    const targetDir = path.join(this.paths.installedPluginsDir, pluginId);
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.cpSync(item.sourceDir, targetDir, { recursive: true });

    const now = new Date().toISOString();
    const existing = this.state.plugins[pluginId];
    const record: InstalledPluginRecord = {
      id: item.manifest.id,
      version: item.manifest.version,
      installedAt: existing?.installedAt ?? now,
      updatedAt: now,
      installPath: targetDir,
      enabled: options?.enable ?? true,
      config: { ...item.manifest.defaultConfig, ...(existing?.config ?? {}) },
      faulted: false,
      lastError: undefined,
      faultCount: 0
    };

    this.state.plugins[pluginId] = record;
    this.writeStateToDisk();

    this.auditLog.record({
      pluginId,
      severity: 'info',
      kind: 'plugin_installed',
      message: `Installed built-in plugin "${pluginId}" v${record.version} (enabled=${record.enabled})`
    });

    return record;
  }

  uninstall(pluginId: string): void {
    this.reloadFromDisk();
    const record = this.state.plugins[pluginId];
    if (!record) {
      throw new Error(`Plugin "${pluginId}" is not installed.`);
    }

    fs.rmSync(record.installPath, { recursive: true, force: true });
    delete this.state.plugins[pluginId];
    this.writeStateToDisk();

    this.auditLog.record({
      pluginId,
      severity: 'info',
      kind: 'plugin_uninstalled',
      message: `Uninstalled plugin "${pluginId}"`
    });
  }

  enable(pluginId: string): InstalledPluginRecord {
    this.reloadFromDisk();
    const record = this.requireInstalled(pluginId);
    record.enabled = true;
    record.faulted = false;
    record.lastError = undefined;
    record.updatedAt = new Date().toISOString();
    this.writeStateToDisk();

    this.auditLog.record({
      pluginId,
      severity: 'info',
      kind: 'plugin_enabled',
      message: `Enabled plugin "${pluginId}"`
    });

    return record;
  }

  disable(pluginId: string): InstalledPluginRecord {
    this.reloadFromDisk();
    const record = this.requireInstalled(pluginId);
    record.enabled = false;
    record.updatedAt = new Date().toISOString();
    this.writeStateToDisk();

    this.auditLog.record({
      pluginId,
      severity: 'info',
      kind: 'plugin_disabled',
      message: `Disabled plugin "${pluginId}"`
    });

    return record;
  }

  setConfig(
    pluginId: string,
    patch: Record<string, unknown>,
    options?: { replace?: boolean }
  ): InstalledPluginRecord {
    this.reloadFromDisk();
    const record = this.requireInstalled(pluginId);
    const manifest = this.getInstalledManifest(pluginId);

    const nextConfig = options?.replace
      ? { ...manifest.defaultConfig, ...patch }
      : { ...record.config, ...patch };

    validateConfigAgainstSchema(nextConfig, manifest.configSchema);

    record.config = nextConfig;
    record.updatedAt = new Date().toISOString();
    this.writeStateToDisk();

    this.auditLog.record({
      pluginId,
      severity: 'info',
      kind: 'plugin_reconfigured',
      message: `Updated config for plugin "${pluginId}"`,
      details: { updatedKeys: Object.keys(patch) }
    });

    return record;
  }

  setConfigKey(pluginId: string, key: string, rawValue: string): InstalledPluginRecord {
    const parsed = parseCliConfigValue(rawValue);
    return this.setConfig(pluginId, { [key]: parsed });
  }

  markFaulted(
    pluginId: string,
    errorMessage: string,
    options?: { autoDisable?: boolean }
  ): InstalledPluginRecord | null {
    this.reloadFromDisk();
    const record = this.state.plugins[pluginId];
    if (!record) {
      return null;
    }
    record.faulted = true;
    record.lastError = errorMessage;
    record.faultCount += 1;
    if (options?.autoDisable ?? true) {
      record.enabled = false;
    }
    record.updatedAt = new Date().toISOString();
    this.writeStateToDisk();
    return record;
  }

  getInstalledRecord(pluginId: string): InstalledPluginRecord | null {
    return this.state.plugins[pluginId] ?? null;
  }

  listInstalledRecords(): InstalledPluginRecord[] {
    return Object.values(this.state.plugins).sort((a, b) => a.id.localeCompare(b.id));
  }

  getInstalledManifest(pluginId: string): PluginManifest {
    const record = this.requireInstalled(pluginId);
    return this.catalog.readManifest(record.installPath);
  }

  listSummaries(): PluginSummary[] {
    this.reloadFromDisk();
    const catalogItems = this.catalog.list();
    const summaries: PluginSummary[] = [];

    for (const item of catalogItems) {
      const record = this.state.plugins[item.manifest.id];
      const manifest = record
        ? this.catalog.readManifest(record.installPath)
        : item.manifest;

      let state: PluginLifecycleState = 'available';
      if (record) {
        if (record.faulted) {
          state = 'faulted';
        } else if (record.enabled) {
          state = 'enabled';
        } else {
          state = 'installed_disabled';
        }
      }

      summaries.push({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        description: manifest.description,
        category: manifest.category,
        state,
        installed: Boolean(record),
        enabled: Boolean(record?.enabled),
        faulted: Boolean(record?.faulted),
        lastError: record?.lastError,
        tools: manifest.tools.map((t) => t.name),
        hooks: manifest.hooks,
        permissions: manifest.permissions,
        config: record ? { ...record.config } : { ...manifest.defaultConfig }
      });
    }

    return summaries;
  }

  getSummary(pluginId: string): PluginSummary | null {
    return this.listSummaries().find((s) => s.id === pluginId) ?? null;
  }

  private requireInstalled(pluginId: string): InstalledPluginRecord {
    const record = this.state.plugins[pluginId];
    if (!record) {
      throw new Error(
        `Plugin "${pluginId}" is not installed. Install it first with \`plugin install ${pluginId}\`.`
      );
    }
    return record;
  }
}
