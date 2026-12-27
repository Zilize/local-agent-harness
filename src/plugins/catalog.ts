import fs from 'node:fs';
import path from 'node:path';
import { PluginManifestSchema } from '../shared/protocol.js';
import { PluginManifest } from '../shared/types.js';

export interface CatalogEntry {
  manifest: PluginManifest;
  sourceDir: string;
}

export class PluginCatalog {
  constructor(private readonly catalogDir: string) {}

  list(): CatalogEntry[] {
    if (!fs.existsSync(this.catalogDir)) {
      return [];
    }

    const entries: CatalogEntry[] = [];
    const dirents = fs.readdirSync(this.catalogDir, { withFileTypes: true });

    for (const dirent of dirents) {
      if (!dirent.isDirectory()) {
        continue;
      }
      const pluginDir = path.join(this.catalogDir, dirent.name);
      const manifestPath = path.join(pluginDir, 'plugin.json');
      if (!fs.existsSync(manifestPath)) {
        continue;
      }

      const manifest = this.readManifest(pluginDir);
      entries.push({ manifest, sourceDir: pluginDir });
    }

    return entries.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
  }

  get(pluginId: string): CatalogEntry | null {
    return this.list().find((entry) => entry.manifest.id === pluginId) ?? null;
  }

  readManifest(pluginDir: string): PluginManifest {
    const manifestPath = path.join(pluginDir, 'plugin.json');
    const raw = fs.readFileSync(manifestPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    const manifest = PluginManifestSchema.parse(parsed);

    const resolvedEntry = path.resolve(pluginDir, manifest.entry);
    const resolvedDir = path.resolve(pluginDir);
    if (
      !resolvedEntry.startsWith(`${resolvedDir}${path.sep}`) ||
      !fs.existsSync(resolvedEntry)
    ) {
      throw new Error(
        `Invalid plugin entry "${manifest.entry}" for plugin "${manifest.id}"`
      );
    }

    return manifest;
  }
}
