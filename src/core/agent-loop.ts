import crypto from 'node:crypto';
import {
  AfterLLMHookResult,
  AfterToolHookResult,
  ApprovalDecision,
  ApprovalRequest,
  BeforeLLMHookResult,
  BeforeToolHookResult,
  BeforeTurnHookResult,
  ChatMessage,
  LLMClient,
  LLMStreamDelta,
  SessionCheckpoint,
  ToolCall,
  ToolDefinition,
  ToolExecutionResult
} from '../shared/types.js';
import { SessionStore } from './session-store.js';

export interface PluginDispatcher {
  syncState(): Promise<void>;
  getActiveTools(): ToolDefinition[];
  runBeforeTurn(ctx: {
    sessionId: string;
    workspaceDir: string;
    userInput: string;
  }): Promise<BeforeTurnHookResult>;
  runBeforeLLM(ctx: {
    sessionId: string;
    workspaceDir: string;
    step: number;
    messages: ChatMessage[];
    tools: ToolDefinition[];
  }): Promise<BeforeLLMHookResult>;
  runAfterLLM(ctx: {
    sessionId: string;
    workspaceDir: string;
    step: number;
    content: string;
    toolCalls: ToolCall[];
  }): Promise<AfterLLMHookResult>;
  runBeforeTool(ctx: {
    sessionId: string;
    workspaceDir: string;
    step: number;
    toolCall: ToolCall;
  }): Promise<BeforeToolHookResult & { pluginId?: string }>;
  runAfterTool(ctx: {
    sessionId: string;
    workspaceDir: string;
    step: number;
    toolCall: ToolCall;
    result: ToolExecutionResult;
  }): Promise<AfterToolHookResult>;
  executeTool(ctx: {
    sessionId: string;
    workspaceDir: string;
    toolCall: ToolCall;
  }): Promise<ToolExecutionResult>;
}

export class NoopPluginDispatcher implements PluginDispatcher {
  async syncState(): Promise<void> {}
  getActiveTools(): ToolDefinition[] {
    return [];
  }
  async runBeforeTurn(ctx: { userInput: string }): Promise<BeforeTurnHookResult> {
    return { userInput: ctx.userInput };
  }
  async runBeforeLLM(): Promise<BeforeLLMHookResult> {
    return {};
  }
  async runAfterLLM(ctx: { content: string }): Promise<AfterLLMHookResult> {
    return { content: ctx.content };
  }
  async runBeforeTool(): Promise<BeforeToolHookResult> {
    return { action: 'allow' };
  }
  async runAfterTool(ctx: { result: ToolExecutionResult }): Promise<AfterToolHookResult> {
    return { content: ctx.result.content };
  }
  async executeTool(ctx: { toolCall: ToolCall }): Promise<ToolExecutionResult> {
    return {
      ok: false,
      errorCode: 'TOOL_NOT_FOUND',
      content: `Tool "${ctx.toolCall.name}" is not available because no enabled plugin provides it.`
    };
  }
}

export interface AgentLoopObserver {
  onStepStart?: (info: {
    step: number;
    sessionId: string;
    activeTools: ToolDefinition[];
  }) => void;
  onLLMDelta?: (delta: LLMStreamDelta) => void;
  onAssistantMessage?: (message: ChatMessage) => void;
  onToolCallStart?: (toolCall: ToolCall) => void;
  onToolBlocked?: (toolCall: ToolCall, reason: string, pluginId?: string) => void;
  onToolResult?: (toolCall: ToolCall, result: ToolExecutionResult) => void;
  onHookNotice?: (stage: string, message: string) => void;
  requestApproval?: (req: ApprovalRequest) => Promise<ApprovalDecision>;
  onBetweenSteps?: (
    session: SessionCheckpoint,
    nextStep: number
  ) => Promise<'continue' | 'stop'>;
}

export interface RunTurnOptions {
  maxSteps?: number;
  signal?: AbortSignal;
  observer?: AgentLoopObserver;
}

export interface RunTurnResult {
  session: SessionCheckpoint;
  finalContent: string;
  stepsExecuted: number;
  stoppedReason: 'completed' | 'max_steps' | 'paused_by_user' | 'aborted';
}

