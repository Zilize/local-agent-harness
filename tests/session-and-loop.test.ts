import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentLoop, NoopPluginDispatcher, PluginDispatcher } from '../src/core/agent-loop.js';
import { AuditLog } from '../src/core/audit-log.js';
import { ConfigStore, maskSecret } from '../src/core/config-store.js';
import { OpenRouterClient } from '../src/core/openrouter-client.js';
import { resolveHarnessPaths } from '../src/core/paths.js';
import { SessionStore } from '../src/core/session-store.js';
import { LLMClient, LLMCompletionRequest, LLMCompletionResponse } from '../src/shared/types.js';

const tempDirs: string[] = [];
function mkTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-m1-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('M1: Core SessionStore, ConfigStore, OpenRouterClient & AgentLoop', () => {
  it('persists config with 0600 permissions and masks secrets', () => {
    const home = mkTempHome();
    const paths = resolveHarnessPaths(home);
    const store = new ConfigStore(paths);

    store.update({
      openRouterApiKey: 'sk-or-v1-secret-token-9999',
      defaultModel: 'deepseek/deepseek-chat-v3-0324'
    });

    const stat = fs.statSync(paths.configFile);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(maskSecret('sk-or-v1-secret-token-9999')).toBe('sk-or-...9999');

    const loaded = store.loadStored();
    expect(loaded.openRouterApiKey).toBe('sk-or-v1-secret-token-9999');
  });

  it('persists sessions and audit logs independently of plugins', () => {
    const home = mkTempHome();
    const paths = resolveHarnessPaths(home);
    const sessions = new SessionStore(paths);
    const audit = new AuditLog(paths);

    const created = sessions.create({
      workspaceDir: home,
      model: 'deepseek/deepseek-chat-v3-0324',
      title: 'Test session'
    });

    const reloaded = sessions.load(created.sessionId);
    expect(reloaded).not.toBeNull();
    expect(reloaded?.sessionId).toBe(created.sessionId);
    expect(sessions.list().length).toBe(1);

    audit.record({
      pluginId: 'test-plugin',
      sessionId: created.sessionId,
      severity: 'warn',
      kind: 'policy_blocked',
      message: 'Blocked write to .env'
    });
    expect(audit.list({ pluginId: 'test-plugin' })).toHaveLength(1);
  });

  it('parses OpenRouter SSE streaming deltas including incremental tool calls', async () => {
    const sseChunks = [
      'data: {"choices":[{"delta":{"reasoning":"Thinking..."},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Let me inspect "},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"content":"the file.","tool_calls":[{"index":0,"id":"call_abc","function":{"name":"ws_read","arguments":"{\\"path\\":"}}]},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"README.md\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n'
    ];

    const fakeFetch: typeof fetch = async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of sseChunks) {
            controller.enqueue(encoder.encode(chunk));
          }
          controller.close();
        }
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
      });
    };

    const client = new OpenRouterClient({
      apiKey: 'sk-or-v1-test-key',
      fetchImpl: fakeFetch
    });

    const deltas: string[] = [];
    const res = await client.complete(
      {
        model: 'deepseek/deepseek-chat-v3-0324',
        messages: [
          {
            id: 'm1',
            role: 'user',
            content: 'Read README.md',
            timestamp: new Date().toISOString()
          }
        ],
        tools: []
      },
      (d) => {
        if (d.contentDelta) deltas.push(d.contentDelta);
      }
    );

    expect(res.reasoning).toBe('Thinking...');
    expect(res.content).toBe('Let me inspect the file.');
    expect(deltas.join('')).toBe('Let me inspect the file.');
    expect(res.toolCalls).toEqual([
      { id: 'call_abc', name: 'ws_read', arguments: { path: 'README.md' } }
    ]);
  });

  it('executes multi-step AgentLoop with before_tool approval and after_tool redaction', async () => {
    const home = mkTempHome();
    const paths = resolveHarnessPaths(home);
    const sessions = new SessionStore(paths);
    const session = sessions.create({
      workspaceDir: home,
      model: 'test-model'
    });

    let llmCalls = 0;
    const scriptedLLM: LLMClient = {
      async complete(_req: LLMCompletionRequest): Promise<LLMCompletionResponse> {
        llmCalls += 1;
        if (llmCalls === 1) {
          return {
            content: 'Calling tool...',
            toolCalls: [{ id: 'tc1', name: 'demo_tool', arguments: { target: 'a.txt' } }],
            finishReason: 'tool_calls'
          };
        }
        return {
          content: 'Done with redacted result.',
          toolCalls: [],
          finishReason: 'stop'
        };
      }
    };

    const dispatcher: PluginDispatcher = {
      ...new NoopPluginDispatcher(),
      async syncState() {},
      getActiveTools() {
        return [
          {
            name: 'demo_tool',
            description: 'Demo',
            inputSchema: { type: 'object' },
            pluginId: 'demo'
          }
        ];
      },
      async runBeforeTurn(ctx) {
        return { userInput: ctx.userInput };
      },
      async runBeforeLLM() {
        return {};
      },
      async runAfterLLM(ctx) {
        return { content: ctx.content };
      },
      async runBeforeTool() {
        return {
          action: 'require_approval',
          reason: 'Demo approval required',
          riskLevel: 'high',
          pluginId: 'policy-guard'
        };
      },
      async executeTool() {
        return { ok: true, content: 'token=sk-or-v1-leaked', pluginId: 'demo' };
      },
      async runAfterTool(ctx) {
        return {
          content: ctx.result.content.replace(/sk-or-v1-\S+/g, '[REDACTED]'),
          redacted: true
        };
      }
    };

    const loop = new AgentLoop(scriptedLLM, sessions, dispatcher);
    const result = await loop.runTurn(session, 'Run demo', {
      observer: {
        requestApproval: async () => ({ approved: true })
      }
    });

    expect(result.stoppedReason).toBe('completed');
    expect(result.stepsExecuted).toBe(2);
    expect(result.finalContent).toBe('Done with redacted result.');

    const persisted = sessions.load(session.sessionId);
    const toolMsg = persisted?.messages.find((m) => m.role === 'tool');
    expect(toolMsg?.content).toBe('token=[REDACTED]');
  });
});
