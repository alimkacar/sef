import { parseJsonObject } from './shared/ndjson.js';
import type { Exit, ProcGroup, Proc } from './shared/process.js';

type Msg = Record<string, any>;

export class RpcError extends Error {}
export class ServerExit extends Error {
  constructor(readonly exit: Exit) {
    super('app-server kapandı');
  }
}

/** Sunucudan gelen istekler için ret yanıtları. */
const REFUSALS: Record<string, unknown> = {
  'item/commandExecution/requestApproval': { decision: 'decline' },
  'item/fileChange/requestApproval': { decision: 'decline' },
  execCommandApproval: { decision: 'denied' },
  applyPatchApproval: { decision: 'denied' },
  'item/permissions/requestApproval': { permissions: {}, scope: 'turn' },
  'mcpServer/elicitation/request': { action: 'decline' },
  'item/tool/requestUserInput': { answers: {} },
  'item/tool/call': { success: false, contentItems: [] },
};

/** `codex app-server` üzerinde satır bazlı JSON-RPC. Olaylar threadId ile ayrılır. */
export class CodexServer {
  readonly threads = new Map<string, (method: string, params: Msg) => void>();
  /** Bu süreçte açık thread'ler (resume gerekmez). */
  readonly loaded = new Set<string>();
  private readonly proc: Proc;
  private readonly pending = new Map<number, { resolve: (r: any) => void; reject: (e: Error) => void }>();
  private readonly exitListeners = new Set<(exit: Exit) => void>();
  private exit: Exit | undefined;
  private nextId = 0;

  constructor(
    private readonly group: ProcGroup,
    command: string[],
    args: string[],
    private readonly onRateLimits: (limits: Msg) => void,
  ) {
    this.proc = group.start(command, ['app-server', ...args], (line) => this.receive(line));
    void this.proc.exited.then((exit) => {
      this.exit = exit;
      this.pending.forEach((p) => p.reject(new ServerExit(exit)));
      this.pending.clear();
      [...this.exitListeners].forEach((fn) => fn(exit));
    });
  }

  onExit(fn: (exit: Exit) => void): () => void {
    this.exitListeners.add(fn);
    return () => this.exitListeners.delete(fn);
  }

  request(method: string, params: unknown, timeoutMs?: number): Promise<any> {
    if (this.exit) return Promise.reject(new ServerExit(this.exit));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              this.pending.delete(id);
              reject(new RpcError(`${method} yanıt vermedi`));
            }, timeoutMs).unref();
      this.pending.set(id, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.proc.write({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.proc.write({ method, params });
  }

  async kill(): Promise<void> {
    await this.proc.kill(this.group.graceMs);
  }

  private receive(line: string): void {
    const msg = parseJsonObject(line);
    if (!msg) return;
    const { id, method, params } = msg;
    if (typeof method !== 'string') {
      const waiting = this.pending.get(id);
      if (!waiting) return;
      this.pending.delete(id);
      if (msg['error']) waiting.reject(new RpcError(String(msg['error'].message)));
      else waiting.resolve(msg['result'] ?? {});
    } else if (id !== undefined) {
      const result = REFUSALS[method];
      this.proc.write(result ? { id, result } : { id, error: { code: -32601, message: 'desteklenmiyor' } });
    } else if (method === 'account/rateLimits/updated') {
      this.onRateLimits(params?.rateLimits);
    } else {
      this.threads.get(params?.threadId)?.(method, params);
    }
  }
}
