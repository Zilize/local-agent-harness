import { z } from 'zod';

export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.string().min(1),
  method: z.enum([
    'initialize',
    'configure',
    'invoke_tool',
    'invoke_hook',
    'health',
    'shutdown'
  ]),
  params: z.record(z.unknown()).default({})
});

export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;

export const JsonRpcErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  data: z.record(z.unknown()).optional()
});

export const JsonRpcResponseSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.string().min(1),
  result: z.unknown().optional(),
  error: JsonRpcErrorSchema.optional()
});

export type JsonRpcResponse = z.infer<typeof JsonRpcResponseSchema>;

export const PluginManifestSchema = z.object({
  id: z
    .string()
    .min(2)
    .max(64)
    .regex(/^[a-z0-9-]+$/, 'Plugin id must be lowercase alphanumeric with hyphens'),
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().min(1),
  category: z.enum(['capability', 'intervention', 'fault-test']),
  entry: z.string().min(1),
  hooks: z
    .array(
      z.enum(['before_turn', 'before_llm', 'after_llm', 'before_tool', 'after_tool'])
    )
    .default([]),
  tools: z
    .array(
      z.object({
        name: z
          .string()
          .min(1)
          .regex(/^[a-zA-Z0-9_-]+$/),
        description: z.string().min(1),
        inputSchema: z.record(z.unknown())
      })
    )
    .default([]),
  permissions: z
    .object({
      workspaceRead: z.boolean().optional(),
      workspaceWrite: z.boolean().optional(),
      allowedCommands: z.array(z.string()).optional(),
      network: z.boolean().optional()
    })
    .default({}),
  configSchema: z.record(z.unknown()).default({}),
  defaultConfig: z.record(z.unknown()).default({})
});
