import type { Proc } from './process.js';

export interface Pooled { proc: Proc; /** Aynı bayraklarla açılmış süreçler aynı anahtarı taşır. */ key: string; timer?: NodeJS.Timeout }

/** Boşta bekleyen süreçler: oturum kimliğiyle (takip sorusu) ya da kimliksiz tek yedek (yeni oturum). */
export class Pool<S extends Pooled> {
  private readonly idle = new Map<string, S>();
  constructor(private readonly graceMs: number, private readonly ttlMs: number) {}

  /** Uygun süreci havuzdan çıkarıp verir; bayrakları uymayan kapatılır. */
  take(key: string, id = ''): S | undefined {
    const session = this.idle.get(id);
    if (!session) return undefined;
    this.remove(session);
    if (session.key === key && session.proc.alive) return session;
    void session.proc.kill(this.graceMs);
    return undefined;
  }

  has(key: string, id = ''): boolean {
    const session = this.idle.get(id);
    return session?.key === key && session.proc.alive;
  }

  park(session: S, id = ''): void {
    if (!session.proc.alive) return;
    this.close(id);
    this.idle.set(id, session);
    session.timer = setTimeout(() => this.close(id), this.ttlMs).unref();
  }

  remove(session: S): void {
    clearTimeout(session.timer);
    for (const [id, s] of this.idle) if (s === session) this.idle.delete(id);
  }

  /** keep dışındaki oturum süreçlerini kapatır; yedek kalır. */
  release(keep: readonly string[]): void {
    for (const id of [...this.idle.keys()]) if (id && !keep.includes(id)) this.close(id);
  }

  clear(): void {
    this.idle.forEach((s) => clearTimeout(s.timer));
    this.idle.clear();
  }

  private close(id: string): void {
    const session = this.idle.get(id);
    if (!session) return;
    this.remove(session);
    void session.proc.kill(this.graceMs);
  }
}
