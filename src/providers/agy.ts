import { homedir } from 'node:os';
import { EFFORTS, type AgentEvent, type Effort, type ModelInfo, type Provider, type ProviderHealth, type ProviderRequest, type Quota, type QuotaWindow, type Usage } from '../contracts/index.js';
import { REGISTRIES, SKILL_DIRS, type Access } from './shared/access.js';
import { exited, failure, reported, type CliInfo } from './shared/errors.js';
import { parseJsonObject } from './shared/ndjson.js';
import { Pool, type Pooled } from './shared/pool.js';
import { childEnv, ProcGroup, type Exit } from './shared/process.js';
import { runStream, type Sink } from './shared/run.js';

const CLI: CliInfo = { name: 'Antigravity', login: 'agy login' };
type Msg = Record<string, any>;

/**
 * Masada dosya yazar ve komutları kendi sandbox'ında çalıştırır; sorulması gereken her şey ekransız kipte reddedilir.
 * Kaynak: antigravity.google/docs/permissions ve /docs/sandbox. Kimlik dosyaları ayrıca kapatılır.
 */
export const settingsFor = (desk: string, access: Access | undefined): string => JSON.stringify({
  enableTerminalSandbox: true,
  toolPermission: 'proceed-in-sandbox',
  permissions: {
    allow: [
      ...[desk, ...access?.write ?? []].map((d) => `write_file(${d})`),
      ...[...access?.read ?? [], ...SKILL_DIRS.map((d) => d.replace('~', homedir()))].map((d) => `read_file(${d})`),
      ...REGISTRIES.map((d) => `read_url(${d})`),
    ],
    deny: ['.ssh', '.aws', '.gnupg', '.npmrc', '.netrc', '.git-credentials', '.config/gh'].map((d) => `read_file(${homedir()}/${d})`).concat('mcp(*)'),
  },
});

export interface AgyOptions {
  access?: Access;
  command?: string[];
  env?: Record<string, string>;
  graceMs?: number;
  idleTtlMs?: number;
}

interface Session extends Pooled {
  onMessage?: ((msg: Msg) => void) | undefined;
  onExit?: ((exit: Exit) => void) | undefined;
  /** Akışa karışan düz metin uyarıları; yalnız hata sınıflandırmada kullanılır. */
  plain: string;
}
type Launch = Pick<ProviderRequest, 'model' | 'effort' | 'sessionId' | 'desk'>;
const keyOf = (req: Launch): string => JSON.stringify([req.model, req.effort, req.desk]);

export class AgyProvider implements Provider {
  readonly id = 'agy' as const;
  readonly capabilities = { resume: true, schemaInSession: false, takesFiles: true, efforts: EFFORTS.filter((e) => e !== 'max') };
  private readonly command: string[];
  private readonly group: ProcGroup;
  private readonly pool: Pool<Session>;
  private windows: QuotaWindow[] = [];
  private windowsAt = 0;
  /** `agy models` çıktısı. */
  private listing = '';
  private health: ProviderHealth | undefined;

  constructor(private readonly options: AgyOptions = {}) {
    this.command = options.command ?? ['agy'];
    this.group = new ProcGroup('agy', childEnv({ ...options.access?.env, ...options.env }, ['GEMINI_API_KEY', 'GOOGLE_API_KEY']), options.graceMs ?? 2000);
    this.pool = new Pool(this.group.graceMs, options.idleTtlMs ?? 600_000);
  }

  async probe(): Promise<ProviderHealth> {
    if (this.health) return this.health;
    let reason = 'kapatıldı';
    // İlk çağrı token yenilerken hata verebilir: bir kez yinelenir.
    for (let attempt = 0; attempt < 2 && !this.group.disposed; attempt++) {
      const result = await this.group.exec(this.command, ['models'], 30_000);
      if (result.error) return { available: false, authMode: 'unknown', reason: exited(CLI, result).message };
      if (result.code === 0) this.listing = result.stdout;
      if (result.code === 0 && /^gemini-/m.test(result.stdout)) return (this.health = { available: true, authMode: 'subscription' });
      reason = reported(CLI, result.stdout + result.stderr).message;
    }
    return { available: false, authMode: 'unknown', reason };
  }

