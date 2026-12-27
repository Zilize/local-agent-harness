import { AuditLog } from '../core/audit-log.js';
import { PluginDispatcher } from '../core/agent-loop.js';
import {
  AfterLLMHookResult,
  AfterToolHookResult,
  BeforeLLMHookResult,
  BeforeToolHookResult,
  BeforeTurnHookResult,
  ChatMessage,
  HookStage,
  PluginManifest,
  ToolCall,
  ToolDefinition,
  ToolExecutionResult
} from '../shared/types.js';
import { PluginRegistry } from './registry.js';
import { IsolatedPluginWorker, PluginWorkerError } from './worker-host.js';

interface ManagedWorker {
  pluginId: string;
  manifest: PluginManifest;
  worker: IsolatedPluginWorker;
  configHash: string;
  installPath: string;
}

export interface PluginRuntimeOptions {
  workspaceDir: string;
  defaultTimeoutMs?: number;
  onSecurityNotice?: (message: string) => void;
}

export class PluginRuntime implements PluginDispatcher {
  private readonly workers = new Map<string, ManagedWorker>();
  private readonly workspaceDir: string;
  private readonly defaultTimeoutMs: number;
  private readonly onSecurityNotice?: (message: string) => void;

  constructor(
    private readonly registry: PluginRegistry,
    private readonly auditLog: AuditLog,
    options: PluginRuntimeOptions
  ) {
    this.workspaceDir = options.workspaceDir;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 5000;
    this.onSecurityNotice = options.onSecurityNotice;
  }

  getRegistry(): PluginRegistry {
    return this.registry;
  }

  async syncState(): Promise<void> {
    this.registry.reloadFromDisk();
    const installed = this.registry.listInstalledRecords();
    const desiredEnabled = new Map(
      installed
        .filter((rec) => rec.enabled && !rec.faulted)
        .map((rec) => [rec.id, rec])
    );

    // 1. Shut down workers for disabled, uninstalled, or faulted plugins
    for (const [pluginId, managed] of this.workers.entries()) {
      if (!desiredEnabled.has(pluginId) || !managed.worker.isAlive()) {
        await managed.worker.shutdown();
        this.workers.delete(pluginId);
      }
    }

    // 2. Start missing workers or hot-reconfigure running ones
    for (const [pluginId, rec] of desiredEnabled.entries()) {
      const manifest = this.registry.getInstalledManifest(pluginId);
      const configHash = JSON.stringify(rec.config);
      const existing = this.workers.get(pluginId);

      if (existing && existing.worker.isAlive() && existing.installPath === rec.installPath) {
        if (existing.configHash !== configHash) {
          try {
            await existing.worker.call(
              'configure',
              { config: rec.config },
              this.defaultTimeoutMs
            );
            existing.configHash = configHash;
          } catch (err) {
            await this.handleWorkerFailure(pluginId, err, 'configure');
          }
        }
        continue;
      }

      if (existing) {
        await existing.worker.shutdown();
        this.workers.delete(pluginId);
      }

      const worker = new IsolatedPluginWorker({
        manifest,
        installPath: rec.installPath,
        workspaceDir: this.workspaceDir,
        defaultTimeoutMs: this.defaultTimeoutMs
      });

      worker.start();
      try {
        await worker.call(
          'initialize',
          {
            pluginId,
            workspaceDir:
              manifest.permissions.workspaceRead || manifest.permissions.workspaceWrite
                ? this.workspaceDir
                : undefined,
            config: rec.config,
            permissions: manifest.permissions
          },
          this.defaultTimeoutMs
        );
        this.workers.set(pluginId, {
          pluginId,
          manifest,
          worker,
          configHash,
          installPath: rec.installPath
        });
      } catch (err) {
        await worker.shutdown();
        await this.handleWorkerFailure(pluginId, err, 'initialize');
      }
    }
  }

  getActiveTools(): ToolDefinition[] {
    const tools: ToolDefinition[] = [];
    for (const managed of this.workers.values()) {
      if (!managed.worker.isAlive()) {
        continue;
      }
      for (const spec of managed.manifest.tools) {
        tools.push({
          name: spec.name,
          description: spec.description,
          inputSchema: spec.inputSchema,
          pluginId: managed.pluginId
        });
      }
    }
    return tools;
  }

