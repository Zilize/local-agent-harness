export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatMessage {
  id: string;
  role: Role;
  content: string;
  reasoning?: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  timestamp: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  pluginId: string;
}

export interface LLMCompletionRequest {
  model: string;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface LLMStreamDelta {
  contentDelta?: string;
  reasoningDelta?: string;
}

export interface LLMCompletionResponse {
  content: string;
  reasoning?: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
}

export interface LLMClient {
  complete(
    request: LLMCompletionRequest,
    onDelta?: (delta: LLMStreamDelta) => void
  ): Promise<LLMCompletionResponse>;
}

export type HookStage =
  | 'before_turn'
  | 'before_llm'
  | 'after_llm'
  | 'before_tool'
  | 'after_tool';

export interface PluginPermissionSpec {
  workspaceRead?: boolean;
  workspaceWrite?: boolean;
  allowedCommands?: string[];
  network?: boolean;
}

export interface PluginToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  category: 'capability' | 'intervention' | 'fault-test';
  entry: string;
  hooks: HookStage[];
  tools: PluginToolSpec[];
  permissions: PluginPermissionSpec;
  configSchema: Record<string, unknown>;
  defaultConfig: Record<string, unknown>;
}

export type PluginLifecycleState =
  | 'available'
  | 'installed_disabled'
  | 'enabled'
  | 'faulted';

export interface InstalledPluginRecord {
  id: string;
  version: string;
  installedAt: string;
  updatedAt: string;
  installPath: string;
  enabled: boolean;
  config: Record<string, unknown>;
  faulted?: boolean;
  lastError?: string;
  faultCount: number;
}

export interface PluginSummary {
  id: string;
  name: string;
  version: string;
  description: string;
  category: PluginManifest['category'];
  state: PluginLifecycleState;
  installed: boolean;
  enabled: boolean;
  faulted: boolean;
  lastError?: string;
  tools: string[];
  hooks: HookStage[];
  permissions: PluginPermissionSpec;
  config: Record<string, unknown>;
}

export interface ApprovalRequest {
  pluginId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  reason: string;
  riskLevel: 'low' | 'medium' | 'high';
}

export interface ApprovalDecision {
  approved: boolean;
  feedback?: string;
}

export interface BeforeTurnHookResult {
  userInput?: string;
  systemNote?: string;
}

export interface BeforeLLMHookResult {
  systemAppend?: string;
  messages?: ChatMessage[];
  disabledTools?: string[];
}

export interface AfterLLMHookResult {
  content?: string;
  notes?: string[];
}

export interface BeforeToolHookResult {
  action: 'allow' | 'block' | 'require_approval';
  reason?: string;
  riskLevel?: 'low' | 'medium' | 'high';
  modifiedArguments?: Record<string, unknown>;
}

export interface AfterToolHookResult {
  content?: string;
  redacted?: boolean;
  redactionCount?: number;
  notes?: string[];
}

export interface ToolExecutionResult {
  ok: boolean;
  content: string;
  errorCode?: string;
  pluginId?: string;
}

export interface SecurityAuditEvent {
  id: string;
  timestamp: string;
  pluginId: string;
  sessionId?: string;
  severity: 'info' | 'warn' | 'error' | 'critical';
  kind:
    | 'plugin_installed'
    | 'plugin_uninstalled'
    | 'plugin_enabled'
    | 'plugin_disabled'
    | 'plugin_reconfigured'
    | 'permission_denied'
    | 'timeout_killed'
    | 'process_crashed'
    | 'policy_blocked'
    | 'approval_requested'
    | 'approval_resolved'
    | 'output_redacted';
  message: string;
  details?: Record<string, unknown>;
}

export interface SessionCheckpoint {
  sessionId: string;
  title?: string;
  workspaceDir: string;
  model: string;
  stepCount: number;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
}

export interface HarnessConfig {
  openRouterApiKey?: string;
  openRouterBaseUrl: string;
  defaultModel: string;
  pluginTimeoutMs: number;
  maxStepsPerTurn: number;
}