export const DEFAULT_SYSTEM_PROMPT = [
  'You are a careful, practical local AI assistant operating inside a plugin-extensible Linux Agent Harness.',
  'Use available tools when needed to inspect or modify the local workspace accurately.',
  'If a tool call is blocked by policy, rejected by user approval, or fails due to a plugin fault, respect the constraint, explain clearly or adjust your approach, and continue helping the user without fabricating results.',
  'Note that the user may dynamically install, enable, disable, or reconfigure plugins mid-task between steps; always use the currently available tools.'
].join(' ');

function makeMessage(partial: Omit<ChatMessage, 'id' | 'timestamp'>): ChatMessage {
  return {
    id: `msg_${crypto.randomBytes(6).toString('hex')}`,
    timestamp: new Date().toISOString(),
    ...partial
  };
}

export class AgentLoop {
  constructor(
    private readonly llmClient: LLMClient,
    private readonly sessionStore: SessionStore,
    private readonly dispatcher: PluginDispatcher
  ) {}

  async runTurn(
    session: SessionCheckpoint,
    userInput: string,
    options?: RunTurnOptions
  ): Promise<RunTurnResult> {
    const maxSteps = options?.maxSteps ?? 12;
    const observer = options?.observer;

    // Ensure session has a system prompt
    if (session.messages.length === 0 || session.messages[0]?.role !== 'system') {
      session.messages.unshift(
        makeMessage({
          role: 'system',
          content: DEFAULT_SYSTEM_PROMPT
        })
      );
    }

    await this.dispatcher.syncState();

    const turnHook = await this.dispatcher.runBeforeTurn({
      sessionId: session.sessionId,
      workspaceDir: session.workspaceDir,
      userInput
    });

    const effectiveInput = turnHook.userInput ?? userInput;
    if (turnHook.systemNote) {
      observer?.onHookNotice?.('before_turn', turnHook.systemNote);
    }

    session.messages.push(
      makeMessage({
        role: 'user',
        content: effectiveInput
      })
    );
    if (!session.title) {
      session.title = effectiveInput.slice(0, 60);
    }
    this.sessionStore.save(session);

    let stepsExecuted = 0;
    let finalContent = '';

    while (stepsExecuted < maxSteps) {
      if (options?.signal?.aborted) {
        this.sessionStore.save(session);
        return {
          session,
          finalContent,
          stepsExecuted,
          stoppedReason: 'aborted'
        };
      }

      if (stepsExecuted > 0 && observer?.onBetweenSteps) {
        const decision = await observer.onBetweenSteps(session, session.stepCount + 1);
        if (decision === 'stop') {
          this.sessionStore.save(session);
          return {
            session,
            finalContent,
            stepsExecuted,
            stoppedReason: 'paused_by_user'
          };
        }
      }

      // Late-binding sync: pick up any plugin enable/disable/install/config changes mid-task!
      await this.dispatcher.syncState();

      stepsExecuted += 1;
      session.stepCount += 1;

      const availableTools = this.dispatcher.getActiveTools();
      observer?.onStepStart?.({
        step: session.stepCount,
        sessionId: session.sessionId,
        activeTools: availableTools
      });

      // Hook: before_llm
      const beforeLLM = await this.dispatcher.runBeforeLLM({
        sessionId: session.sessionId,
        workspaceDir: session.workspaceDir,
        step: session.stepCount,
        messages: session.messages,
        tools: availableTools
      });

      let llmMessages = beforeLLM.messages ? [...beforeLLM.messages] : [...session.messages];
      if (beforeLLM.systemAppend) {
        llmMessages = [
          ...llmMessages,
          makeMessage({
            role: 'system',
            content: beforeLLM.systemAppend
          })
        ];
        observer?.onHookNotice?.('before_llm', beforeLLM.systemAppend);
      }

      const disabledSet = new Set(beforeLLM.disabledTools ?? []);
      const filteredTools = availableTools.filter((t) => !disabledSet.has(t.name));

      const response = await this.llmClient.complete(
        {
          model: session.model,
          messages: llmMessages,
          tools: filteredTools,
          signal: options?.signal
        },
        observer?.onLLMDelta
      );

      // Hook: after_llm
      const afterLLM = await this.dispatcher.runAfterLLM({
        sessionId: session.sessionId,
        workspaceDir: session.workspaceDir,
        step: session.stepCount,
        content: response.content,
        toolCalls: response.toolCalls
      });

      const assistantContent = afterLLM.content ?? response.content;
      if (afterLLM.notes) {
        for (const note of afterLLM.notes) {
          observer?.onHookNotice?.('after_llm', note);
        }
      }

      const assistantMessage = makeMessage({
        role: 'assistant',
        content: assistantContent,
        reasoning: response.reasoning,
        toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined
      });
      session.messages.push(assistantMessage);
      this.sessionStore.save(session);
      observer?.onAssistantMessage?.(assistantMessage);

      finalContent = assistantContent;

      if (response.toolCalls.length === 0) {
        return {
          session,
          finalContent,
          stepsExecuted,
          stoppedReason: 'completed'
        };
      }

      // Execute each tool call sequentially with live plugin state reload and hooks
      for (const rawToolCall of response.toolCalls) {
        await this.dispatcher.syncState();

        let effectiveCall: ToolCall = {
          ...rawToolCall,
          arguments: { ...rawToolCall.arguments }
        };

        observer?.onToolCallStart?.(effectiveCall);

        // Hook: before_tool
        const beforeTool = await this.dispatcher.runBeforeTool({
          sessionId: session.sessionId,
          workspaceDir: session.workspaceDir,
          step: session.stepCount,
          toolCall: effectiveCall
        });

        if (beforeTool.modifiedArguments) {
          effectiveCall = {
            ...effectiveCall,
            arguments: beforeTool.modifiedArguments
          };
        }

        let toolResult: ToolExecutionResult;

        if (beforeTool.action === 'block') {
          const reason = beforeTool.reason ?? 'Blocked by runtime policy plugin.';
          observer?.onToolBlocked?.(effectiveCall, reason, beforeTool.pluginId);
          toolResult = {
            ok: false,
            errorCode: 'POLICY_BLOCKED',
            pluginId: beforeTool.pluginId,
            content: `[BLOCKED BY POLICY${beforeTool.pluginId ? ` (${beforeTool.pluginId})` : ''}]: ${reason}`
          };
        } else if (beforeTool.action === 'require_approval') {
          const approvalReq: ApprovalRequest = {
            pluginId: beforeTool.pluginId ?? 'policy-guard',
            toolName: effectiveCall.name,
            arguments: effectiveCall.arguments,
            reason: beforeTool.reason ?? 'Action requires explicit user approval.',
            riskLevel: beforeTool.riskLevel ?? 'high'
          };

          const decision: ApprovalDecision = observer?.requestApproval
            ? await observer.requestApproval(approvalReq)
            : { approved: false, feedback: 'No interactive approval handler attached.' };

          if (!decision.approved) {
            const denyMsg = decision.feedback
              ? `User denied tool call "${effectiveCall.name}". Feedback: ${decision.feedback}`
              : `User denied tool call "${effectiveCall.name}".`;
            observer?.onToolBlocked?.(effectiveCall, denyMsg, approvalReq.pluginId);
            toolResult = {
              ok: false,
              errorCode: 'APPROVAL_DENIED',
              pluginId: approvalReq.pluginId,
              content: `[APPROVAL DENIED]: ${denyMsg}`
            };
          } else {
            // Re-sync in case user changed plugin config while paused on approval!
            await this.dispatcher.syncState();
            toolResult = await this.dispatcher.executeTool({
              sessionId: session.sessionId,
              workspaceDir: session.workspaceDir,
              toolCall: effectiveCall
            });
          }
        } else {
          toolResult = await this.dispatcher.executeTool({
            sessionId: session.sessionId,
            workspaceDir: session.workspaceDir,
            toolCall: effectiveCall
          });
        }

        // Hook: after_tool (e.g. secret redaction, output review)
        const afterTool = await this.dispatcher.runAfterTool({
          sessionId: session.sessionId,
          workspaceDir: session.workspaceDir,
          step: session.stepCount,
          toolCall: effectiveCall,
          result: toolResult
        });

        const finalToolContent = afterTool.content ?? toolResult.content;
        if (afterTool.notes) {
          for (const note of afterTool.notes) {
            observer?.onHookNotice?.('after_tool', note);
          }
        }

        const finalToolResult: ToolExecutionResult = {
          ...toolResult,
          content: finalToolContent
        };

        observer?.onToolResult?.(effectiveCall, finalToolResult);

        session.messages.push(
          makeMessage({
            role: 'tool',
            toolCallId: effectiveCall.id,
            toolName: effectiveCall.name,
            content: finalToolResult.content
          })
        );
        this.sessionStore.save(session);
      }
    }

    return {
      session,
      finalContent,
      stepsExecuted,
      stoppedReason: 'max_steps'
    };
  }
}
