# Local Agent Harness CLI

A self-designed local AI Agent Harness for Linux CLI built with TypeScript and Node.js 22+, featuring isolated built-in plugins, mid-task hot plugin switching/reconfiguration, OpenRouter API integration, and process-level fault & privilege isolation.

## Requirements

- Linux (x64 / arm64)
- Node.js `>= 22.13.0` (uses native `--permission` runtime sandbox for plugin worker isolation)
- `pnpm`

## Quick Start

```bash
pnpm install
pnpm build
node dist/cli/index.js doctor
```

Configure OpenRouter API access via environment variables (never exposed to plugin subprocesses):

```bash
export OPENROUTER_API_KEY="sk-or-v1-..."
export OPENROUTER_MODEL="deepseek/deepseek-chat-v3-0324"
```

## Development & Verification

```bash
pnpm lint        # ESLint
pnpm typecheck   # TypeScript strict check
pnpm build       # Compile CLI & core modules
pnpm test        # Unit, integration & sandbox isolation tests
pnpm verify      # Full local verification pipeline
```

## Architecture

See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for the Agent Loop design, JSON-RPC plugin protocol, security isolation boundaries, and milestone plan.
