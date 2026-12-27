import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/core/audit-log.js';
import { resolveHarnessPaths } from '../src/core/paths.js';
import { PluginRegistry } from '../src/plugins/registry.js';
import { PluginRuntime } from '../src/plugins/runtime.js';

const tempDirs: string[] = [];
function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('M2: Built-in Plugin Catalog & Full Lifecycle Management', () => {
  it('supports install, inspect, validate/update config, disable, enable, and uninstall cleanly', async () => {
    const home = mkTempDir('harness-home-');
    const workspace = mkTempDir('harness-ws-');
    const paths = resolveHarnessPaths(home);
    const audit = new AuditLog(paths);
    const registry = new PluginRegistry(paths, audit);
    const runtime = new PluginRuntime(registry, audit, {
      workspaceDir: workspace,
      defaultTimeoutMs: 2000
    });

    try {
      // 1. Catalog discovers all 3 built-in plugins in "available" state
      const initial = registry.listSummaries();
      expect(initial.map((s) => s.id)).toEqual([
        'chaos-rogue-tester',
        'policy-guard',
        'workspace-ops'
      ]);
      expect(initial.every((s) => s.state === 'available' && !s.installed)).toBe(true);

      // 2. Install workspace-ops and start its isolated worker
      const installed = registry.install('workspace-ops', { enable: true });
      expect(fs.existsSync(path.join(installed.installPath, 'plugin.json'))).toBe(true);
      await runtime.syncState();
      expect(runtime.getActiveTools().map((t) => t.name)).toContain('ws_read_file');

      // 3. Inspect summary & validate config schema enforcement
      const info = registry.getSummary('workspace-ops');
      expect(info?.state).toBe('enabled');
      expect(info?.config.readOnly).toBe(false);

      expect(() =>
        registry.setConfigKey('workspace-ops', 'readOnly', 'not-a-boolean')
      ).toThrow(/Invalid type/);
      expect(() =>
        registry.setConfigKey('workspace-ops', 'unknownKey', '123')
      ).toThrow(/Unknown configuration key/);

      // 4. Valid hot config update
      const reconfigured = registry.setConfigKey('workspace-ops', 'readOnly', 'true');
      expect(reconfigured.config.readOnly).toBe(true);
      await runtime.syncState();

      // 5. Disable stops worker and removes tools
      registry.disable('workspace-ops');
      await runtime.syncState();
      expect(registry.getSummary('workspace-ops')?.state).toBe('installed_disabled');
      expect(runtime.getActiveTools()).toHaveLength(0);

      // 6. Re-enable restores worker & tools
      registry.enable('workspace-ops');
      await runtime.syncState();
      expect(registry.getSummary('workspace-ops')?.state).toBe('enabled');
      expect(runtime.getActiveTools().length).toBeGreaterThan(0);

      // 7. Uninstall removes installed copy & returns plugin to "available"
      registry.uninstall('workspace-ops');
      await runtime.syncState();
      expect(fs.existsSync(installed.installPath)).toBe(false);
      expect(registry.getSummary('workspace-ops')?.state).toBe('available');
      expect(runtime.getActiveTools()).toHaveLength(0);

      // 8. Audit log recorded all lifecycle transitions
      const kinds = audit.list({ pluginId: 'workspace-ops' }).map((e) => e.kind);
      expect(kinds).toEqual([
        'plugin_installed',
        'plugin_reconfigured',
        'plugin_disabled',
        'plugin_enabled',
        'plugin_uninstalled'
      ]);
    } finally {
      await runtime.shutdownAll();
    }
  });
});
