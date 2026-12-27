import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { AgentLoop, AgentLoopObserver } from '../core/agent-loop.js';
import { AuditLog } from '../core/audit-log.js';
import { SessionStore } from '../core/session-store.js';
import { PluginRuntime } from '../plugins/runtime.js';
import {
  ApprovalDecision,
  ApprovalRequest,
  SessionCheckpoint
} from '../shared/types.js';

export interface SlashCommandContext {
  session: SessionCheckpoint;
  sessionStore: SessionStore;
  runtime: PluginRuntime;
  auditLog: AuditLog;
  stepPause: boolean;
  setStepPause: (enabled: boolean) => void;
  writeLine: (line: string) => void;
}

export interface SlashCommandOutcome {
  handled: boolean;
  action?: 'none' | 'continue' | 'stop' | 'exit';
}

export function tokenizeCommand(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

export async function handleSlashCommand(
  rawLine: string,
  ctx: SlashCommandContext
): Promise<SlashCommandOutcome> {
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith('/')) {
    return { handled: false };
  }

  const tokens = tokenizeCommand(trimmed);
  const cmd = tokens[0]?.toLowerCase();
  const registry = ctx.runtime.getRegistry();

  try {
    if (cmd === '/help') {
      ctx.writeLine(
        [
          'Available interactive commands (work between turns AND mid-task during step-pause):',
          '  /plugin list                              List all built-in plugins & live states',
          '  /plugin install <id> [--disabled]         Install a built-in plugin',
          '  /plugin uninstall <id>                    Uninstall a plugin cleanly',
          '  /plugin enable <id>                       Enable an installed plugin',
          '  /plugin disable <id>                      Disable an installed plugin',
          '  /plugin info <id>                         Inspect manifest, permissions, tools & hooks',
          '  /plugin config get <id>                   Show active plugin config',
          '  /plugin config set <id> <key> <value>     Hot-update plugin config immediately',
          '  /step-pause on|off                        Toggle pause between agent loop steps',
          '  /model <openrouter-model-id>              Switch OpenRouter model without losing session',
          '  /status                                   Show session progress and active tools',
          '  /audit [limit]                            Show recent security & policy audit events',
          '  /history                                  Show compact session message history',
          '  /continue                                 Resume paused multi-step task',
          '  /stop                                     Stop remaining steps of current turn',
          '  /exit                                     Save session, shut down plugin workers, and quit'
        ].join('\n')
      );
      return { handled: true, action: 'none' };
    }

    if (cmd === '/continue' || cmd === '/c') {
      return { handled: true, action: 'continue' };
    }

    if (cmd === '/stop') {
      return { handled: true, action: 'stop' };
    }

    if (cmd === '/exit' || cmd === '/quit') {
      return { handled: true, action: 'exit' };
    }

    if (cmd === '/step-pause') {
      const arg = tokens[1]?.toLowerCase();
      if (arg === 'on' || arg === 'true') {
        ctx.setStepPause(true);
        ctx.writeLine('Step-pause ENABLED: Agent Loop will pause between steps for mid-task /plugin changes.');
      } else if (arg === 'off' || arg === 'false') {
        ctx.setStepPause(false);
        ctx.writeLine('Step-pause DISABLED.');
      } else {
        ctx.writeLine(`Step-pause is currently ${ctx.stepPause ? 'ON' : 'OFF'}. Use /step-pause on|off.`);
      }
      return { handled: true, action: 'none' };
    }

    if (cmd === '/model') {
      const nextModel = tokens[1];
      if (!nextModel) {
        ctx.writeLine(`Current model: ${ctx.session.model}`);
      } else {
        ctx.session.model = nextModel;
        ctx.sessionStore.save(ctx.session);
        ctx.writeLine(`Switched session model to: ${nextModel} (session history preserved).`);
      }
      return { handled: true, action: 'none' };
    }

    if (cmd === '/status') {
      await ctx.runtime.syncState();
      const tools = ctx.runtime.getActiveTools();
      const summaries = registry.listSummaries();
      ctx.writeLine(`Session:    ${ctx.session.sessionId}`);
      ctx.writeLine(`Workspace:  ${ctx.session.workspaceDir}`);
      ctx.writeLine(`Model:      ${ctx.session.model}`);
      ctx.writeLine(`Steps:      ${ctx.session.stepCount} | Messages: ${ctx.session.messages.length}`);
      ctx.writeLine(`Step-Pause: ${ctx.stepPause ? 'ON' : 'OFF'}`);
      ctx.writeLine(
        `Plugins:    ${summaries.map((s) => `${s.id}(${s.state})`).join(', ') || '(none)'}`
      );
      ctx.writeLine(
        `Tools:      ${tools.map((t) => t.name).join(', ') || '(none)'}`
      );
      return { handled: true, action: 'none' };
    }

    if (cmd === '/history') {
      for (const [i, m] of ctx.session.messages.entries()) {
        const preview = m.content.replace(/\s+/g, ' ').slice(0, 100);
        const toolTag = m.toolName ? `(${m.toolName})` : '';
        ctx.writeLine(`  [${i}] ${m.role}${toolTag}: ${preview || '(tool calls)'}`);
      }
      return { handled: true, action: 'none' };
    }

    if (cmd === '/audit') {
      const limit = Number(tokens[1] ?? 15);
      const events = ctx.auditLog.list({ limit: Number.isFinite(limit) ? limit : 15 });
      if (events.length === 0) {
        ctx.writeLine('No audit events recorded yet.');
      } else {
        for (const ev of events) {
          ctx.writeLine(
            `[${ev.timestamp}] [${ev.severity.toUpperCase()}] [${ev.pluginId}] (${ev.kind}) ${ev.message}`
          );
        }
      }
      return { handled: true, action: 'none' };
    }

    if (cmd === '/plugin') {
      const sub = tokens[1]?.toLowerCase();
      if (!sub || sub === 'list') {
        const summaries = registry.listSummaries();
        for (const s of summaries) {
          const errNote = s.lastError ? ` | lastError=${s.lastError.slice(0, 80)}` : '';
          ctx.writeLine(
            `  - ${s.id} [${s.state}] (${s.category}) tools=[${s.tools.join(',')}] hooks=[${s.hooks.join(',')}]${errNote}`
          );
        }
        return { handled: true, action: 'none' };
      }

      if (sub === 'install') {
        const id = tokens[2];
        if (!id) throw new Error('Usage: /plugin install <id> [--disabled]');
        const disabled = tokens.includes('--disabled');
        const rec = registry.install(id, { enable: !disabled });
        await ctx.runtime.syncState();
        ctx.writeLine(`Installed plugin "${rec.id}" (enabled=${rec.enabled}). Active immediately on next step.`);
        return { handled: true, action: 'none' };
      }

      if (sub === 'uninstall') {
        const id = tokens[2];
        if (!id) throw new Error('Usage: /plugin uninstall <id>');
        registry.uninstall(id);
        await ctx.runtime.syncState();
        ctx.writeLine(`Uninstalled plugin "${id}". Worker stopped; current session state preserved.`);
        return { handled: true, action: 'none' };
      }

      if (sub === 'enable') {
        const id = tokens[2];
        if (!id) throw new Error('Usage: /plugin enable <id>');
        registry.enable(id);
        await ctx.runtime.syncState();
        ctx.writeLine(`Enabled plugin "${id}". Active immediately on next step.`);
        return { handled: true, action: 'none' };
      }

      if (sub === 'disable') {
        const id = tokens[2];
        if (!id) throw new Error('Usage: /plugin disable <id>');
        registry.disable(id);
        await ctx.runtime.syncState();
        ctx.writeLine(`Disabled plugin "${id}". Worker stopped; current session state preserved.`);
        return { handled: true, action: 'none' };
      }

      if (sub === 'info') {
        const id = tokens[2];
        if (!id) throw new Error('Usage: /plugin info <id>');
        const summary = registry.getSummary(id);
        if (!summary) throw new Error(`Plugin "${id}" not found.`);
        ctx.writeLine(JSON.stringify(summary, null, 2));
        return { handled: true, action: 'none' };
      }

      if (sub === 'config') {
        const action = tokens[2]?.toLowerCase();
        const id = tokens[3];
        if (action === 'get' && id) {
          const summary = registry.getSummary(id);
          if (!summary) throw new Error(`Plugin "${id}" not found.`);
          ctx.writeLine(JSON.stringify(summary.config, null, 2));
          return { handled: true, action: 'none' };
        }
        if (action === 'set' && id && tokens[4] && tokens[5] !== undefined) {
          const key = tokens[4];
          const val = tokens.slice(5).join(' ');
          const updated = registry.setConfigKey(id, key, val);
          await ctx.runtime.syncState();
          ctx.writeLine(
            `Hot-updated "${id}" config: ${key}=${JSON.stringify(updated.config[key])}. Takes effect on next step.`
          );
          return { handled: true, action: 'none' };
        }
        throw new Error('Usage: /plugin config get <id> | /plugin config set <id> <key> <value>');
      }

      throw new Error(`Unknown /plugin subcommand "${sub}". Type /help for usage.`);
    }

    ctx.writeLine(`Unknown command "${cmd}". Type /help for available commands.`);
    return { handled: true, action: 'none' };
  } catch (err) {
    ctx.writeLine(`Command error: ${err instanceof Error ? err.message : String(err)}`);
    return { handled: true, action: 'none' };
  }
}