  rules = (): readonly string[] => ['AGENTS.md', 'GEMINI.md'];

  /** Liste her düzeyi ayrı model sayar ("ad-high"); düzey --effort ile verildiğinden tek ada indirilir. */
  async models(): Promise<readonly ModelInfo[]> {
    await this.probe();
    const found = new Map<string, Effort[]>();
    for (const [, name] of this.listing.matchAll(/^([a-z][\w.-]*)\t/gm)) {
      const [, base = name!, level] = /^(.+)-(low|medium|high|xhigh|max)$/.exec(name!) ?? [];
      found.set(base, [...(found.get(base) ?? []), ...(level ? [level as Effort] : [])]);
    }
    return [...found].map(([id, levels]) => ({ id, efforts: EFFORTS.filter((e) => levels.includes(e)) }));
  }

  run(req: ProviderRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    return runStream(CLI, req, signal, (sink) => this.start(req, sink));
  }

  async quota(): Promise<Quota | null> {
    if (!this.group.disposed && Date.now() - this.windowsAt > 60_000) {
      const result = await this.group.exec(this.command, ['usage']);
      const windows = parseUsage(result.stdout);
      if (windows.length) {
        this.windows = windows;
        this.windowsAt = Date.now();
      }
    }
    return this.windows.length ? { windows: this.windows } : null;
  }

  async dispose(): Promise<void> {
    this.pool.clear();
    await this.group.dispose();
  }

  warm(req: Launch): void {
    if (this.group.disposed || this.pool.has(keyOf(req), req.sessionId)) return;
    this.pool.park(this.spawn(req), req.sessionId);
  }

  release(keep: readonly string[]): void {
    this.pool.release(keep);
  }

  private start(req: ProviderRequest, sink: Sink): () => void {
    const none = () => {};
    if (req.schema) {
      sink.finish(failure(CLI, 'unsupported', 'yapısal çıktı bayrağı yok'));
      return none;
    }
    if (this.group.disposed) {
      sink.finish({ type: 'cancelled' });
      return none;
    }
    const session = this.pool.take(keyOf(req), req.sessionId) ?? this.spawn(req);
    let sessionId: string | undefined;
    const tools = new Set<unknown>();
    // result.usage konuşma boyunca birikir; bu istek için adım kullanımları toplanır.
    let usage: Usage | undefined;
    session.plain = '';
    session.onMessage = (msg) => {
      const id: string | undefined = msg['conversation_id'] ?? msg['step_update']?.conversation_id;
      if (!sessionId && id) {
        sessionId = id;
        sink.emit({ type: 'started', sessionId });
      }
      if (msg['event'] === 'init' && msg['init']?.model) sink.emit({ type: 'model', name: msg['init'].model });
      if (msg['event'] === 'step_update') {
        const step: Msg = msg['step_update'] ?? {};
        if (step['usage']) usage = add(usage, toUsage(step['usage']));
        const name: string | undefined = step['tool_name'] ?? step['tool_info']?.name ?? step['tool_call']?.name;
        if (name || String(step['step_type']).includes('tool')) {
          if (!tools.has(step['step_index'])) sink.emit({ type: 'tool', name: name ?? 'Araç', detail: toolDetail(step, req.desk) });
          tools.add(step['step_index']);
        } else if (step['step_type'] === 'agent_response' && step['text_delta']) {
          sink.emit({ type: 'delta', text: step['text_delta'] });
        }
      } else if (msg['event'] === 'result') {
        session.onMessage = session.onExit = undefined;
        const ok = this.finish(sink, msg['result'] ?? {}, usage);
        const conversation: string | undefined = msg['result']?.conversation_id ?? sessionId;
        // Süreç açık kalır: takip sorusu ~2,5 sn'lik açılışı beklemez.
        if (ok && conversation && !this.group.disposed) this.pool.park(session, conversation);
        else void session.proc.kill(this.group.graceMs);
      }
    };
    session.onExit = (exit) => {
      if (this.group.disposed) sink.finish({ type: 'cancelled' });
      else sink.finish(exited(CLI, { ...exit, stderr: exit.stderr + session.plain }));
    };
    // agy'nin sistem istemi bayrağı yok; oturum başında istemin önüne konur.
    const content = req.sessionId || !req.system ? req.prompt : `${req.system}\n\n${req.prompt}`;
    session.proc.write({ event: 'user', message: { role: 'user', content } });
    // Protokol düzeyinde iptali yok: doğrudan SIGTERM, sonra SIGKILL.
    return () => {
      session.onMessage = session.onExit = undefined;
      void session.proc.kill(this.group.graceMs);
    };
  }

