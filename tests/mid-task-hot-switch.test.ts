import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { handleSlashCommand } from '../src/cli/repl.js';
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

describe('M2/M3: Mid-Task Dynamic Plugin Reconfiguration & Hot Toggle Without Losing Session State', () => {
  it('applies plugin config changes and enable/disable toggles mid-turn across 4 steps while preserving full history', async () => {
    const home = mkTempDir('harness-home-');
    const ws = mkTempDir('harness-ws-');
    fs.writeFileSync(path.join(ws, 'doc.txt'), 'line1\nline2\nline3\nline4\nline5\n', 'utf8');

    const paths = resolveHarnessPaths(home);
    const audit = new AuditLog(paths);
    const sessions = new SessionStore(paths);
    const registry = new PluginRegistry(paths, audit);

    // Start with workspace-ops + policy-guard (requireApprovalForWrite=true)
    registry.install('workspace-ops', { enable: true });
    registry.install('policy-guard', { enable: true });

    const runtime = new PluginRuntime(registry, audit, {
      workspaceDir: ws,
      defaultTimeoutMs: 3000
    });

    const capturedSteps: Array<{
      step: number;
      toolNames: string[];
      systemText: string;
      messageCount: number;
    }> = [];

    let callIndex = 0;
    const scriptedLLM: LLMClient = {
      async complete(req: LLMCompletionRequest): Promise<LLMCompletionResponse> {
        callIndex += 1;
        const systemText = req.messages
          .filter((m) => m.role === 'system')
          .map((m) => m.content)
          .join('\n');

        capturedSteps.push({
          step: callIndex,
          toolNames: req.tools.map((t) => t.name),
          systemText,
          messageCount: req.messages.length
        });

        if (callIndex === 1) {
          return {
            content: 'Step 1: reading doc.txt',
            toolCalls: [{ id: 'tc_1', name: 'ws_read_file', arguments: { path: 'doc.txt' } }],
            finishReason: 'tool_calls'
          };
        }

        if (callIndex === 2) {
          return {
            content: 'Step 2: writing summary.md (will hit approval)',
            toolCalls: [
              {
                id: 'tc_2',
                name: 'ws_write_file',
                arguments: { path: 'summary.md', content: 'v1' }
              }
            ],
            finishReason: 'tool_calls'
          };
        }

        if (callIndex === 3) {
          // After mid-task hot reconfig: requireApprovalForWrite=false & maxReadLines=2
          return {
            content: 'Step 3: retrying write (no approval needed now) and re-reading doc.txt',
            toolCalls: [
              {
                id: 'tc_3',
                name: 'ws_write_file',
                arguments: { path: 'summary.md', content: 'v2-auto' }
              },
              {
                id: 'tc_4',
                name: 'ws_read_file',
                arguments: { path: 'doc.txt' }
              }
            ],
            finishReason: 'tool_calls'
          };
        }

        // Step 4: workspace-ops was disabled mid-task!
        return {
          content: 'Step 4: completed with full prior context preserved.',
          toolCalls: [],
          finishReason: 'stop'
        };
      }
    };

    try {
      const session = sessions.create({ workspaceDir: ws, model: 'test-model' });
      const loop = new AgentLoop(scriptedLLM, sessions, runtime);

      let approvalsPrompted = 0;
      const slashLogs: string[] = [];
      let stepPause = true;

      const result = await loop.runTurn(session, 'Read doc.txt and summarize into summary.md', {
        observer: {
          requestApproval: async () => {
            approvalsPrompted += 1;
            return { approved: false, feedback: 'Wait, turning off write approval mid-task.' };
          },
          onBetweenSteps: async (activeSession, nextStep) => {
            const ctx = {
              session: activeSession,
              sessionStore: sessions,
              runtime,
              auditLog: audit,
              stepPause,
              setStepPause: (v: boolean) => {
                stepPause = v;
              },
              writeLine: (line: string) => slashLogs.push(line)
            };

            if (nextStep === 3) {
              // Mid-task hot reconfiguration via real CLI slash commands!
              await handleSlashCommand(
                '/plugin config set policy-guard requireApprovalForWrite false',
                ctx
              );
              await handleSlashCommand(
                '/plugin config set policy-guard customReminder "HOT_RULE_STEP_3"',
                ctx
              );
              await handleSlashCommand(
                '/plugin config set workspace-ops maxReadLines 2',
                ctx
              );
            } else if (nextStep === 4) {
              // Mid-task hot disable of workspace-ops!
              await handleSlashCommand('/plugin disable workspace-ops', ctx);
            }
            return 'continue';
          }
        }
      });

      expect(result.stoppedReason).toBe('completed');
      expect(result.stepsExecuted).toBe(4);
      expect(result.session.stepCount).toBe(4);

      // Step 2 triggered approval once; Step 3 did NOT trigger approval after hot-reconfig!
      expect(approvalsPrompted).toBe(1);
      expect(fs.readFileSync(path.join(ws, 'summary.md'), 'utf8')).toBe('v2-auto');

      // Step 3 system prompt dynamically reflected hot customReminder
      expect(capturedSteps[2]?.systemText).toContain('HOT_RULE_STEP_3');

      // Step 4 had zero tools immediately after mid-task /plugin disable workspace-ops
      expect(capturedSteps[0]?.toolNames).toContain('ws_write_file');
      expect(capturedSteps[3]?.toolNames).toEqual([]);

      // Session state & full conversation history were NEVER lost across hot switches!
      const persisted = sessions.load(session.sessionId)!;
      expect(persisted.stepCount).toBe(4);
      const toolMsgs = persisted.messages.filter((m) => m.role === 'tool');
      expect(toolMsgs).toHaveLength(4);
      // Step 1 read all 5 lines; Step 3 read was truncated to 2 lines by hot maxReadLines=2!
      expect(toolMsgs[0]?.content).toContain('5: line5');
      expect(toolMsgs[3]?.content).toContain('truncated at line 2 of 5');
      expect(slashLogs.some((l) => l.includes('Hot-updated "policy-guard"'))).toBe(true);
    } finally {
      await runtime.shutdownAll();
    }
  });
});
