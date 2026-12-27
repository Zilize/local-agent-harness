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
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  timestamp: string;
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

export interface SecurityAuditEvent {
  id: string;
  timestamp: string;
  pluginId: string;
  sessionId?: string;
  severity: 'info' | 'warn' | 'error' | 'critical';
  kind:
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
  workspaceDir: string;
  model: string;
  stepCount: number;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
}