export async function startInteractiveRepl(options: {
  agentLoop: AgentLoop;
  session: SessionCheckpoint;
  sessionStore: SessionStore;
  runtime: PluginRuntime;
  auditLog: AuditLog;
  initialStepPause?: boolean;
  maxStepsPerTurn?: number;
}): Promise<void> {
  const rl = readline.createInterface({ input, output });
  let stepPause = Boolean(options.initialStepPause);

  const writeLine = (line: string) => {
    output.write(`${line}\n`);
  };

  await options.runtime.syncState();
  writeLine('=== Local Agent Harness Interactive CLI ===');
  writeLine(`Session:   ${options.session.sessionId}`);
  writeLine(`Workspace: ${options.session.workspaceDir}`);
  writeLine(`Model:     ${options.session.model}`);
  writeLine(`StepPause: ${stepPause ? 'ON' : 'OFF'} (toggle with /step-pause on|off)`);
  writeLine('Type a task prompt, or /help for plugin & session commands.\n');

  const cmdCtx: SlashCommandContext = {
    session: options.session,
    sessionStore: options.sessionStore,
    runtime: options.runtime,
    auditLog: options.auditLog,
    get stepPause() {
      return stepPause;
    },
    setStepPause(enabled: boolean) {
      stepPause = enabled;
    },
    writeLine
  };

  const requestApproval = async (req: ApprovalRequest): Promise<ApprovalDecision> => {
    writeLine('\n--- APPROVAL REQUIRED ---');
    writeLine(`Plugin:   ${req.pluginId} | Risk: ${req.riskLevel.toUpperCase()}`);
    writeLine(`Tool:     ${req.toolName}`);
    writeLine(`Args:     ${JSON.stringify(req.arguments)}`);
    writeLine(`Reason:   ${req.reason}`);
    writeLine('Tip: You can also run /plugin commands here before approving!');

    while (true) {
      const answer = (await rl.question('Approve? [y / n / n <feedback> / /plugin ...]: ')).trim();
      if (answer.startsWith('/')) {
        await handleSlashCommand(answer, cmdCtx);
        continue;
      }
      const lower = answer.toLowerCase();
      if (lower === 'y' || lower === 'yes') {
        options.auditLog.record({
          pluginId: req.pluginId,
          sessionId: options.session.sessionId,
          severity: 'info',
          kind: 'approval_resolved',
          message: `User APPROVED tool "${req.toolName}"`
        });
        return { approved: true };
      }
      const feedback =
        lower.startsWith('n ') ? answer.slice(2).trim() : lower === 'n' || lower === 'no' ? '' : answer;
      options.auditLog.record({
        pluginId: req.pluginId,
        sessionId: options.session.sessionId,
        severity: 'warn',
        kind: 'approval_resolved',
        message: `User DENIED tool "${req.toolName}"${feedback ? ` (${feedback})` : ''}`
      });
      return { approved: false, feedback: feedback || undefined };
    }
  };

  const observer: AgentLoopObserver = {
    onStepStart({ step, activeTools }) {
      writeLine(
        `\n[Step ${step}] Active tools (${activeTools.length}): ${activeTools.map((t) => t.name).join(', ') || '(none)'}`
      );
    },
    onLLMDelta(delta) {
      if (delta.contentDelta) {
        output.write(delta.contentDelta);
      }
    },
    onAssistantMessage(msg) {
      if (msg.content) {
        output.write('\n');
      }
    },
    onHookNotice(stage, message) {
      writeLine(`  [hook:${stage}] ${message}`);
    },
    onToolCallStart(tc) {
      writeLine(`  -> Calling tool: ${tc.name} ${JSON.stringify(tc.arguments)}`);
    },
    onToolBlocked(tc, reason, pluginId) {
      writeLine(`  [BLOCKED] ${tc.name} (${pluginId ?? 'policy'}): ${reason}`);
    },
    onToolResult(tc, res) {
      const preview = res.content.replace(/\s+/g, ' ').slice(0, 180);
      writeLine(`  <- Result (${tc.name}, ok=${res.ok}): ${preview}`);
    },
    requestApproval,
    async onBetweenSteps(_session, nextStep) {
      if (!stepPause) {
        return 'continue';
      }
      writeLine(
        `\n[Paused before Step ${nextStep}] Run /plugin commands to hot-switch or reconfigure, press Enter or /continue to resume, or /stop to pause turn.`
      );
      while (true) {
        const line = (await rl.question('paused> ')).trim();
        if (line === '' || line === '/continue' || line === '/c') {
          return 'continue';
        }
        if (line === '/stop') {
          return 'stop';
        }
        if (line.startsWith('/')) {
          const outcome = await handleSlashCommand(line, cmdCtx);
          if (outcome.action === 'continue') return 'continue';
          if (outcome.action === 'stop' || outcome.action === 'exit') return 'stop';
        } else {
          writeLine('Use /plugin ..., /status, /audit, /continue (or Enter), or /stop.');
        }
      }
    }
  };

  try {
    while (true) {
      let line: string;
      try {
        line = await rl.question('\nharness> ');
      } catch {
        break;
      }

      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      if (trimmed.startsWith('/')) {
        const outcome = await handleSlashCommand(trimmed, cmdCtx);
        if (outcome.action === 'exit') {
          break;
        }
        continue;
      }

      try {
        const result = await options.agentLoop.runTurn(options.session, trimmed, {
          maxSteps: options.maxStepsPerTurn ?? 12,
          observer
        });
        writeLine(
          `\n[Turn finished: ${result.stoppedReason}, steps=${result.stepsExecuted}, totalSessionSteps=${result.session.stepCount}]`
        );
      } catch (err) {
        writeLine(`\n[Turn Error] ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    rl.close();
    await options.runtime.shutdownAll();
    options.sessionStore.save(options.session);
    writeLine(`Session ${options.session.sessionId} saved. Goodbye.`);
  }
}
