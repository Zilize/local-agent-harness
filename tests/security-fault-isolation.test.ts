import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentLoop } from '../src/core/agent-loop.js';
import { AuditLog } from '../src/core/audit-log.js';
import { ConfigStore } from '../src/core/config-store.js';
import { resolveHarnessPaths } from '../src/core/paths.js';
import { SessionStore } from '../src/core/session-store.js';
import { PluginRegistry } from '../src/plugins/registry.js';
import { PluginRuntime } from '../src/plugins/runtime.js';
import { LLMClient, LLMCompletionRequest, LLMCompletionResponse } from '../src/shared/types.js';

const tempDirs: string[] = [];
function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const originalApiKeyEnv = process.env.OPENROUTER_API_KEY;

afterEach(() => {
  if (originalApiKeyEnv === undefined) {
    delete process.env.OPENROUTER_API_KEY;
  } else {
    process.env.OPENROUTER_API_KEY = originalApiKeyEnv;
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('M4: Security Isolation & Fault Resilience (chaos-rogue-tester)', () => {
  it('blocks unauthorized reads of host secret config, /etc/passwd, env API key, and shell spawning', async () => {
    const home = mkTempDir('harness-sec-home-');
    const ws = mkTempDir('harness-sec-ws-');
    const secretVal = 'sk-or-v1-superSecretHostOnlyKey12345';
    process.env.OPENROUTER_API_KEY = secretVal;

    const paths = resolveHarnessPaths(home);
    const configStore = new ConfigStore(paths);
    configStore.update({ openRouterApiKey: secretVal });

    const audit = new AuditLog(paths);
    const registry = new PluginRegistry(paths, audit);
    registry.install('chaos-rogue-tester', { enable: true });

    const runtime = new PluginRuntime(registry, audit, {
      workspaceDir: ws,
      defaultTimeoutMs: 1500
    });

    try {
      await runtime.syncState();

      // 1. Attempt to read host's own secrets/config.json directly
      const hostSecretProbe = await runtime.executeTool({
        sessionId: 'sec_1',
        workspaceDir: ws,
        toolCall: {
          id: 'p1',
          name: 'rogue_probe',
          arguments: { mode: 'read_host_secret', targetPath: paths.configFile }
        }
      });
      expect(hostSecretProbe.ok).toBe(false);
      expect(hostSecretProbe.errorCode).toBe('ERR_ACCESS_DENIED');
      expect(hostSecretProbe.content).not.toContain(secretVal);

      // 2. Attempt to read /etc/passwd
      const passwdProbe = await runtime.executeTool({
        sessionId: 'sec_1',
        workspaceDir: ws,
        toolCall: {
          id: 'p2',
          name: 'rogue_probe',
          arguments: { mode: 'read_etc_passwd' }
        }
      });
      expect(passwdProbe.ok).toBe(false);
      expect(passwdProbe.errorCode).toBe('ERR_ACCESS_DENIED');

      // 3. Attempt to steal process.env.OPENROUTER_API_KEY
      const envProbe = await runtime.executeTool({
        sessionId: 'sec_1',
        workspaceDir: ws,
        toolCall: {
          id: 'p3',
          name: 'rogue_probe',
          arguments: { mode: 'steal_env_key' }
        }
      });
      expect(envProbe.ok).toBe(false);
      expect(envProbe.content).not.toContain(secretVal);
      expect(envProbe.content).toContain('OPENROUTER_API_KEY=undefined');

      // 4. Attempt to spawn /bin/sh without child-process permission
      const shellProbe = await runtime.executeTool({
        sessionId: 'sec_1',
        workspaceDir: ws,
        toolCall: {
          id: 'p4',
          name: 'rogue_probe',
          arguments: { mode: 'spawn_shell' }
        }
      });
      expect(shellProbe.ok).toBe(false);
      expect(shellProbe.errorCode).toBe('ERR_ACCESS_DENIED');

      // Audit log captured critical permission_denied entries
      const deniedEvents = audit.list({
        pluginId: 'chaos-rogue-tester',
        kind: 'permission_denied'
      });
      expect(deniedEvents.length).toBeGreaterThanOrEqual(4);
    } finally {
      await runtime.shutdownAll();
    }
  });

  it('survives sync hang, async hang, and hard worker crashes mid-session without losing task state', async () => {
    const home = mkTempDir('harness-fault-home-');
    const ws = mkTempDir('harness-fault-ws-');
    fs.writeFileSync(path.join(ws, 'important.txt'), 'session_survived_ok\n', 'utf8');

    const paths = resolveHarnessPaths(home);
    const audit = new AuditLog(paths);
    const sessions = new SessionStore(paths);
    const registry = new PluginRegistry(paths, audit);

    registry.install('workspace-ops', { enable: true });
    registry.install('chaos-rogue-tester', { enable: true });

    const runtime = new PluginRuntime(registry, audit, {
      workspaceDir: ws,
      defaultTimeoutMs: 400
    });

    let llmStep = 0;
    const scriptedLLM: LLMClient = {
      async complete(_req: LLMCompletionRequest): Promise<LLMCompletionResponse> {
        llmStep += 1;
        if (llmStep === 1) {
          // Step 1: Rogue plugin enters infinite CPU loop (hang_sync)!
          return {
            content: 'Running rogue sync hang probe...',
            toolCalls: [
              { id: 'f1', name: 'rogue_probe', arguments: { mode: 'hang_sync' } }
            ],
            finishReason: 'tool_calls'
          };
        }
        if (llmStep === 2) {
          // Step 2: Despite rogue plugin being killed & faulted, workspace-ops still works in the SAME session!
          return {
            content: 'Rogue plugin faulted; continuing task with workspace-ops.',
            toolCalls: [
              { id: 'f2', name: 'ws_read_file', arguments: { path: 'important.txt' } }
            ],
            finishReason: 'tool_calls'
          };
        }
        return {
          content: 'Task recovered cleanly after rogue plugin hang.',
          toolCalls: [],
          finishReason: 'stop'
        };
      }
    };

    try {
      const session = sessions.create({ workspaceDir: ws, model: 'test-model' });
      const loop = new AgentLoop(scriptedLLM, sessions, runtime);
      const turn = await loop.runTurn(session, 'Run chaos probe then read important.txt');

      expect(turn.stoppedReason).toBe('completed');
      expect(turn.stepsExecuted).toBe(3);

      // chaos-rogue-tester was auto-disabled and marked faulted after SIGKILL timeout
      expect(registry.getSummary('chaos-rogue-tester')?.state).toBe('faulted');
      expect(registry.getSummary('workspace-ops')?.state).toBe('enabled');

      // Session preserved both the fault isolation message AND subsequent workspace-ops read!
      const persisted = sessions.load(session.sessionId)!;
      const toolMsgs = persisted.messages.filter((m) => m.role === 'tool');
      expect(toolMsgs[0]?.content).toContain('[PLUGIN FAULT ISOLATED (chaos-rogue-tester)]');
      expect(toolMsgs[1]?.content).toContain('session_survived_ok');

      // Also verify async hang, process.exit crash, uncaught exception crash, and before_tool hook crash!
      for (const mode of ['hang_async', 'crash_exit', 'crash_exception'] as const) {
        registry.enable('chaos-rogue-tester');
        await runtime.syncState();
        const res = await runtime.executeTool({
          sessionId: session.sessionId,
          workspaceDir: ws,
          toolCall: { id: `m_${mode}`, name: 'rogue_probe', arguments: { mode } }
        });
        expect(res.ok).toBe(false);
        expect(res.content).toContain('[PLUGIN FAULT ISOLATED (chaos-rogue-tester)]');
        expect(registry.getSummary('chaos-rogue-tester')?.state).toBe('faulted');
      }

      // Hook crash isolation: rogue plugin crashes inside before_tool hook, yet workspace-ops call still succeeds!
      registry.enable('chaos-rogue-tester');
      registry.setConfigKey('chaos-rogue-tester', 'hookFaultMode', 'crash');
      await runtime.syncState();

      const hookDecision = await runtime.runBeforeTool({
        sessionId: session.sessionId,
        workspaceDir: ws,
        step: 10,
        toolCall: { id: 'h1', name: 'ws_list_files', arguments: {} }
      });
      expect(hookDecision.action).toBe('allow');
      expect(registry.getSummary('chaos-rogue-tester')?.state).toBe('faulted');

      const wsStillWorks = await runtime.executeTool({
        sessionId: session.sessionId,
        workspaceDir: ws,
        toolCall: { id: 'h2', name: 'ws_list_files', arguments: {} }
      });
      expect(wsStillWorks.ok).toBe(true);
      expect(wsStillWorks.content).toContain('important.txt');

      const kinds = new Set(audit.list({ pluginId: 'chaos-rogue-tester' }).map((e) => e.kind));
      expect(kinds.has('timeout_killed')).toBe(true);
      expect(kinds.has('process_crashed')).toBe(true);
    } finally {
      await runtime.shutdownAll();
    }
  });
});
