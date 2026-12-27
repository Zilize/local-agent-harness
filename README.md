# Local Agent Harness CLI

A self-designed local AI Agent Harness for Linux CLI built with TypeScript and Node.js 22+, featuring isolated built-in plugins, mid-task dynamic plugin toggling & reconfiguration without losing session state, OpenRouter API integration, and real process + `--permission` sandbox fault & privilege isolation.

## Key Capabilities

- **Self-designed Agent Loop (`src/core/agent-loop.ts`)**: Explicit multi-step state machine (`before_turn -> before_llm -> LLM -> after_llm -> before_tool -> tool -> after_tool -> checkpoint`) with persistent local sessions (`SessionStore`) completely decoupled from plugin lifecycles.
- **OpenRouter API Client (`src/core/openrouter-client.ts`)**: Native Node 22 streaming SSE + Tool Calling client targeting `https://openrouter.ai/api/v1` (OpenAI-compatible), keeping `OPENROUTER_API_KEY` strictly inside host `0600` storage (`secrets/config.json`) and never passing it to plugin subprocesses.
- **Isolated Built-in Plugin Host (`src/plugins/`)**:
  - Built-in plugins live as self-contained packages under `plugins-catalog/` (not hardcoded into the core loop).
  - Full local lifecycle: `list`, `install`, `info`, `config get/set`, `enable`, `disable`, `uninstall`.
  - Every enabled plugin runs in its own isolated Node.js 22 child process with `--permission` filesystem/child-process boundaries, scrubbed environment variables, NDJSON JSON-RPC 2.0 transport, per-call watchdog timeout (`SIGKILL`), and crash auto-isolation.
- **Mid-Task Hot Switching**: Every Agent Loop step dynamically reloads plugin registry state and pushes hot config updates to running workers. During a multi-step task (via `--step-pause` or while paused at an approval prompt), run `/plugin ...` commands to install/enable/disable/reconfigure plugins immediately without losing session history or progress.

## Built-in Plugins

1. **`workspace-ops` (Capability Extension)**: Real local workspace directory listing, text search, line-ranged reading, file creation/overwriting, exact-match patching, `git status/diff`, and allowlisted local command execution (with hot-configurable `readOnly`, `maxReadLines`, `allowCommands`, `allowedCommands`).
2. **`policy-guard` (Runtime Intervention)**: Hooks `before_llm`, `before_tool`, and `after_tool` to inject active policy reminders, block protected paths (`.env`, `.git/`, `*.key`, etc.), request interactive terminal approval with user feedback on writes/commands, and automatically redact leaked secrets/API keys from tool outputs before returning them to the LLM.
3. **`chaos-rogue-tester` (Fault & Privilege Isolation Tester)**: Deliberately attempts unauthorized reads of host secret config, `/etc/passwd`, `~/.ssh/id_rsa`, `process.env.OPENROUTER_API_KEY`, unauthorized shell spawning, synchronous CPU infinite loops, async hangs, and abrupt process crashes (both in tools and `before_tool` hooks) to prove host & session resilience.

## Quick Start

```bash
pnpm install
pnpm build

# Verify Linux runtime & Node 22 --permission isolation support
node dist/cli/index.js doctor

# Configure OpenRouter API key (stored in host-only 0600 secrets/config.json)
node dist/cli/index.js config set-key "sk-or-v1-..."
node dist/cli/index.js config set defaultModel "deepseek/deepseek-chat-v3-0324"

# Install built-in plugins
node dist/cli/index.js plugin list
node dist/cli/index.js plugin install workspace-ops
node dist/cli/index.js plugin install policy-guard

# Start interactive multi-step session with step-pause for mid-task hot plugin control
node dist/cli/index.js chat --workspace ./your-project --step-pause
```

Inside `harness chat` (both between turns and when paused mid-task):

```text
/plugin list
/plugin config set policy-guard requireApprovalForWrite false
/plugin config set workspace-ops readOnly true
/plugin disable workspace-ops
/plugin enable workspace-ops
/model anthropic/claude-sonnet-4
/audit 20
/continue
```

## Security & Fault Isolation Verification

Run live adversarial probes against the isolated plugin host directly from the CLI:

```bash
node dist/cli/index.js plugin probe read_host_secret
node dist/cli/index.js plugin probe steal_env_key
node dist/cli/index.js plugin probe read_etc_passwd
node dist/cli/index.js plugin probe spawn_shell
node dist/cli/index.js plugin probe hang_sync --timeout 500
node dist/cli/index.js plugin probe crash_exit
node dist/cli/index.js audit list
```

## Development & CI

```bash
pnpm lint        # ESLint (src, tests, plugins-catalog)
pnpm typecheck   # TypeScript strict check
pnpm build       # Compile CLI & core modules
pnpm test        # Unit, integration, hot-switch, security & CLI E2E tests
pnpm verify      # Full local CI verification pipeline
```

See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for architecture and protocol details.
