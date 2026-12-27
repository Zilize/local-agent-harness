import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

let workspaceDir = '';
let config = {
  readOnly: false,
  maxReadLines: 200,
  allowCommands: true,
  allowedCommands: ['git', 'node', 'wc'],
  maxFileBytes: 262144
};
let manifestAllowedCommands = ['git', 'node', 'wc', 'ls', 'pnpm', 'npm', 'pytest'];

const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', '.harness-data']);

function resolveWorkspacePath(relPath = '.') {
  if (!workspaceDir) {
    throw new Error('Workspace directory is not configured.');
  }
  const root = fs.realpathSync(workspaceDir);
  const candidate = path.resolve(root, relPath);
  if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) {
    const err = new Error(`Path "${relPath}" escapes authorized workspace directory.`);
    err.code = 'PERMISSION_DENIED';
    throw err;
  }
  if (fs.existsSync(candidate)) {
    const real = fs.realpathSync(candidate);
    if (real !== root && !real.startsWith(`${root}${path.sep}`)) {
      const err = new Error(`Symlink "${relPath}" resolves outside authorized workspace.`);
      err.code = 'PERMISSION_DENIED';
      throw err;
    }
  }
  return candidate;
}

function listFilesRecursive(dir, root, depth, maxDepth, out) {
  if (depth > maxDepth || out.length >= 200) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full);
    if (entry.isDirectory()) {
      out.push(`${rel}/`);
      listFilesRecursive(full, root, depth + 1, maxDepth, out);
    } else {
      out.push(rel);
    }
    if (out.length >= 200) break;
  }
}

function searchTextRecursive(dir, root, query, maxMatches, matches) {
  if (matches.length >= maxMatches) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (matches.length >= maxMatches) break;
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      searchTextRecursive(full, root, query, maxMatches, matches);
      continue;
    }
    try {
      const stat = fs.statSync(full);
      if (stat.size > Number(config.maxFileBytes || 262144)) continue;
      const content = fs.readFileSync(full, 'utf8');
      if (content.includes('\0')) continue;
      const lines = content.split('\n');
      const rel = path.relative(root, full);
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].includes(query)) {
          matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
          if (matches.length >= maxMatches) break;
        }
      }
    } catch {
      // Skip unreadable files
    }
  }
}

