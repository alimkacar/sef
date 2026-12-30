import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LineSplitter } from './ndjson.js';

export interface Exit {
  code: number | null;
  /** spawn hatası kodu (ör. ENOENT). */
  error?: string;
  /** stderr'in son kısmı; olduğu gibi olaylara konmaz. */
  stderr: string;
}

export interface SpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  onLine: (line: string) => void;
}

/** Shell'siz alt süreç: satır akışı, sınırlı stderr ve kademeli kapatma. */
export class Proc {
  readonly exited: Promise<Exit>;
  private child: ChildProcess | undefined;
  private settled = false;
  private stderr = '';
  private timers: NodeJS.Timeout[] = [];

  constructor(command: string[], args: string[], options: SpawnOptions) {
    this.exited = new Promise<Exit>((resolve) => {
      const finish = (code: number | null, error?: string) => {
        if (this.settled) return;
        this.settled = true;
        this.timers.forEach(clearTimeout);
        resolve({ code, stderr: this.stderr, ...(error ? { error } : {}) });
      };
      const [file = '', ...prefix] = command;
      try {
        const child = spawn(file, [...prefix, ...args], { cwd: options.cwd, env: options.env, shell: false, stdio: 'pipe' });
        this.child = child;
        const out = new LineSplitter();
        child.stdout.on('data', (d: Buffer) => out.push(d).forEach(options.onLine));
        child.stdout.on('end', () => out.end().forEach(options.onLine));
        child.stderr.on('data', (d: Buffer) => (this.stderr = (this.stderr + d.toString()).slice(-4000)));
        // Süreç ölürken yazmak EPIPE üretir; sonucu çıkış olayı belirler.
        child.stdin.on('error', () => {});
        child.on('error', (e: NodeJS.ErrnoException) => finish(null, e.code ?? 'SPAWN'));
        child.on('close', (code) => finish(code));
        // Torun süreç boruları açık tutarsa 'close' gelmez.
        child.on('exit', (code) => {
          this.later(500, () => {
            child.stdout.destroy();
            child.stderr.destroy();
            finish(code);
          });
        });
      } catch (e) {
        finish(null, (e as NodeJS.ErrnoException).code ?? 'SPAWN');
      }
    });
  }

  get alive(): boolean {
    return !this.settled && this.child?.exitCode === null && this.child.signalCode === null;
  }

  write(message: unknown): void {
    if (this.alive) this.child!.stdin!.write(JSON.stringify(message) + '\n');
  }

  end(): void {
    this.child?.stdin?.end();
  }

  /** SIGTERM, graceMs sonra SIGKILL. */
  kill(graceMs: number): Promise<Exit> {
    if (!this.settled) {
      this.child?.kill('SIGTERM');
      this.later(graceMs, () => this.child?.kill('SIGKILL'));
    }
    return this.exited;
  }

  /** İptal: protokol isteği, graceMs sonra SIGTERM, graceMs sonra SIGKILL. */
  cancel(graceMs: number, protocol?: () => void): void {
    protocol?.();
    this.end();
    if (!this.settled) this.later(graceMs, () => void this.kill(graceMs));
  }

  private later(ms: number, fn: () => void): void {
    this.timers.push(setTimeout(fn, ms).unref());
  }
}

/** Bir sağlayıcının bütün alt süreçleri ve boş çalışma dizini. */
export class ProcGroup {
  disposed = false;
  private readonly procs = new Set<Proc>();
  private dir: string | undefined;

  constructor(
    private readonly name: string,
    private readonly env: NodeJS.ProcessEnv,
    readonly graceMs: number,
  ) {}

  get cwd(): string {
    return (this.dir ??= mkdtempSync(join(tmpdir(), `sef-${this.name}-`)));
  }

  start(command: string[], args: string[], onLine: (line: string) => void, cwd = this.cwd): Proc {
    if (this.disposed) throw new Error('disposed');
    const proc = new Proc(command, args, { cwd, env: this.env, onLine });
    this.procs.add(proc);
    void proc.exited.then(() => this.procs.delete(proc));
    return proc;
  }

  /** Model çağrısı olmayan kısa komutlar (giriş/kota denetimi). */
  async exec(command: string[], args: string[], timeoutMs = 15_000): Promise<Exit & { stdout: string }> {
    let stdout = '';
    const proc = this.start(command, args, (line) => (stdout += line + '\n'));
    proc.end();
    const timer = setTimeout(() => void proc.kill(this.graceMs), timeoutMs).unref();
    const exit = await proc.exited;
    clearTimeout(timer);
    return { ...exit, stdout };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.procs].map((p) => p.kill(this.graceMs)));
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
    this.dir = undefined;
  }
}

/** process.env + ek değerler; ücretli API anahtarları alt sürece geçmez. */
export function childEnv(extra: Record<string, string> | undefined, strip: string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const key of strip) delete env[key];
  return env;
}