  private spawn(req: Launch): Session {
    const args = [
      ...(req.model ? ['--model', req.model] : []),
      ...(req.effort ? ['--effort', req.effort] : []),
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--settings', settingsFor(req.desk, this.options.access),
      '--sandbox',
      '--mode', 'accept-edits',
      '--add-dir', req.desk,
      // Paylaşılan arka plan sunucusuna bağlanmaz; ayarlar ve kapatma bu sürece ait kalır.
      '--no-server',
      ...(req.sessionId ? ['--conversation', req.sessionId] : []),
      '-p', '',
    ];
    const session = { key: keyOf(req), plain: '' } as Session;
    session.proc = this.group.start(this.command, args, (line) => {
      const msg = parseJsonObject(line);
      if (msg) session.onMessage?.(msg);
      else session.plain = (session.plain + line + '\n').slice(-2000);
    }, req.desk);
    void session.proc.exited.then((exit) => {
      this.pool.remove(session);
      session.onExit?.(exit);
    });
    return session;
  }

  /** Başarılıysa true. */
  private finish(sink: Sink, result: Msg, usage: Usage | undefined): boolean {
    if (usage) sink.emit({ type: 'usage', usage });
    if (result['status'] !== 'SUCCESS') {
      sink.finish(reported(CLI, String(result['error'] ?? result['status'])));
      return false;
    }
    const sessionId: string | undefined = result['conversation_id'];
    sink.finish({ type: 'done', text: String(result['response'] ?? '').replace(/\n+$/, ''), ...(sessionId ? { sessionId } : {}) });
    return true;
  }
}

/** Araç girdisinin ekranda gösterilecek kısmı: komut ya da masaya göreli dosya. */
function toolDetail(step: Msg, desk: string): string {
  const input: Msg = step['tool_info']?.parameters ?? step['tool_call']?.args ?? {};
  const value = Object.entries(input).find(([key, v]) => typeof v === 'string' && /command|path|file|query|pattern/i.test(key))?.[1] ?? '';
  return String(value).replace(`${desk}/`, '');
}

function toUsage(u: Msg): Usage {
  const input = u['input_tokens'] ?? 0;
  const cacheRead = u['cache_read_tokens'] ?? 0;
  return { input, output: u['output_tokens'] ?? 0, cacheRead, cacheWrite: 0, context: input + cacheRead };
}

function add(a: Usage | undefined, b: Usage): Usage {
  return a ? { ...b, input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead } : b;
}

/** `agy usage` satırları: grup, pencere, kalan yüzde, sıfırlanma zamanı. */
function parseUsage(output: string): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  for (const [label, name] of [['5s', 'Five Hour'], ['7g', 'Weekly']] as const) {
    const match = output.match(new RegExp(`^Gemini Models\\s+${name} Limit Remaining\\s+([\\d.]+)%[ \\t]*(\\S*)`, 'm'));
    if (!match) continue;
    const resetsAt = Date.parse(match[2] ?? '');
    windows.push({ label, usedPercent: Math.round(100 - Number(match[1])), ...(Number.isNaN(resetsAt) ? {} : { resetsAt }) });
  }
  return windows;
}
