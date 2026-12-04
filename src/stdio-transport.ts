import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { killProcessTree } from './process-monitor.js';

export interface StdioExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** True when stop() asked the child to go away (sleep/shutdown) rather than a crash. */
  intentional: boolean;
}

export interface StdioTransportOptions {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  log: (level: string, message: string) => void;
  onMessage: (message: unknown) => void;
  onExit: (info: StdioExitInfo) => void;
  onError: (error: Error) => void;
}

/**
 * Owns exactly one spawned stdio child: spawning, line-framed JSON I/O, stderr
 * logging and deliberate termination. It knows nothing about MCP or the database,
 * which keeps the proxy's request routing separate from process plumbing.
 */
export class StdioTransport {
  readonly child: ChildProcessWithoutNullStreams;

  private intentionalStop = false;
  private exited = false;
  private stdoutBuffer = '';

  constructor(private readonly options: StdioTransportOptions) {
    this.child = this.start();
  }

  get pid(): number | null {
    return this.child.pid ?? null;
  }

  get isExited(): boolean {
    return this.exited;
  }

  get stoppedOnPurpose(): boolean {
    return this.intentionalStop;
  }

  write(message: unknown): void {
    if (this.exited || !this.child.stdin.writable) {
      throw new Error('MCP child process stdin is not writable');
    }
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  /** Terminates the whole process tree on purpose (idle sleep or shutdown). */
  async stop(): Promise<void> {
    if (this.exited) return;
    this.intentionalStop = true;
    const pid = this.pid;
    if (pid) {
      await killProcessTree(pid);
      return;
    }
    try {
      this.child.kill();
    } catch {
      // Already gone
    }
  }

  private start(): ChildProcessWithoutNullStreams {
    const { command, args, env, log } = this.options;
    const baseName = path.basename(command).toLowerCase();
    const isDirectNode = command === process.execPath || baseName === 'node' || baseName === 'node.exe';
    const useShell = process.platform === 'win32' && !isDirectNode && !/\.exe$/i.test(command);

    log('INFO', `Spawning child: ${command} ${args.join(' ')} (shell=${String(useShell)})`);
    const spawned = spawn(command, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: useShell,
      windowsHide: true,
    });

    spawned.stdout.setEncoding('utf8');
    spawned.stdout.on('data', (chunk: string) => {
      this.stdoutBuffer += chunk;
      let idx = this.stdoutBuffer.indexOf('\n');
      while (idx !== -1) {
        const line = this.stdoutBuffer.slice(0, idx).replace(/\r$/, '').trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
        if (line.length > 0) {
          try {
            this.options.onMessage(JSON.parse(line));
          } catch (err) {
            log('WARN', `Invalid JSON from child stdout: ${String(err)} | line=${line}`);
          }
        }
        idx = this.stdoutBuffer.indexOf('\n');
      }
    });

    spawned.stderr.setEncoding('utf8');
    spawned.stderr.on('data', (chunk: string) => {
      log('STDERR', chunk.trimEnd());
    });

    spawned.stdin.on('error', (err) => {
      log('WARN', `Child stdin error: ${err.message}`);
    });

    spawned.on('error', (err) => {
      this.exited = true;
      this.options.onError(err);
    });

    spawned.on('exit', (code, signal) => {
      this.exited = true;
      this.options.onExit({
        code: code ?? null,
        signal: signal ?? null,
        intentional: this.intentionalStop,
      });
    });

    return spawned;
  }
}
