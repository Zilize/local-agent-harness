#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { Command } from 'commander';

export interface DoctorReport {
  nodeVersion: string;
  platform: string;
  arch: string;
  nodePermissionModelSupported: boolean;
  openRouterApiKeyConfigured: boolean;
  status: 'ready' | 'degraded';
}

export function runDoctor(): DoctorReport {
  const permProbe = spawnSync(
    process.execPath,
    ['--permission', '-e', 'process.stdout.write(String(typeof process.permission?.has === "function"))'],
    {
      encoding: 'utf8',
      timeout: 5000,
      env: { PATH: process.env.PATH ?? '' }
    }
  );

  const nodePermissionModelSupported =
    permProbe.status === 0 && permProbe.stdout.trim() === 'true';

  const openRouterApiKeyConfigured = Boolean(
    process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY.trim().length > 0
  );

  return {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    nodePermissionModelSupported,
    openRouterApiKeyConfigured,
    status: nodePermissionModelSupported ? 'ready' : 'degraded'
  };
}

export function createProgram(): Command {
  const program = new Command();

  program
    .name('harness')
    .description('Local extensible AI Agent Harness CLI with isolated built-in plugins')
    .version('0.1.0');

  program
    .command('doctor')
    .description('Check local Linux runtime, Node.js --permission sandbox support, and API configuration')
    .option('--json', 'Output diagnostics as JSON')
    .action((options: { json?: boolean }) => {
      const report = runDoctor();
      if (options.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        return;
      }

      console.log(`Node.js version:          ${report.nodeVersion}`);
      console.log(`Platform / Arch:          ${report.platform} (${report.arch})`);
      console.log(
        `Node --permission guard:  ${report.nodePermissionModelSupported ? 'SUPPORTED' : 'UNAVAILABLE'}`
      );
      console.log(
        `OPENROUTER_API_KEY:       ${report.openRouterApiKeyConfigured ? 'CONFIGURED' : 'NOT SET'}`
      );
      console.log(`Overall runtime status:   ${report.status.toUpperCase()}`);
    });

  return program;
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('/cli/index.js') || process.argv[1].endsWith('/cli/index.ts'));

if (isDirectExecution) {
  createProgram().parse(process.argv);
}
