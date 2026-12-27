import { ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import readline from 'node:readline';
import { JsonRpcResponseSchema } from '../shared/protocol.js';
import { PluginManifest } from '../shared/types.js';

export type PluginErrorCode =
  | 'TIMEOUT_KILLED'
  | 'PROCESS_CRASHED'
  | 'PERMISSION_DENIED'
  | 'PROTOCOL_ERROR'
  | 'PLUGIN_ERROR'
  | 'WORKER_CLOSED';

export class PluginWorkerError extends Error {
  constructor(
    public readonly code: PluginErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'PluginWorkerError';
  }
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: PluginWorkerError) => void;
  timer: NodeJS.Timeout;
  method: string;
}

export interface WorkerLaunchOptions {
  manifest: PluginManifest;
  installPath: string;
  workspaceDir: string;
  defaultTimeoutMs: number;
}

export class IsolatedPluginWorker {
  private child: ChildProcess | null = null;
  private rl: readline.Interface | null = null;
  private readonly pending = new Map<string, PendingCall>();
  private stderrBuffer = '';
  private closed = false;
  private intentionalShutdown = false;

  constructor(private readonly options: WorkerLaunchOptions) {}

  isAlive(): boolean {
    return (
      !this.closed &&
      this.child !== null &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    );
  }

  getStderrTail(): string {
    return this.stderrBuffer.trim();
  }

  start(): void {
    if (this.child) {
      return;
    }

    const { manifest, installPath, workspaceDir } = this.options;
    const entryFile = path.resolve(installPath, manifest.entry);
    const resolvedWorkspace = path.resolve(workspaceDir);

    const nodeArgs: string[] = [
      '--permission',
      `--allow-fs-read=${path.resolve(installPath)}`
    ];

    if (manifest.permissions.workspaceRead) {
      nodeArgs.push(`--allow-fs-read=${resolvedWorkspace}`);
    }
    if (manifest.permissions.workspaceWrite) {
      nodeArgs.push(`--allow-fs-write=${resolvedWorkspace}`);
    }
    if (
      manifest.permissions.allowedCommands &&
      manifest.permissions.allowedCommands.length > 0
    ) {
      nodeArgs.push('--allow-child-process');
    }

    nodeArgs.push(entryFile);

    // Strictly scrubbed environment: NEVER pass OPENROUTER_API_KEY, host paths, or real user HOME!
    const scrubbedEnv: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      LANG: process.env.LANG ?? 'C.UTF-8',
      TZ: process.env.TZ ?? 'UTC',
      HOME: path.resolve(installPath),
      HARNESS_PLUGIN_ID: manifest.id
    };

    if (manifest.permissions.workspaceRead || manifest.permissions.workspaceWrite) {
      scrubbedEnv.HARNESS_WORKSPACE_DIR = resolvedWorkspace;
    }

    const child = spawn(process.execPath, nodeArgs, {
      cwd:
        manifest.permissions.workspaceRead || manifest.permissions.workspaceWrite
          ? resolvedWorkspace
          : path.resolve(installPath),
      env: scrubbedEnv,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    this.child = child;
    this.closed = false;
    this.intentionalShutdown = false;

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      this.stderrBuffer += chunk;
      if (this.stderrBuffer.length > 4096) {
        this.stderrBuffer = this.stderrBuffer.slice(-4096);
      }
    });

    if (child.stdout) {
      this.rl = readline.createInterface({
        input: child.stdout,
        crlfDelay: Infinity
      });
      this.rl.on('line', (line) => this.handleStdoutLine(line));
    }

    child.on('error', (err) => {
      this.failAllPending(
        new PluginWorkerError(
          'PROCESS_CRASHED',
          `Plugin "${manifest.id}" worker failed to spawn/run: ${err.message}`
        )
      );
      this.closed = true;
    });

