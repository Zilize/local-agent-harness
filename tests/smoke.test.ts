import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { runDoctor } from '../src/cli/index.js';

describe('Harness CLI runtime diagnostics & isolation capability', () => {
  it('reports Node 22 permission model support as ready', () => {
    const report = runDoctor();
    expect(report.platform).toBe('linux');
    expect(report.nodePermissionModelSupported).toBe(true);
    expect(report.status).toBe('ready');
  });

  it('blocks unauthorized filesystem reads inside a --permission child process', () => {
    const result = spawnSync(
      process.execPath,
      [
        '--permission',
        '-e',
        'const fs = require("node:fs"); fs.readFileSync("/etc/passwd", "utf8");'
      ],
      {
        encoding: 'utf8',
        timeout: 5000,
        env: { PATH: process.env.PATH ?? '' }
      }
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('ERR_ACCESS_DENIED');
  });
});
