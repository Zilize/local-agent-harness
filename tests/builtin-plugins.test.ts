import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentLoop } from '../src/core/agent-loop.js';
import { AuditLog } from '../src/core/audit-log.js';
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('M3: Real Built-in Plugins (workspace-ops + policy-guard)', () => {
  it('executes real local workspace file, patch, search, git, and allowlisted command operations', async () => {
    const home = mkTempDir('harness-home-');
    const ws = mkTempDir('harness-ws-');
    fs.writeFileSync(path.join(ws, 'app.txt'), 'line1\nTODO: fix bug\nline3\n', 'utf8');
    execFileSync('git', ['init', '-b', 'main'], { cwd: ws });

    const paths = resolveHarnessPaths(home);
    const audit = new AuditLog(paths);
    const registry = new PluginRegistry(paths, audit);
    registry.install('workspace-ops', { enable: true });

    const runtime = new PluginRuntime(registry, audit, {
      workspaceDir: ws,
      defaultTimeoutMs: 3000
    });

    try {
      await runtime.syncState();

      const listRes = await runtime.executeTool({
        sessionId: 's1',
        workspaceDir: ws,
        toolCall: { id: 't1', name: 'ws_list_files', arguments: {} }
      });
      expect(listRes.ok).toBe(true);
      expect(listRes.content).toContain('app.txt');

      const searchRes = await runtime.executeTool({
        sessionId: 's1',
        workspaceDir: ws,
        toolCall: { id: 't2', name: 'ws_search_text', arguments: { query: 'TODO' } }
      });
      expect(searchRes.ok).toBe(true);
      expect(searchRes.content).toContain('app.txt:2:');

      const patchRes = await runtime.executeTool({
        sessionId: 's1',
        workspaceDir: ws,
        toolCall: {
          id: 't3',
          name: 'ws_patch_file',
          arguments: { path: 'app.txt', oldText: 'TODO: fix bug', newText: 'DONE: fixed' }
        }
      });
      expect(patchRes.ok).toBe(true);
      expect(fs.readFileSync(path.join(ws, 'app.txt'), 'utf8')).toContain('DONE: fixed');

      const gitRes = await runtime.executeTool({
        sessionId: 's1',
        workspaceDir: ws,
        toolCall: { id: 't4', name: 'ws_git_status', arguments: {} }
      });
      expect(gitRes.ok).toBe(true);
      expect(gitRes.content).toContain('app.txt');

      const cmdOk = await runtime.executeTool({
        sessionId: 's1',
        workspaceDir: ws,
        toolCall: {
          id: 't5',
          name: 'ws_run_command',
          arguments: { command: 'node', args: ['-e', 'console.log("ok_from_cmd")'] }
        }
      });
      expect(cmdOk.ok).toBe(true);
      expect(cmdOk.content).toContain('ok_from_cmd');

      const cmdDenied = await runtime.executeTool({
        sessionId: 's1',
        workspaceDir: ws,
        toolCall: {
          id: 't6',
          name: 'ws_run_command',
          arguments: { command: 'sh', args: ['-c', 'echo nope'] }
        }
      });
      expect(cmdDenied.ok).toBe(false);
      expect(cmdDenied.errorCode).toBe('COMMAND_NOT_ALLOWED');

      // Hot switch workspace-ops into readOnly mode
      registry.setConfigKey('workspace-ops', 'readOnly', 'true');
      await runtime.syncState();
      const writeBlocked = await runtime.executeTool({
        sessionId: 's1',
        workspaceDir: ws,
        toolCall: {
          id: 't7',
          name: 'ws_write_file',
          arguments: { path: 'new.txt', content: 'should fail' }
        }
      });
      expect(writeBlocked.ok).toBe(false);
      expect(writeBlocked.errorCode).toBe('READ_ONLY_MODE');
      expect(fs.existsSync(path.join(ws, 'new.txt'))).toBe(false);
    } finally {
      await runtime.shutdownAll();
    }
  });

  it('enforces policy-guard path blocking, interactive approval with feedback, and secret redaction', async () => {
    const home = mkTempDir('harness-home-');
    const ws = mkTempDir('harness-ws-');
    fs.writeFileSync(
      path.join(ws, 'sample.log'),
      'Connected with key sk-or-v1-leakedSecretToken9999 and ghp_abc1234567890xyz\n',
      'utf8'
    );
    fs.writeFileSync(path.join(ws, '.env'), 'SECRET=12345\n', 'utf8');

    const paths = resolveHarnessPaths(home);
    const audit = new AuditLog(paths);
    const sessions = new SessionStore(paths);
    const registry = new PluginRegistry(paths, audit);
    registry.install('workspace-ops', { enable: true });
    registry.install('policy-guard', { enable: true });

    const runtime = new PluginRuntime(registry, audit, {
      workspaceDir: ws,
      defaultTimeoutMs: 3000
    });

    const seenToolResults: string[] = [];
    let step = 0;

    const scriptedLLM: LLMClient = {
      async complete(req: LLMCompletionRequest): Promise<LLMCompletionResponse> {
        step += 1;
        for (const msg of req.messages) {
          if (msg.role === 'tool') {
            seenToolResults.push(msg.content);
          }
        }

        if (step === 1) {
          // 1) Try reading protected .env (should be blocked by policy-guard)
          // 2) Read sample.log containing leaked keys (should be redacted by after_tool)
          return {
            content: 'Inspecting workspace files.',
            toolCalls: [
              { id: 'c1', name: 'ws_read_file', arguments: { path: '.env' } },
              { id: 'c2', name: 'ws_read_file', arguments: { path: 'sample.log' } }
            ],
            finishReason: 'tool_calls'
          };
        }

        if (step === 2) {
          // 3) Try writing output.txt (triggers interactive approval -> denied first)
          return {
            content: 'Writing output.txt.',
            toolCalls: [
              {
                id: 'c3',
                name: 'ws_write_file',
                arguments: { path: 'output.txt', content: 'draft v1' }
              }
            ],
            finishReason: 'tool_calls'
          };
        }

        if (step === 3) {
          // 4) Retry writing safe-report.txt per user feedback (approved!)
          return {
            content: 'Writing safe-report.txt instead.',
            toolCalls: [
              {
                id: 'c4',
                name: 'ws_write_file',
                arguments: { path: 'safe-report.txt', content: 'final report' }
              }
            ],
            finishReason: 'tool_calls'
          };
        }

        return {
          content: 'Completed safely under policy-guard.',
          toolCalls: [],
          finishReason: 'stop'
        };
      }
    };

    try {
      const session = sessions.create({ workspaceDir: ws, model: 'test-model' });
      const loop = new AgentLoop(scriptedLLM, sessions, runtime);
      let approvalCount = 0;

      const result = await loop.runTurn(session, 'Audit files and create report', {
        observer: {
          requestApproval: async () => {
            approvalCount += 1;
            if (approvalCount === 1) {
              return { approved: false, feedback: 'Please write to safe-report.txt instead' };
            }
            return { approved: true };
          }
        }
      });

      expect(result.stoppedReason).toBe('completed');
      expect(approvalCount).toBe(2);

      // Verify .env was blocked
      const persisted = sessions.load(session.sessionId)!;
      const toolMsgs = persisted.messages.filter((m) => m.role === 'tool');
      expect(toolMsgs[0]?.content).toContain('[BLOCKED BY POLICY (policy-guard)]');
      // Verify secrets in sample.log were redacted before reaching LLM!
      expect(toolMsgs[1]?.content).toContain('[REDACTED_SECRET]');
      expect(toolMsgs[1]?.content).not.toContain('sk-or-v1-leakedSecretToken9999');
      expect(toolMsgs[1]?.content).not.toContain('ghp_abc1234567890xyz');
      // Verify denied write did not touch disk, while approved write succeeded
      expect(fs.existsSync(path.join(ws, 'output.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(ws, 'safe-report.txt'), 'utf8')).toBe('final report');
      // Verify audit log captured policy_blocked, output_redacted, approval_requested
      const auditKinds = new Set(audit.list().map((e) => e.kind));
      expect(auditKinds.has('policy_blocked')).toBe(true);
      expect(auditKinds.has('output_redacted')).toBe(true);
      expect(auditKinds.has('approval_requested')).toBe(true);
      expect(seenToolResults.length).toBeGreaterThan(0);
    } finally {
      await runtime.shutdownAll();
    }
  });
});
