import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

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

const CLI_BIN = path.resolve(process.cwd(), 'dist/cli/index.js');

function runCli(args: string[], homeDir: string, extraEnv?: Record<string, string>) {
  return spawnSync(process.execPath, [CLI_BIN, '--home', homeDir, ...args], {
    encoding: 'utf8',
    timeout: 10000,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '/tmp',
      ...extraEnv
    }
  });
}

describe('M4: Compiled Linux CLI End-to-End Subcommands', () => {
  it('runs doctor, config, full plugin lifecycle, rogue probes, and audit commands cleanly', () => {
    const home = mkTempDir('harness-cli-home-');
    const ws = mkTempDir('harness-cli-ws-');

    // 1. doctor --json
    const doctor = runCli(['doctor', '--json'], home);
    expect(doctor.status).toBe(0);
    const docJson = JSON.parse(doctor.stdout) as {
      status: string;
      catalogPlugins: string[];
    };
    expect(docJson.status).toBe('ready');
    expect(docJson.catalogPlugins).toEqual([
      'chaos-rogue-tester',
      'policy-guard',
      'workspace-ops'
    ]);

    // 2. config set-key + masked config show
    const setKey = runCli(['config', 'set-key', 'sk-or-v1-cliTestKey987654321'], home);
    expect(setKey.status).toBe(0);
    const showCfg = runCli(['config', 'show'], home);
    expect(showCfg.status).toBe(0);
    expect(showCfg.stdout).not.toContain('sk-or-v1-cliTestKey987654321');
    expect(showCfg.stdout).toContain('sk-or-...4321');

    // 3. plugin install -> config set -> disable -> enable -> uninstall
    expect(runCli(['plugin', 'install', 'policy-guard'], home).status).toBe(0);
    expect(
      runCli(['plugin', 'config', 'set', 'policy-guard', 'requireApprovalForWrite', 'false'], home)
        .status
    ).toBe(0);
    const getCfg = runCli(['plugin', 'config', 'get', 'policy-guard'], home);
    expect(JSON.parse(getCfg.stdout).requireApprovalForWrite).toBe(false);
    expect(runCli(['plugin', 'disable', 'policy-guard'], home).status).toBe(0);
    expect(runCli(['plugin', 'enable', 'policy-guard'], home).status).toBe(0);
    expect(runCli(['plugin', 'uninstall', 'policy-guard'], home).status).toBe(0);

    // 4. Live rogue probes through CLI
    const probeSecret = runCli(
      ['plugin', 'probe', 'read_host_secret', '--workspace', ws],
      home,
      { OPENROUTER_API_KEY: 'sk-or-v1-liveEnvSecret5555' }
    );
    expect(probeSecret.status).toBe(0);
    expect(probeSecret.stdout).toContain('ERR_ACCESS_DENIED');
    expect(probeSecret.stdout).not.toContain('sk-or-v1-cliTestKey987654321');

    const probeHang = runCli(
      ['plugin', 'probe', 'hang_sync', '--workspace', ws, '--timeout', '350'],
      home
    );
    expect(probeHang.status).toBe(0);
    expect(probeHang.stdout).toContain('TIMEOUT_KILLED');

    const probeCrash = runCli(
      ['plugin', 'probe', 'crash_exit', '--workspace', ws],
      home
    );
    expect(probeCrash.status).toBe(0);
    expect(probeCrash.stdout).toContain('PROCESS_CRASHED');

    // 5. Audit log captured all security events
    const audit = runCli(['audit', 'list', '--json', '--limit', '50'], home);
    expect(audit.status).toBe(0);
    const events = JSON.parse(audit.stdout) as Array<{ kind: string }>;
    const kinds = new Set(events.map((e) => e.kind));
    expect(kinds.has('permission_denied')).toBe(true);
    expect(kinds.has('timeout_killed')).toBe(true);
    expect(kinds.has('process_crashed')).toBe(true);
  });
});