  private getHookWorkers(stage: HookStage): ManagedWorker[] {
    return Array.from(this.workers.values())
      .filter((m) => m.worker.isAlive() && m.manifest.hooks.includes(stage))
      .sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  }

  async runBeforeTurn(ctx: {
    sessionId: string;
    workspaceDir: string;
    userInput: string;
  }): Promise<BeforeTurnHookResult> {
    let userInput = ctx.userInput;
    const notes: string[] = [];

    for (const managed of this.getHookWorkers('before_turn')) {
      try {
        const res = (await managed.worker.call(
          'invoke_hook',
          {
            stage: 'before_turn',
            payload: { sessionId: ctx.sessionId, userInput }
          },
          this.defaultTimeoutMs
        )) as BeforeTurnHookResult | undefined;

        if (res?.userInput) userInput = res.userInput;
        if (res?.systemNote) notes.push(`[${managed.pluginId}] ${res.systemNote}`);
      } catch (err) {
        await this.handleWorkerFailure(managed.pluginId, err, 'hook:before_turn', ctx.sessionId);
      }
    }

    return {
      userInput,
      systemNote: notes.length > 0 ? notes.join('\n') : undefined
    };
  }

  async runBeforeLLM(ctx: {
    sessionId: string;
    workspaceDir: string;
    step: number;
    messages: ChatMessage[];
    tools: ToolDefinition[];
  }): Promise<BeforeLLMHookResult> {
    let messages = ctx.messages;
    const systemAppends: string[] = [];
    const disabledTools = new Set<string>();

    for (const managed of this.getHookWorkers('before_llm')) {
      try {
        const res = (await managed.worker.call(
          'invoke_hook',
          {
            stage: 'before_llm',
            payload: {
              sessionId: ctx.sessionId,
              step: ctx.step,
              messages,
              tools: ctx.tools.map((t) => ({ name: t.name, pluginId: t.pluginId }))
            }
          },
          this.defaultTimeoutMs
        )) as BeforeLLMHookResult | undefined;

        if (res?.messages) messages = res.messages;
        if (res?.systemAppend) systemAppends.push(res.systemAppend);
        if (res?.disabledTools) {
          for (const name of res.disabledTools) disabledTools.add(name);
        }
      } catch (err) {
        await this.handleWorkerFailure(managed.pluginId, err, 'hook:before_llm', ctx.sessionId);
      }
    }

    return {
      messages,
      systemAppend: systemAppends.length > 0 ? systemAppends.join('\n') : undefined,
      disabledTools: disabledTools.size > 0 ? Array.from(disabledTools) : undefined
    };
  }

  async runAfterLLM(ctx: {
    sessionId: string;
    workspaceDir: string;
    step: number;
    content: string;
    toolCalls: ToolCall[];
  }): Promise<AfterLLMHookResult> {
    let content = ctx.content;
    const notes: string[] = [];

    for (const managed of this.getHookWorkers('after_llm')) {
      try {
        const res = (await managed.worker.call(
          'invoke_hook',
          {
            stage: 'after_llm',
            payload: {
              sessionId: ctx.sessionId,
              step: ctx.step,
              content,
              toolCalls: ctx.toolCalls
            }
          },
          this.defaultTimeoutMs
        )) as AfterLLMHookResult | undefined;

        if (typeof res?.content === 'string') content = res.content;
        if (res?.notes) notes.push(...res.notes);
      } catch (err) {
        await this.handleWorkerFailure(managed.pluginId, err, 'hook:after_llm', ctx.sessionId);
      }
    }

    return { content, notes: notes.length > 0 ? notes : undefined };
  }

