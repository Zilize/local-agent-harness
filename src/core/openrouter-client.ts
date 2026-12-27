import {
  ChatMessage,
  LLMClient,
  LLMCompletionRequest,
  LLMCompletionResponse,
  LLMStreamDelta,
  ToolCall
} from '../shared/types.js';

export interface OpenRouterClientOptions {
  apiKey: string;
  baseUrl?: string;
  referer?: string;
  appTitle?: string;
  fetchImpl?: typeof fetch;
}

interface OpenAIMessagePayload {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: {
      name: string;
      arguments: string;
    };
  }>;
  tool_call_id?: string;
  name?: string;
}

export function safeParseJsonArgs(raw: string): Record<string, unknown> {
  if (!raw || raw.trim().length === 0) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { _raw: raw };
  }
}

export function toOpenAIMessages(messages: ChatMessage[]): OpenAIMessagePayload[] {
  return messages.map((msg) => {
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      return {
        role: 'assistant',
        content: msg.content || null,
        tool_calls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments ?? {})
          }
        }))
      };
    }

    if (msg.role === 'tool') {
      return {
        role: 'tool',
        content: msg.content,
        tool_call_id: msg.toolCallId,
        name: msg.toolName
      };
    }

    return {
      role: msg.role,
      content: msg.content
    };
  });
}

export class OpenRouterClient implements LLMClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly referer: string;
  private readonly appTitle: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenRouterClientOptions) {
    if (!options.apiKey || options.apiKey.trim().length === 0) {
      throw new Error(
        'OpenRouter API key is required. Set OPENROUTER_API_KEY or run `harness config set-key`.'
      );
    }
    this.apiKey = options.apiKey.trim();
    this.baseUrl = (options.baseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
    this.referer = options.referer ?? 'https://github.com/Zilize/local-agent-harness';
    this.appTitle = options.appTitle ?? 'Local Agent Harness CLI';
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async complete(
    request: LLMCompletionRequest,
    onDelta?: (delta: LLMStreamDelta) => void
  ): Promise<LLMCompletionResponse> {
    const stream = Boolean(onDelta);
    const body: Record<string, unknown> = {
      model: request.model,
      messages: toOpenAIMessages(request.messages),
      stream
    };

    if (request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema
        }
      }));
      body.tool_choice = 'auto';
    }

    if (request.temperature !== undefined) {
      body.temperature = request.temperature;
    }
    if (request.maxTokens !== undefined) {
      body.max_tokens = request.maxTokens;
    }

    const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
        'HTTP-Referer': this.referer,
        'X-Title': this.appTitle
      },
      body: JSON.stringify(body),
      signal: request.signal
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(
        `OpenRouter API error (HTTP ${response.status}): ${errText.slice(0, 400) || response.statusText}`
      );
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (stream && contentType.includes('text/event-stream') && response.body) {
      return this.parseStream(response.body, onDelta);
    }

    const json = (await response.json()) as {
      choices?: Array<{
        finish_reason?: string | null;
        message?: {
          content?: string | null;
          reasoning?: string | null;
          reasoning_content?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      };
    };

    const choice = json.choices?.[0];
    const msg = choice?.message;
    const content = msg?.content ?? '';
    const reasoning = msg?.reasoning ?? msg?.reasoning_content ?? undefined;
    const toolCalls: ToolCall[] = (msg?.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: safeParseJsonArgs(tc.function.arguments)
    }));

    if (onDelta) {
      if (reasoning) {
        onDelta({ reasoningDelta: reasoning });
      }
      if (content) {
        onDelta({ contentDelta: content });
      }
    }

    return {
      content,
      reasoning,
      toolCalls,
      finishReason: choice?.finish_reason ?? null,
      usage: json.usage
        ? {
            promptTokens: json.usage.prompt_tokens,
            completionTokens: json.usage.completion_tokens,
            totalTokens: json.usage.total_tokens
          }
        : undefined
    };
  }

  private async parseStream(
    body: ReadableStream<Uint8Array>,
    onDelta?: (delta: LLMStreamDelta) => void
  ): Promise<LLMCompletionResponse> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let reasoning = '';
    let finishReason: string | null = null;
    let usage: LLMCompletionResponse['usage'];

    const toolCallMap = new Map<
      number,
      { id: string; name: string; argsBuffer: string }
    >();

    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('data:')) {
          continue;
        }
        const data = line.slice(5).trim();
        if (data === '[DONE]') {
          continue;
        }

        let chunk: {
          choices?: Array<{
            finish_reason?: string | null;
            delta?: {
              content?: string | null;
              reasoning?: string | null;
              reasoning_content?: string | null;
              tool_calls?: Array<{
                index: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
          }>;
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            total_tokens?: number;
          };
        };

        try {
          chunk = JSON.parse(data) as typeof chunk;
        } catch {
          continue;
        }

        if (chunk.usage) {
          usage = {
            promptTokens: chunk.usage.prompt_tokens,
            completionTokens: chunk.usage.completion_tokens,
            totalTokens: chunk.usage.total_tokens
          };
        }

        const choice = chunk.choices?.[0];
        if (!choice) {
          continue;
        }
        if (choice.finish_reason) {
          finishReason = choice.finish_reason;
        }

        const delta = choice.delta;
        if (!delta) {
          continue;
        }

        const rDelta = delta.reasoning ?? delta.reasoning_content ?? '';
        if (rDelta) {
          reasoning += rDelta;
          onDelta?.({ reasoningDelta: rDelta });
        }

        if (delta.content) {
          content += delta.content;
          onDelta?.({ contentDelta: delta.content });
        }

        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const entry = toolCallMap.get(idx) ?? {
              id: tc.id ?? `call_${idx}`,
              name: '',
              argsBuffer: ''
            };
            if (tc.id) {
              entry.id = tc.id;
            }
            if (tc.function?.name) {
              entry.name += tc.function.name;
            }
            if (tc.function?.arguments) {
              entry.argsBuffer += tc.function.arguments;
            }
            toolCallMap.set(idx, entry);
          }
        }
      }
    }

    const toolCalls: ToolCall[] = Array.from(toolCallMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([, entry]) => ({
        id: entry.id,
        name: entry.name,
        arguments: safeParseJsonArgs(entry.argsBuffer)
      }));

    return {
      content,
      reasoning: reasoning.length > 0 ? reasoning : undefined,
      toolCalls,
      finishReason,
      usage
    };
  }
}
