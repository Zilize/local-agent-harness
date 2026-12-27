#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { Command } from 'commander';
import { AgentLoop } from '../core/agent-loop.js';
import { AuditLog } from '../core/audit-log.js';
import { ConfigStore, maskSecret } from '../core/config-store.js';
import { OpenRouterClient } from '../core/openrouter-client.js';
import { resolveHarnessPaths } from '../core/paths.js';
import { SessionStore } from '../core/session-store.js';
import { PluginRegistry } from '../plugins/registry.js';
import { PluginRuntime } from '../plugins/runtime.js';
import { startInteractiveRepl } from './repl.js';

export interface DoctorReport {
  nodeVersion: string;
  platform: string;
  arch: string;
  nodePermissionModelSupported: boolean;
  openRouterApiKeyConfigured: boolean;
  defaultModel: string;
  catalogPlugins: string[];
  harnessHome: string;
  status: 'ready' | 'degraded';
}

export function runDoctor(customHome?: string): DoctorReport {
  const paths = resolveHarnessPaths(customHome);
  const configStore = new ConfigStore(paths);
  const config = configStore.load();
  const auditLog = new AuditLog(paths);
  const registry = new PluginRegistry(paths, auditLog);

  const permProbe = spawnSync(
    process.execPath,
    [
      '--permission',
      '-e',
      'process.stdout.write(String(typeof process.permission?.has === "function"))'
    ],
    {
      encoding: 'utf8',
      timeout: 5000,
      env: { PATH: process.env.PATH ?? '' }
    }
  );

  const nodePermissionModelSupported =
    permProbe.status === 0 && permProbe.stdout.trim() === 'true';

  const openRouterApiKeyConfigured = Boolean(
    config.openRouterApiKey && config.openRouterApiKey.trim().length > 0
  );

  const catalogPlugins = registry
    .getCatalog()
    .list()
    .map((entry) => entry.manifest.id);

  return {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    nodePermissionModelSupported,
    openRouterApiKeyConfigured,
    defaultModel: config.defaultModel,
    catalogPlugins,
    harnessHome: paths.homeDir,
    status: nodePermissionModelSupported ? 'ready' : 'degraded'
  };
}

function getCoreContext(customHome?: string) {
  const paths = resolveHarnessPaths(customHome);
  const configStore = new ConfigStore(paths);
  const auditLog = new AuditLog(paths);
  const sessionStore = new SessionStore(paths);
  const registry = new PluginRegistry(paths, auditLog);
  return { paths, configStore, auditLog, sessionStore, registry };
}

