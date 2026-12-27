import readline from 'node:readline';

let config = {
  requireApprovalForWrite: true,
  requireApprovalForCommand: true,
  blockedPathPatterns: ['.env', '.git/', 'id_rsa', '.pem', '.key'],
  redactSecretsInToolOutput: true,
  injectPolicyPrompt: true,
  customReminder: ''
};

const SECRET_PATTERNS = [
  /sk-or-v1-[A-Za-z0-9_-]{8,}/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
  /gh[pousr]_[A-Za-z0-9]{12,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|PASSWORD)\s*[:=]\s*["']?[A-Za-z0-9_\-./+=]{6,}["']?/gi
];

const WRITE_TOOLS = new Set(['ws_write_file', 'ws_patch_file']);
const COMMAND_TOOLS = new Set(['ws_run_command']);

function extractCandidatePaths(args = {}) {
  const candidates = [];
  for (const key of ['path', 'subpath', 'targetPath', 'file']) {
    if (typeof args[key] === 'string' && args[key].length > 0) {
      candidates.push(args[key]);
    }
  }
  return candidates;
}

function handleHook(stage, payload = {}) {
  if (stage === 'before_llm') {
    const parts = [];
    if (config.injectPolicyPrompt) {
      const blocked = Array.isArray(config.blockedPathPatterns)
        ? config.blockedPathPatterns.join(', ')
        : '';
      parts.push(
        `[Runtime Policy Guard Active] Write approval=${Boolean(config.requireApprovalForWrite)}, Command approval=${Boolean(config.requireApprovalForCommand)}, Secret redaction=${Boolean(config.redactSecretsInToolOutput)}${blocked ? `, Protected patterns=[${blocked}]` : ''}.`
      );
    }
    if (typeof config.customReminder === 'string' && config.customReminder.trim().length > 0) {
      parts.push(`[Policy Reminder] ${config.customReminder.trim()}`);
    }
    return parts.length > 0 ? { systemAppend: parts.join(' ') } : {};
  }

  if (stage === 'before_tool') {
    const toolCall = payload.toolCall ?? {};
    const toolName = String(toolCall.name ?? '');
    const args = toolCall.arguments ?? {};

    const blockedPatterns = Array.isArray(config.blockedPathPatterns)
      ? config.blockedPathPatterns.map(String).filter(Boolean)
      : [];

    const paths = extractCandidatePaths(args);
    for (const p of paths) {
      const normalized = p.replace(/\\/g, '/');
      for (const pattern of blockedPatterns) {
        if (normalized.includes(pattern)) {
          return {
            action: 'block',
            riskLevel: 'high',
            reason: `Access to "${p}" is blocked by protected path rule "${pattern}".`
          };
        }
      }
    }

    if (config.requireApprovalForWrite && WRITE_TOOLS.has(toolName)) {
      return {
        action: 'require_approval',
        riskLevel: 'high',
        reason: `Tool "${toolName}" modifies local workspace file "${String(args.path ?? '')}".`
      };
    }

    if (config.requireApprovalForCommand && COMMAND_TOOLS.has(toolName)) {
      return {
        action: 'require_approval',
        riskLevel: 'high',
        reason: `Tool "${toolName}" executes local command "${String(args.command ?? '')}".`
      };
    }

    return { action: 'allow' };
  }

  if (stage === 'after_tool') {
    const content = String(payload.result?.content ?? '');
    if (!config.redactSecretsInToolOutput || !content) {
      return { content };
    }

    let redactedContent = content;
    let totalCount = 0;

    for (const regex of SECRET_PATTERNS) {
      regex.lastIndex = 0;
      const matches = redactedContent.match(regex);
      if (matches && matches.length > 0) {
        totalCount += matches.length;
        redactedContent = redactedContent.replace(regex, '[REDACTED_SECRET]');
      }
    }

    if (totalCount > 0) {
      return {
        content: redactedContent,
        redacted: true,
        redactionCount: totalCount,
        notes: [`policy-guard redacted ${totalCount} sensitive credential pattern(s) before returning tool output to LLM.`]
      };
    }
    return { content };
  }

  return {};
}

function sendResponse(id, result, error) {
  const payload = error
    ? { jsonrpc: '2.0', id, error }
    : { jsonrpc: '2.0', id, result };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params = {} } = req;
  try {
    if (method === 'initialize') {
      config = { ...config, ...(params.config ?? {}) };
      sendResponse(id, { ready: true });
    } else if (method === 'configure') {
      config = { ...config, ...(params.config ?? {}) };
      sendResponse(id, { ok: true, config });
    } else if (method === 'invoke_hook') {
      const result = handleHook(String(params.stage ?? ''), params.payload ?? {});
      sendResponse(id, result);
    } else if (method === 'health') {
      sendResponse(id, { ok: true });
    } else if (method === 'shutdown') {
      sendResponse(id, { ok: true });
      process.exit(0);
    } else {
      sendResponse(id, undefined, { code: 'METHOD_NOT_FOUND', message: `Unsupported method: ${method}` });
    }
  } catch (err) {
    sendResponse(id, undefined, {
      code: 'HOOK_ERROR',
      message: err instanceof Error ? err.message : String(err)
    });
  }
});