    child.on('exit', (code, signal) => {
      this.closed = true;
      this.rl?.close();
      this.rl = null;
      if (!this.intentionalShutdown) {
        const stderrTail = this.getStderrTail();
        const isPermDenied = stderrTail.includes('ERR_ACCESS_DENIED');
        this.failAllPending(
          new PluginWorkerError(
            isPermDenied ? 'PERMISSION_DENIED' : 'PROCESS_CRASHED',
            `Plugin "${manifest.id}" exited unexpectedly (code=${String(code)}, signal=${String(signal)})${
              stderrTail ? `: ${stderrTail.slice(0, 300)}` : ''
            }`,
            { exitCode: code, signal, stderr: stderrTail }
          )
        );
      }
    });
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    let rawObj: unknown;
    try {
      rawObj = JSON.parse(trimmed) as unknown;
    } catch {
      return;
    }

    const parsed = JsonRpcResponseSchema.safeParse(rawObj);
    if (!parsed.success) {
      return;
    }

    const msg = parsed.data;
    const pending = this.pending.get(msg.id);
    if (!pending) {
      return;
    }

    clearTimeout(pending.timer);
    this.pending.delete(msg.id);

    if (msg.error) {
      const errCode: PluginErrorCode =
        msg.error.code === 'ERR_ACCESS_DENIED' ||
        msg.error.code === 'PERMISSION_DENIED' ||
        msg.error.message.includes('ERR_ACCESS_DENIED')
          ? 'PERMISSION_DENIED'
          : 'PLUGIN_ERROR';
      pending.reject(
        new PluginWorkerError(errCode, msg.error.message, {
          remoteCode: msg.error.code,
          ...(msg.error.data ?? {})
        })
      );
      return;
    }

    pending.resolve(msg.result);
  }

  async call<T = unknown>(
    method: 'initialize' | 'configure' | 'invoke_tool' | 'invoke_hook' | 'health' | 'shutdown',
    params: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<T> {
    if (!this.isAlive() || !this.child?.stdin?.writable) {
      throw new PluginWorkerError(
        'WORKER_CLOSED',
        `Plugin "${this.options.manifest.id}" worker is not running.`
      );
    }

    const id = `rpc_${crypto.randomBytes(6).toString('hex')}`;
    const effectiveTimeout = timeoutMs ?? this.options.defaultTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.forceKill();
        reject(
          new PluginWorkerError(
            'TIMEOUT_KILLED',
            `Plugin "${this.options.manifest.id}" timed out on "${method}" after ${effectiveTimeout}ms and was terminated (SIGKILL).`,
            { method, timeoutMs: effectiveTimeout }
          )
        );
      }, effectiveTimeout);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        method
      });

      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params
      });

      this.child?.stdin?.write(`${payload}\n`, (err) => {
        if (err) {
          const item = this.pending.get(id);
          if (item) {
            clearTimeout(item.timer);
            this.pending.delete(id);
            reject(
              new PluginWorkerError(
                'PROCESS_CRASHED',
                `Failed writing RPC frame to plugin "${this.options.manifest.id}": ${err.message}`
              )
            );
          }
        }
      });
    });
  }

  forceKill(): void {
    this.closed = true;
    if (this.child && this.child.exitCode === null) {
      try {
        this.child.kill('SIGKILL');
      } catch {
        // Ignore already-dead child
      }
    }
    this.rl?.close();
    this.rl = null;
  }

  async shutdown(): Promise<void> {
    this.intentionalShutdown = true;
    if (!this.child) {
      return;
    }

    if (this.isAlive()) {
      try {
        await this.call('shutdown', {}, 500);
      } catch {
        // Ignore shutdown errors
      }
    }

    this.failAllPending(
      new PluginWorkerError(
        'WORKER_CLOSED',
        `Plugin "${this.options.manifest.id}" worker shut down.`
      )
    );
    this.forceKill();
    this.child = null;
  }

  private failAllPending(error: PluginWorkerError): void {
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(error);
    }
  }
}