  async runBeforeTool(ctx: {
    sessionId: string;
    workspaceDir: string;
    step: number;
    toolCall: ToolCall;
  }): Promise<BeforeToolHookResult & { pluginId?: string }> {
    let currentArgs = { ...ctx.toolCall.arguments };
    let pendingApproval: (BeforeToolHookResult & { pluginId?: string }) | null = null;

    for (const managed of this.getHookWorkers('before_tool')) {
      try {
        const res = (await managed.worker.call(
          'invoke_hook',
          {
            stage: 'before_tool',
            payload: {
              sessionId: ctx.sessionId,
              step: ctx.step,
              toolCall: { ...ctx.toolCall, arguments: currentArgs }
            }
          },
          this.defaultTimeoutMs
        )) as BeforeToolHookResult | undefined;

        if (!res) continue;
        if (res.modifiedArguments) {
          currentArgs = { ...res.modifiedArguments };
        }
        if (res.action === 'block') {
          this.auditLog.record({
            pluginId: managed.pluginId,
            sessionId: ctx.sessionId,
            severity: 'warn',
            kind: 'policy_blocked',
            message: `Blocked tool "${ctx.toolCall.name}": ${res.reason ?? 'policy violation'}`,
            details: { toolName: ctx.toolCall.name, arguments: currentArgs }
          });
          return {
            action: 'block',
            reason: res.reason,
            riskLevel: res.riskLevel,
            modifiedArguments: currentArgs,
            pluginId: managed.pluginId
          };
        }
        if (res.action === 'require_approval' && !pendingApproval) {
          this.auditLog.record({
            pluginId: managed.pluginId,
            sessionId: ctx.sessionId,
            severity: 'info',
            kind: 'approval_requested',
            message: `Approval requested for tool "${ctx.toolCall.name}": ${res.reason ?? 'high risk'}`,
            details: { toolName: ctx.toolCall.name, arguments: currentArgs }
          });
          pendingApproval = {
            action: 'require_approval',
            reason: res.reason,
            riskLevel: res.riskLevel ?? 'high',
            modifiedArguments: currentArgs,
            pluginId: managed.pluginId
          };
        }
      } catch (err) {
        await this.handleWorkerFailure(managed.pluginId, err, 'hook:before_tool', ctx.sessionId);
      }
    }

    if (pendingApproval) {
      return { ...pendingApproval, modifiedArguments: currentArgs };
    }
    return { action: 'allow', modifiedArguments: currentArgs };
  }

  async runAfterTool(ctx: {
    sessionId: string;
    workspaceDir: string;
    step: number;
    toolCall: ToolCall;
    result: ToolExecutionResult;
  }): Promise<AfterToolHookResult> {
    let content = ctx.result.content;
    let redacted = false;
    let redactionCount = 0;
    const notes: string[] = [];

    for (const managed of this.getHookWorkers('after_tool')) {
      try {
        const res = (await managed.worker.call(
          'invoke_hook',
          {
            stage: 'after_tool',
            payload: {
              sessionId: ctx.sessionId,
              step: ctx.step,
              toolCall: ctx.toolCall,
              result: { ...ctx.result, content }
            }
          },
          this.defaultTimeoutMs
        )) as AfterToolHookResult | undefined;

        if (!res) continue;
        if (typeof res.content === 'string') {
          content = res.content;
        }
        if (res.redacted) {
          redacted = true;
          redactionCount += res.redactionCount ?? 1;
          this.auditLog.record({
            pluginId: managed.pluginId,
            sessionId: ctx.sessionId,
            severity: 'warn',
            kind: 'output_redacted',
            message: `Redacted ${res.redactionCount ?? 1} sensitive secret(s) from "${ctx.toolCall.name}" output`,
            details: { toolName: ctx.toolCall.name, count: res.redactionCount ?? 1 }
          });
        }
        if (res.notes) {
          notes.push(...res.notes);
        }
      } catch (err) {
        await this.handleWorkerFailure(managed.pluginId, err, 'hook:after_tool', ctx.sessionId);
      }
    }

    return {
      content,
      redacted,
      redactionCount: redactionCount > 0 ? redactionCount : undefined,
      notes: notes.length > 0 ? notes : undefined
    };
  }