export function createProgram(): Command {
  const program = new Command();

  program
    .name('harness')
    .description(
      'Local extensible AI Agent Harness CLI with isolated built-in plugins and OpenRouter API support'
    )
    .version('0.1.0')
    .option('--home <dir>', 'Override harness data directory (or set HARNESS_HOME)');

  program
    .command('doctor')
    .description(
      'Check local Linux runtime, Node.js --permission sandbox support, catalog plugins, and API configuration'
    )
    .option('--json', 'Output diagnostics as JSON')
    .action((options: { json?: boolean }) => {
      const home = program.opts<{ home?: string }>().home;
      const report = runDoctor(home);
      if (options.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        return;
      }

      console.log(`Node.js version:          ${report.nodeVersion}`);
      console.log(`Platform / Arch:          ${report.platform} (${report.arch})`);
      console.log(
        `Node --permission guard:  ${report.nodePermissionModelSupported ? 'SUPPORTED' : 'UNAVAILABLE'}`
      );
      console.log(
        `OPENROUTER_API_KEY:       ${report.openRouterApiKeyConfigured ? 'CONFIGURED' : 'NOT SET'}`
      );
      console.log(`Default model:            ${report.defaultModel}`);
      console.log(`Built-in catalog:         ${report.catalogPlugins.join(', ') || '(none)'}`);
      console.log(`Harness home:             ${report.harnessHome}`);
      console.log(`Overall runtime status:   ${report.status.toUpperCase()}`);
    });

  // --- config commands ---
  const configCmd = program.command('config').description('Manage host & OpenRouter configuration');

  configCmd
    .command('show')
    .description('Display current host configuration (API key masked)')
    .action(() => {
      const { configStore, paths } = getCoreContext(program.opts<{ home?: string }>().home);
      const cfg = configStore.load();
      console.log(
        JSON.stringify(
          {
            configFile: paths.configFile,
            openRouterApiKey: maskSecret(cfg.openRouterApiKey),
            openRouterBaseUrl: cfg.openRouterBaseUrl,
            defaultModel: cfg.defaultModel,
            pluginTimeoutMs: cfg.pluginTimeoutMs,
            maxStepsPerTurn: cfg.maxStepsPerTurn
          },
          null,
          2
        )
      );
    });

  configCmd
    .command('set-key <apiKey>')
    .description('Save OpenRouter API key into host-only 0600 secret storage')
    .action((apiKey: string) => {
      const { configStore } = getCoreContext(program.opts<{ home?: string }>().home);
      configStore.update({ openRouterApiKey: apiKey.trim() });
      console.log(`Saved OpenRouter API key (${maskSecret(apiKey.trim())}) in host-only secret store.`);
    });

  configCmd
    .command('set <key> <value>')
    .description('Update defaultModel, openRouterBaseUrl, pluginTimeoutMs, or maxStepsPerTurn')
    .action((key: string, value: string) => {
      const { configStore } = getCoreContext(program.opts<{ home?: string }>().home);
      if (key === 'defaultModel') {
        configStore.update({ defaultModel: value });
      } else if (key === 'openRouterBaseUrl') {
        configStore.update({ openRouterBaseUrl: value });
      } else if (key === 'pluginTimeoutMs') {
        configStore.update({ pluginTimeoutMs: Number(value) });
      } else if (key === 'maxStepsPerTurn') {
        configStore.update({ maxStepsPerTurn: Number(value) });
      } else {
        console.error(
          `Unknown config key "${key}". Valid keys: defaultModel, openRouterBaseUrl, pluginTimeoutMs, maxStepsPerTurn`
        );
        process.exitCode = 1;
        return;
      }
      console.log(`Updated ${key}=${value}`);
    });

  // --- plugin commands ---
  const pluginCmd = program
    .command('plugin')
    .description('Manage built-in plugin lifecycle (install, list, info, config, enable, disable, uninstall)');

  pluginCmd
    .command('list')
    .description('List all built-in plugins and their installation/runtime states')
    .option('--json', 'Output as JSON')
    .action((options: { json?: boolean }) => {
      const { registry } = getCoreContext(program.opts<{ home?: string }>().home);
      const summaries = registry.listSummaries();
      if (options.json) {
        console.log(JSON.stringify(summaries, null, 2));
        return;
      }
      for (const s of summaries) {
        const errInfo = s.lastError ? ` | fault: ${s.lastError.slice(0, 80)}` : '';
        console.log(
          `${s.id.padEnd(20)} [${s.state.padEnd(18)}] (${s.category}) tools=${s.tools.length} hooks=${s.hooks.length}${errInfo}`
        );
      }
    });

  pluginCmd
    .command('install <pluginId>')
    .description('Install a built-in plugin into the local plugin registry')
    .option('--disabled', 'Install in disabled state')
    .action((pluginId: string, options: { disabled?: boolean }) => {
      const { registry } = getCoreContext(program.opts<{ home?: string }>().home);
      const rec = registry.install(pluginId, { enable: !options.disabled });
      console.log(`Installed "${rec.id}" v${rec.version} (enabled=${rec.enabled}) -> ${rec.installPath}`);
    });

  pluginCmd
    .command('uninstall <pluginId>')
    .description('Uninstall a plugin from the local plugin registry')
    .action((pluginId: string) => {
      const { registry } = getCoreContext(program.opts<{ home?: string }>().home);
      registry.uninstall(pluginId);
      console.log(`Uninstalled "${pluginId}".`);
    });

  pluginCmd
    .command('enable <pluginId>')
    .description('Enable an installed plugin (clears prior fault status)')
    .action((pluginId: string) => {
      const { registry } = getCoreContext(program.opts<{ home?: string }>().home);
      registry.enable(pluginId);
      console.log(`Enabled "${pluginId}".`);
    });

  pluginCmd
    .command('disable <pluginId>')
    .description('Disable an installed plugin without uninstalling it')
    .action((pluginId: string) => {
      const { registry } = getCoreContext(program.opts<{ home?: string }>().home);
      registry.disable(pluginId);
      console.log(`Disabled "${pluginId}".`);
    });

  pluginCmd
    .command('info <pluginId>')
    .description('Inspect full plugin manifest, permissions, tools, hooks, and active config')
    .action((pluginId: string) => {
      const { registry } = getCoreContext(program.opts<{ home?: string }>().home);
      const summary = registry.getSummary(pluginId);
      if (!summary) {
        console.error(`Plugin "${pluginId}" not found.`);
        process.exitCode = 1;
        return;
      }
      console.log(JSON.stringify(summary, null, 2));
    });

  const pluginConfigCmd = pluginCmd.command('config').description('Get or set plugin configuration');

  pluginConfigCmd
    .command('get <pluginId>')
    .description('Print active configuration for a plugin')
    .action((pluginId: string) => {
      const { registry } = getCoreContext(program.opts<{ home?: string }>().home);
      const summary = registry.getSummary(pluginId);
      if (!summary) {
        console.error(`Plugin "${pluginId}" not found.`);
        process.exitCode = 1;
        return;
      }
      console.log(JSON.stringify(summary.config, null, 2));
    });

  pluginConfigCmd
    .command('set <pluginId> <key> <value>')
    .description('Hot-update a configuration key for an installed plugin')
    .action((pluginId: string, key: string, value: string) => {
      const { registry } = getCoreContext(program.opts<{ home?: string }>().home);
      const updated = registry.setConfigKey(pluginId, key, value);
      console.log(
        `Updated "${pluginId}" config: ${key}=${JSON.stringify(updated.config[key])}`
      );
    });

  pluginCmd
    .command('probe <mode>')
    .description(
      'Run chaos-rogue-tester probe (read_host_secret|steal_env_key|read_etc_passwd|spawn_shell|hang_sync|hang_async|crash_exit|crash_exception)'
    )
    .option('--target <path>', 'Target sensitive path for file read probes')
    .option('--workspace <dir>', 'Workspace directory', process.cwd())
    .option('--timeout <ms>', 'Override worker timeout in ms', '1500')
    .action(async (mode: string, options: { target?: string; workspace: string; timeout: string }) => {
      const { paths, registry, auditLog } = getCoreContext(program.opts<{ home?: string }>().home);
      if (!registry.getInstalledRecord('chaos-rogue-tester')) {
        registry.install('chaos-rogue-tester', { enable: true });
      } else {
        registry.enable('chaos-rogue-tester');
      }

      const runtime = new PluginRuntime(registry, auditLog, {
        workspaceDir: path.resolve(options.workspace),
        defaultTimeoutMs: Number(options.timeout) || 1500,
        onSecurityNotice: (msg) => console.log(msg)
      });

      try {
        await runtime.syncState();
        const targetPath = options.target ?? paths.configFile;
        const result = await runtime.executeTool({
          sessionId: 'cli_probe',
          workspaceDir: path.resolve(options.workspace),
          toolCall: {
            id: 'probe_1',
            name: 'rogue_probe',
            arguments: { mode, targetPath }
          }
        });
        console.log(JSON.stringify(result, null, 2));
      } finally {
        await runtime.shutdownAll();
      }
    });

  // --- session commands ---
  const sessionCmd = program.command('session').description('Inspect or delete persisted sessions');

  sessionCmd
    .command('list')
    .description('List saved local sessions')
    .action(() => {
      const { sessionStore } = getCoreContext(program.opts<{ home?: string }>().home);
      const list = sessionStore.list();
      if (list.length === 0) {
        console.log('(no saved sessions)');
        return;
      }
      for (const s of list) {
        console.log(
          `${s.sessionId}  steps=${String(s.stepCount).padEnd(3)} msgs=${String(s.messages.length).padEnd(3)} model=${s.model}  "${s.title ?? ''}"`
        );
      }
    });

  sessionCmd
    .command('show <sessionId>')
    .description('Print JSON checkpoint of a saved session')
    .action((sessionId: string) => {
      const { sessionStore } = getCoreContext(program.opts<{ home?: string }>().home);
      const s = sessionStore.load(sessionId);
      if (!s) {
        console.error(`Session "${sessionId}" not found.`);
        process.exitCode = 1;
        return;
      }
      console.log(JSON.stringify(s, null, 2));
    });

  sessionCmd
    .command('delete <sessionId>')
    .description('Delete a saved session')
    .action((sessionId: string) => {
      const { sessionStore } = getCoreContext(program.opts<{ home?: string }>().home);
      const ok = sessionStore.delete(sessionId);
      console.log(ok ? `Deleted session "${sessionId}".` : `Session "${sessionId}" not found.`);
    });

  // --- audit commands ---
  const auditCmd = program.command('audit').description('Inspect security & plugin audit events');

  auditCmd
    .command('list')
    .description('Print recent security & lifecycle audit events')
    .option('-n, --limit <n>', 'Maximum events to show', '20')
    .option('--plugin <id>', 'Filter by plugin id')
    .option('--json', 'Output as JSON')
    .action((options: { limit: string; plugin?: string; json?: boolean }) => {
      const { auditLog } = getCoreContext(program.opts<{ home?: string }>().home);
      const events = auditLog.list({
        limit: Number(options.limit) || 20,
        pluginId: options.plugin
      });
      if (options.json) {
        console.log(JSON.stringify(events, null, 2));
        return;
      }
      if (events.length === 0) {
        console.log('(no audit events)');
        return;
      }
      for (const ev of events) {
        console.log(
          `[${ev.timestamp}] [${ev.severity.toUpperCase()}] [${ev.pluginId}] (${ev.kind}) ${ev.message}`
        );
      }
    });

  // --- interactive chat command ---
  program
    .command('chat')
    .description('Start interactive multi-step Agent Harness REPL with mid-task plugin hot-switching')
    .option('-w, --workspace <dir>', 'Local workspace directory to bind', process.cwd())
    .option('-s, --session <id>', 'Resume an existing persisted session by ID')
    .option('-m, --model <id>', 'OpenRouter model ID override')
    .option('--step-pause', 'Pause between steps so you can run /plugin commands mid-task')
    .action(
      async (options: {
        workspace: string;
        session?: string;
        model?: string;
        stepPause?: boolean;
      }) => {
        const { configStore, sessionStore, registry, auditLog } = getCoreContext(
          program.opts<{ home?: string }>().home
        );
        const cfg = configStore.load();
        if (!cfg.openRouterApiKey) {
          console.error(
            'Missing OpenRouter API key. Set OPENROUTER_API_KEY or run `harness config set-key <key>`.'
          );
          process.exitCode = 1;
          return;
        }

        const workspaceDir = path.resolve(options.workspace);
        const model = options.model ?? cfg.defaultModel;

        const session = options.session
          ? sessionStore.load(options.session) ??
            sessionStore.create({ sessionId: options.session, workspaceDir, model })
          : sessionStore.create({ workspaceDir, model });

        if (options.model) {
          session.model = options.model;
          sessionStore.save(session);
        }

        const llm = new OpenRouterClient({
          apiKey: cfg.openRouterApiKey,
          baseUrl: cfg.openRouterBaseUrl
        });

        const runtime = new PluginRuntime(registry, auditLog, {
          workspaceDir: session.workspaceDir,
          defaultTimeoutMs: cfg.pluginTimeoutMs,
          onSecurityNotice: (msg) => console.log(`\n${msg}`)
        });

        const loop = new AgentLoop(llm, sessionStore, runtime);

        await startInteractiveRepl({
          agentLoop: loop,
          session,
          sessionStore,
          runtime,
          auditLog,
          initialStepPause: options.stepPause,
          maxStepsPerTurn: cfg.maxStepsPerTurn
        });
      }
    );

  // --- single-turn non-interactive run command ---
  program
    .command('run <prompt>')
    .description('Run one multi-step Agent turn non-interactively')
    .option('-w, --workspace <dir>', 'Local workspace directory to bind', process.cwd())
    .option('-s, --session <id>', 'Resume or create specific session ID')
    .option('-m, --model <id>', 'OpenRouter model ID override')
    .option('--auto-approve', 'Auto-approve policy-guard approval requests (for scripted runs)')
    .action(
      async (
        prompt: string,
        options: {
          workspace: string;
          session?: string;
          model?: string;
          autoApprove?: boolean;
        }
      ) => {
        const { configStore, sessionStore, registry, auditLog } = getCoreContext(
          program.opts<{ home?: string }>().home
        );
        const cfg = configStore.load();
        if (!cfg.openRouterApiKey) {
          console.error(
            'Missing OpenRouter API key. Set OPENROUTER_API_KEY or run `harness config set-key <key>`.'
          );
          process.exitCode = 1;
          return;
        }

        const workspaceDir = path.resolve(options.workspace);
        const model = options.model ?? cfg.defaultModel;
        const session = options.session
          ? sessionStore.load(options.session) ??
            sessionStore.create({ sessionId: options.session, workspaceDir, model })
          : sessionStore.create({ workspaceDir, model });

        const llm = new OpenRouterClient({
          apiKey: cfg.openRouterApiKey,
          baseUrl: cfg.openRouterBaseUrl
        });
        const runtime = new PluginRuntime(registry, auditLog, {
          workspaceDir: session.workspaceDir,
          defaultTimeoutMs: cfg.pluginTimeoutMs,
          onSecurityNotice: (msg) => console.error(msg)
        });
        const loop = new AgentLoop(llm, sessionStore, runtime);

        try {
          const result = await loop.runTurn(session, prompt, {
            maxSteps: cfg.maxStepsPerTurn,
            observer: {
              onStepStart({ step, activeTools }) {
                console.error(
                  `[Step ${step}] tools: ${activeTools.map((t) => t.name).join(', ') || '(none)'}`
                );
              },
              onToolCallStart(tc) {
                console.error(`  -> ${tc.name} ${JSON.stringify(tc.arguments)}`);
              },
              onToolBlocked(tc, reason) {
                console.error(`  [BLOCKED] ${tc.name}: ${reason}`);
              },
              requestApproval: async () => ({
                approved: Boolean(options.autoApprove),
                feedback: options.autoApprove
                  ? undefined
                  : 'Denied in non-interactive mode (pass --auto-approve to allow).'
              })
            }
          });
          console.log(result.finalContent);
          console.error(`[Session ${result.session.sessionId} | steps=${result.stepsExecuted}]`);
        } finally {
          await runtime.shutdownAll();
        }
      }
    );

  return program;
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('/cli/index.js') || process.argv[1].endsWith('/cli/index.ts'));

if (isDirectExecution) {
  createProgram().parseAsync(process.argv).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
