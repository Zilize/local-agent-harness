import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface HarnessPaths {
  homeDir: string;
  secretsDir: string;
  configFile: string;
  sessionsDir: string;
  pluginsDir: string;
  installedPluginsDir: string;
  pluginRegistryFile: string;
  auditDir: string;
  auditFile: string;
  catalogDir: string;
}

export function resolvePackageRoot(): string {
  const currentFile = fileURLToPath(import.meta.url);
  // src/core/paths.ts or dist/core/paths.js -> package root is ../../
  return path.resolve(path.dirname(currentFile), '..', '..');
}

export function resolveHarnessPaths(customHomeDir?: string, customCatalogDir?: string): HarnessPaths {
  const homeDir = path.resolve(
    customHomeDir ??
      process.env.HARNESS_HOME ??
      path.join(os.homedir(), '.local-agent-harness')
  );

  const secretsDir = path.join(homeDir, 'secrets');
  const sessionsDir = path.join(homeDir, 'sessions');
  const pluginsDir = path.join(homeDir, 'plugins');
  const installedPluginsDir = path.join(pluginsDir, 'installed');
  const auditDir = path.join(homeDir, 'audit');
  const catalogDir = path.resolve(
    customCatalogDir ?? path.join(resolvePackageRoot(), 'plugins-catalog')
  );

  return {
    homeDir,
    secretsDir,
    configFile: path.join(secretsDir, 'config.json'),
    sessionsDir,
    pluginsDir,
    installedPluginsDir,
    pluginRegistryFile: path.join(pluginsDir, 'registry.json'),
    auditDir,
    auditFile: path.join(auditDir, 'events.jsonl'),
    catalogDir
  };
}

export function ensureHarnessDirs(paths: HarnessPaths): void {
  fs.mkdirSync(paths.homeDir, { recursive: true });
  fs.mkdirSync(paths.secretsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(paths.sessionsDir, { recursive: true });
  fs.mkdirSync(paths.pluginsDir, { recursive: true });
  fs.mkdirSync(paths.installedPluginsDir, { recursive: true });
  fs.mkdirSync(paths.auditDir, { recursive: true });
}