function handleTool(toolName, args = {}) {
  const root = fs.realpathSync(workspaceDir);

  if (toolName === 'ws_list_files') {
    const target = resolveWorkspacePath(typeof args.subpath === 'string' ? args.subpath : '.');
    const maxDepth = typeof args.maxDepth === 'number' ? Math.min(Math.max(args.maxDepth, 1), 6) : 3;
    const items = [];
    listFilesRecursive(target, root, 1, maxDepth, items);
    return {
      ok: true,
      content: items.length > 0 ? items.join('\n') : '(empty directory)'
    };
  }

  if (toolName === 'ws_search_text') {
    const query = String(args.query ?? '');
    if (!query) {
      return { ok: false, errorCode: 'INVALID_ARGS', content: 'query is required.' };
    }
    const target = resolveWorkspacePath(typeof args.subpath === 'string' ? args.subpath : '.');
    const maxMatches = typeof args.maxMatches === 'number' ? Math.min(Math.max(args.maxMatches, 1), 100) : 30;
    const matches = [];
    searchTextRecursive(target, root, query, maxMatches, matches);
    return {
      ok: true,
      content: matches.length > 0 ? matches.join('\n') : `No matches found for "${query}".`
    };
  }

  if (toolName === 'ws_read_file') {
    const target = resolveWorkspacePath(String(args.path ?? ''));
    const stat = fs.statSync(target);
    const maxBytes = Number(config.maxFileBytes || 262144);
    if (stat.size > maxBytes) {
      return {
        ok: false,
        errorCode: 'FILE_TOO_LARGE',
        content: `File exceeds maxFileBytes (${stat.size} > ${maxBytes}).`
      };
    }
    const raw = fs.readFileSync(target, 'utf8');
    const normalizedRaw = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
    const lines = normalizedRaw.length === 0 ? [] : normalizedRaw.split('\n');
    const maxReadLines = Math.max(1, Number(config.maxReadLines || 200));
    const start = Math.max(1, Number(args.startLine || 1));
    const requestedEnd =
      typeof args.endLine === 'number' ? args.endLine : start + maxReadLines - 1;
    const end = Math.min(lines.length, start + maxReadLines - 1, requestedEnd);
    const slice = lines.slice(start - 1, end);
    const numbered = slice.map((line, idx) => `${start + idx}: ${line}`).join('\n');
    const truncated = end < lines.length ? `\n... [truncated at line ${end} of ${lines.length}; maxReadLines=${maxReadLines}]` : '';
    return {
      ok: true,
      content: `${numbered}${truncated}`
    };
  }

  if (toolName === 'ws_write_file') {
    if (config.readOnly) {
      return {
        ok: false,
        errorCode: 'READ_ONLY_MODE',
        content: 'Write rejected: workspace-ops plugin is currently configured in readOnly mode.'
      };
    }
    const target = resolveWorkspacePath(String(args.path ?? ''));
    const content = String(args.content ?? '');
    const maxBytes = Number(config.maxFileBytes || 262144);
    if (Buffer.byteLength(content, 'utf8') > maxBytes) {
      return {
        ok: false,
        errorCode: 'FILE_TOO_LARGE',
        content: `Content exceeds maxFileBytes (${maxBytes}).`
      };
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
    return {
      ok: true,
      content: `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${path.relative(root, target)}.`
    };
  }

  if (toolName === 'ws_patch_file') {
    if (config.readOnly) {
      return {
        ok: false,
        errorCode: 'READ_ONLY_MODE',
        content: 'Patch rejected: workspace-ops plugin is currently configured in readOnly mode.'
      };
    }
    const target = resolveWorkspacePath(String(args.path ?? ''));
    const oldText = String(args.oldText ?? '');
    const newText = String(args.newText ?? '');
    if (!oldText) {
      return { ok: false, errorCode: 'INVALID_ARGS', content: 'oldText must not be empty.' };
    }
    const current = fs.readFileSync(target, 'utf8');
    const occurrences = current.split(oldText).length - 1;
    if (occurrences === 0) {
      return { ok: false, errorCode: 'PATCH_NOT_FOUND', content: 'oldText was not found in target file.' };
    }
    if (occurrences > 1) {
      return {
        ok: false,
        errorCode: 'PATCH_AMBIGUOUS',
        content: `oldText matched ${occurrences} locations; provide more surrounding context.`
      };
    }
    const updated = current.replace(oldText, newText);
    fs.writeFileSync(target, updated, 'utf8');
    return {
      ok: true,
      content: `Patched ${path.relative(root, target)} successfully.`
    };
  }

  if (toolName === 'ws_git_status') {
    const status = execFileSync('git', ['status', '--short'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 3000
    }).trim();
    const diffStat = execFileSync('git', ['diff', '--stat'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 3000
    }).trim();
    return {
      ok: true,
      content: `git status --short:\n${status || '(clean)'}\n\ngit diff --stat:\n${diffStat || '(no unstaged diff)'}`
    };
  }

  if (toolName === 'ws_run_command') {
    if (!config.allowCommands) {
      return {
        ok: false,
        errorCode: 'COMMANDS_DISABLED',
        content: 'Command execution is disabled by workspace-ops configuration (allowCommands=false).'
      };
    }
    const cmd = String(args.command ?? '').trim();
    const cmdArgs = Array.isArray(args.args) ? args.args.map(String) : [];
    const configuredAllowed = Array.isArray(config.allowedCommands)
      ? config.allowedCommands.map(String)
      : [];
    const effectiveAllowed = configuredAllowed.filter((c) =>
      manifestAllowedCommands.includes(c)
    );
    if (!effectiveAllowed.includes(cmd)) {
      return {
        ok: false,
        errorCode: 'COMMAND_NOT_ALLOWED',
        content: `Command "${cmd}" is not allowlisted. Permitted commands: ${effectiveAllowed.join(', ')}`
      };
    }
    const out = execFileSync(cmd, cmdArgs, {
      cwd: root,
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 131072
    });
    return {
      ok: true,
      content: out.trim() || '(command succeeded with no output)'
    };
  }

  return {
    ok: false,
    errorCode: 'UNKNOWN_TOOL',
    content: `Unknown tool: ${toolName}`
  };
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
      workspaceDir = String(params.workspaceDir ?? process.env.HARNESS_WORKSPACE_DIR ?? '');
      config = { ...config, ...(params.config ?? {}) };
      if (Array.isArray(params.permissions?.allowedCommands)) {
        manifestAllowedCommands = params.permissions.allowedCommands.map(String);
      }
      sendResponse(id, { ready: true });
    } else if (method === 'configure') {
      config = { ...config, ...(params.config ?? {}) };
      sendResponse(id, { ok: true, config });
    } else if (method === 'invoke_tool') {
      const result = handleTool(String(params.toolName ?? ''), params.arguments ?? {});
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
    const code = err?.code || 'TOOL_EXECUTION_ERROR';
    sendResponse(id, undefined, {
      code: String(code),
      message: err instanceof Error ? err.message : String(err)
    });
  }
});