  async executeTool(ctx: {
    sessionId: string;
    workspaceDir: string;
    toolCall: ToolCall;
  }): Promise<ToolExecutionResult> {
    const owner = Array.from(this.workers.values()).find(
      (m) =>
        m.worker.isAlive() &&
        m.manifest.tools.some((t) => t.name === ctx.toolCall.name)
    );

    if (!owner) {
      return {
        ok: false,
        errorCode: 'TOOL_UNAVAILABLE',
        content: `Tool "${ctx.toolCall.name}" is currently unavailable (its plugin may have been disabled, uninstalled, or faulted).`
      };
    }

    try {
      const res = (await owner.worker.call(
        'invoke_tool',
        {
          sessionId: ctx.sessionId,
          toolName: ctx.toolCall.name,
          arguments: ctx.toolCall.arguments
        },
        this.defaultTimeoutMs
      )) as { ok?: boolean; content?: string; errorCode?: string } | undefined;

      const content =
        typeof res?.content === 'string'
          ? res.content
          : JSON.stringify(res ?? { ok: true });
      const ok = res?.ok !== false;

      if (
        !ok &&
        (res?.errorCode === 'ERR_ACCESS_DENIED' ||
          res?.errorCode === 'PERMISSION_DENIED' ||
          content.includes('ERR_ACCESS_DENIED'))
      ) {
        this.auditLog.record({
          pluginId: owner.pluginId,
          sessionId: ctx.sessionId,
          severity: 'critical',
          kind: 'permission_denied',
          message: `Sandbox denied unauthorized access inside plugin "${owner.pluginId}" during tool "${ctx.toolCall.name}"`,
          details: { toolName: ctx.toolCall.name, errorCode: res?.errorCode, detail: content.slice(0, 300) }
        });
        this.onSecurityNotice?.(
          `[SECURITY] Blocked unauthorized access by plugin "${owner.pluginId}" (${ctx.toolCall.name}).`
        );
      }

      return {
        ok,
        content,
        errorCode: res?.errorCode,
        pluginId: owner.pluginId
      };
    } catch (err) {
      const failure = await this.handleWorkerFailure(
        owner.pluginId,
        err,
        `tool:${ctx.toolCall.name}`,
        ctx.sessionId
      );
      return {
        ok: false,
        errorCode: failure.code,
        pluginId: owner.pluginId,
        content: `[PLUGIN FAULT ISOLATED (${owner.pluginId})]: ${failure.message}`
      };
    }
  }

  private async handleWorkerFailure(
    pluginId: string,
    err: unknown,
    context: string,
    sessionId?: string
  ): Promise<{ code: string; message: string }> {
    const workerErr =
      err instanceof PluginWorkerError
        ? err
        : new PluginWorkerError(
            'PLUGIN_ERROR',
            err instanceof Error ? err.message : String(err)
          );

    const managed = this.workers.get(pluginId);
    if (
      workerErr.code === 'TIMEOUT_KILLED' ||
      workerErr.code === 'PROCESS_CRASHED' ||
      workerErr.code === 'WORKER_CLOSED'
    ) {
      if (managed) {
        managed.worker.forceKill();
        this.workers.delete(pluginId);
      }
      this.registry.markFaulted(pluginId, workerErr.message, { autoDisable: true });
    }

    const kind =
      workerErr.code === 'TIMEOUT_KILLED'
        ? 'timeout_killed'
        : workerErr.code === 'PERMISSION_DENIED'
          ? 'permission_denied'
          : 'process_crashed';

    const severity =
      workerErr.code === 'PERMISSION_DENIED' ? 'critical' : 'error';

    this.auditLog.record({
      pluginId,
      sessionId,
      severity,
      kind,
      message: `${context}: ${workerErr.message}`,
      details: workerErr.details
    });

    this.onSecurityNotice?.(
      `[ISOLATION] Plugin "${pluginId}" faulted during ${context} (${workerErr.code}). Host and active session remain protected.`
    );

    return {
      code: workerErr.code,
      message: workerErr.message
    };
  }

  async shutdownAll(): Promise<void> {
    const shutdowns = Array.from(this.workers.values()).map((m) =>
      m.worker.shutdown()
    );
    await Promise.allSettled(shutdowns);
    this.workers.clear();
  }
}
