import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { EFFORTS, type AgentEvent, type ModelInfo, type Provider, type ProviderHealth, type ProviderRequest, type Quota, type QuotaWindow, type Usage } from '../contracts/index.js';
import { CodexServer, RpcError, ServerExit } from './codex-server.js';
import { installDir, REGISTRIES, SECRET_GLOBS, SKILL_DIRS, type Access } from './shared/access.js';
import { exited, failure, reported, type CliInfo, type ErrorEvent } from './shared/errors.js';
import { childEnv, ProcGroup } from './shared/process.js';
import { runStream, type Sink } from './shared/run.js';

const CLI: CliInfo = { name: 'Codex', login: 'codex login' };
type Msg = Record<string, any>;

const DISABLED_FEATURES = [
  'apps', 'plugins', 'multi_agent', 'browser_use', 'computer_use', 'image_generation', 'view_image',
  'goals', // uzun soluklu hedef aracı; tanımı her istekte gider
];

export interface CodexOptions {
  access?: Access;
  command?: string[];
  env?: Record<string, string>;
  graceMs?: number;
}

/** config.toml'daki [mcp_servers.<ad>] başlıklarından (alt tablolar dahil) sunucu adları. */
export function mcpServerNames(toml: string): string[] {
  const header = /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([\w-]+))[ \t]*[.\]]/gm;
  const names = new Set<string>();
  for (const [, quoted, literal, bare] of toml.matchAll(header)) {
    let name = literal ?? bare ?? quoted!;
    if (quoted !== undefined) {
      try {
        name = JSON.parse(`"${quoted}"`) as string;
      } catch {}
    }
    names.add(name);
  }
  return [...names];
}

/** Komutlar ve dosya düzenlemeleri bu profille çalışır: thread'in masası yazılır, araçlar ve skill'ler okunur, gerisi kapalıdır. */
export function permissionProfile(access: Access | undefined, codexDir: string | undefined): string[] {
  const table = (entries: (readonly [string, string])[]) => `{${entries.map(([k, v]) => `${JSON.stringify(k)}=${v}`).join(',')}}`;
  const read = new Set(['~/.codex/packages', ...access?.read ?? [], ...(codexDir ? [codexDir] : [])]);
  const secrets = SECRET_GLOBS.map((g) => [g, '"deny"'] as const);
  return [
    `permissions.sef.filesystem=${table([
      [':minimal', '"read"'], [':tmpdir', '"write"'],
      ...[...read].map((d) => [d, '"read"'] as const), ...(access?.write ?? []).map((d) => [d, '"write"'] as const),
      ...SKILL_DIRS.map((d) => [d, table([['.', '"read"'], ...secrets])] as const),
      [':workspace_roots', table([['.', '"write"']])],
    ])}`,
    `permissions.sef.network={enabled=true,allow_local_binding=true,domains=${table(REGISTRIES.map((d) => [d, '"allow"'] as const))}}`,
    'features.network_proxy=true',
  ];
}

export function isolationArgs(servers: string[], profile: string[]): string[] {
  // `-c` yolu noktadan bölünür ve tırnak çözmez; sıra dışı adlar satır içi tabloyla verilir.
  // Tablo, noktalı anahtarları ezmemesi için önce gelmelidir.
  const simple = servers.filter((n) => /^[\w-]+$/.test(n));
  const odd = servers.filter((n) => !/^[\w-]+$/.test(n));
  return [
    ...(odd.length ? [`mcp_servers={${odd.map((n) => `${JSON.stringify(n)}={enabled=false}`).join(',')}}`] : []),
    ...DISABLED_FEATURES.map((f) => `features.${f}=false`),
    'web_search="disabled"',
    'agents.enabled=false', // features.multi_agent yetmez: Astra'nın model kaydı alt ajanları kendisi açar
    'default_permissions="sef"',
    ...profile,
    ...simple.map((n) => `mcp_servers.${n}.enabled=false`),
  ].flatMap((override) => ['-c', override]);
}

export class CodexProvider implements Provider {
  readonly id = 'codex' as const;
  readonly capabilities = { resume: true, schemaInSession: true, takesFiles: true, efforts: EFFORTS };
  private readonly profile: string[];
  private readonly command: string[];
  private readonly env: NodeJS.ProcessEnv;
  private readonly group: ProcGroup;
  private server: Promise<CodexServer> | undefined;
  private windows: QuotaWindow[] = [];
  private windowsAt = 0;
  /** Kullanıcının Codex ayarındaki model ve düzey. */
  private model: string | undefined;
  private effort: string | undefined;
  private health: ProviderHealth | undefined;
  private readonly busy = new Set<string>();
  private readonly abandoned = new Set<string>();
  private readonly interrupting = new Map<string, Promise<void>>();

  constructor(options: CodexOptions = {}) {
    this.command = options.command ?? ['codex'];
    this.profile = permissionProfile(options.access, installDir(this.command[0]!));
    this.env = childEnv({ ...options.access?.env, ...options.env }, ['OPENAI_API_KEY', 'CODEX_API_KEY']);
    this.group = new ProcGroup('codex', this.env, options.graceMs ?? 2000);
  }

  async probe(): Promise<ProviderHealth> {
    if (this.health) return this.health;
    if (this.group.disposed) return { available: false, authMode: 'unknown', reason: 'kapatıldı' };
    const result = await this.group.exec(this.command, ['login', 'status']);
    if (result.error) return { available: false, authMode: 'unknown', reason: exited(CLI, result).message };
    const text = result.stdout + result.stderr;
    if (/api key/i.test(text)) return { available: false, authMode: 'api', reason: 'Codex API anahtarıyla girişli; ücretli API kullanılmaz.' };
    if (result.code !== 0 || !/logged in using chatgpt/i.test(text)) {
      return { available: false, authMode: 'unknown', reason: failure(CLI, 'auth').message };
    }
    return (this.health = { available: true, authMode: 'subscription' });
  }

  run(req: ProviderRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    return runStream(CLI, req, signal, (sink) => this.start(req, sink));
  }

  rules = (): readonly string[] => ['AGENTS.md'];

  async models(): Promise<readonly ModelInfo[]> {
    if (this.group.disposed) return [];
    const { data } = await (await this.ensureServer()).request('model/list', {}, 10_000);
    return (data as Msg[]).filter((m) => !m['hidden']).map((m) => {
      const levels = (m['supportedReasoningEfforts'] ?? []).map((e: Msg) => e['reasoningEffort']);
      return { id: m['model'] ?? m['id'], efforts: EFFORTS.filter((e) => levels.includes(e)) };
    });
  }

  /** Sunucu kapalıysa başlatır (model çağrısı yapmaz); 60 sn önbellek. */
  async quota(): Promise<Quota | null> {
    if (!this.group.disposed && Date.now() - this.windowsAt > 60_000) {
      try {
        const server = await this.ensureServer();
        const result = await server.request('account/rateLimits/read', {}, 10_000);
        this.remember(result.rateLimitsByLimitId?.codex ?? result.rateLimits);
        this.windowsAt = Date.now();
      } catch {}
    }
    return this.windows.length ? { windows: this.windows } : null;
  }

  async dispose(): Promise<void> {
    await this.group.dispose();
    this.server = undefined;
  }

  /** Tek tembel app-server; çökünce bir sonraki istekte yeniden açılır. */
  private ensureServer(): Promise<CodexServer> {
    if (this.server) return this.server;
    const starting = this.launch();
    this.server = starting;
    const forget = () => {
      if (this.server === starting) this.server = undefined;
    };
    starting.then((s) => s.onExit(forget), forget);
    return starting;
  }

  private async launch(): Promise<CodexServer> {
    const names = new Set(this.configuredServers());
    for (let attempt = 0; ; attempt++) {
      const server = new CodexServer(this.group, this.command, isolationArgs([...names], this.profile), (limits) => this.remember(limits));
      try {
        await server.request('initialize', { clientInfo: { name: 'sef', version: '0.1.0' } }, 30_000);
        server.notify('initialized', {});
        // Başka yapılandırma katmanlarından gelen sunucu kalmışsa güvenli tarafta kal.
        const { config } = await server.request('config/read', {}, 30_000);
        this.model = config?.model ?? undefined;
        this.effort = config?.model_reasoning_effort ?? undefined;
        const open = Object.entries<Msg>(config?.mcp_servers ?? {})
          .filter(([, v]) => v?.['enabled'] !== false)
          .map(([name]) => name);
        if (!open.length) return server;
        if (attempt > 0) throw new RpcError('MCP sunucuları kapatılamadı; güvenlik için Codex çalıştırılmadı');
        open.forEach((n) => names.add(n));
        await server.kill();
      } catch (e) {
        await server.kill();
        throw e;
      }
    }
  }

  private configuredServers(): string[] {
    const home = this.env['CODEX_HOME'] || join(homedir(), '.codex');
    try {
      return mcpServerNames(readFileSync(join(home, 'config.toml'), 'utf8'));
    } catch {
      return [];
    }
  }

  private start(req: ProviderRequest, sink: Sink): () => void {
    let server: CodexServer | undefined;
    let threadId: string | undefined;
    let turnId: string | undefined;
    let turnSent = false;
    let stopped = false;
    let turnOver: () => void = () => {};
    const turnEnded = new Promise<void>((resolve) => (turnOver = resolve));
    let offExit: () => void = () => {};
    let text = '';
    let usage: Usage | undefined;
    /** Bu turdan önceki thread toplamı. */
    let before: Usage | undefined;
    let lastError: Msg | undefined;

    const release = () => {
      offExit();
      if (threadId) {
        server?.threads.delete(threadId);
        this.busy.delete(threadId);
      }
      turnOver();
    };
    const fail = (event: ErrorEvent) => {
      sink.finish(this.group.disposed ? { type: 'cancelled' } : event);
      release();
    };
    const interrupt = () => {
      if (threadId && turnId) void server!.request('turn/interrupt', { threadId, turnId }).catch(() => {});
    };

    const onNote = (method: string, params: Msg) => {
      if (method === 'turn/started') turnId ??= params['turn']?.id;
      else if (method === 'item/agentMessage/delta') sink.emit({ type: 'delta', text: params['delta'] });
      else if (method === 'item/started') {
        const tool = toolOf(params['item'] ?? {}, req.desk);
        if (tool) sink.emit({ type: 'tool', ...tool });
      } else if (method === 'item/completed') {
        if (params['item']?.type === 'agentMessage') text = params['item'].text ?? '';
      } else if (method === 'thread/tokenUsage/updated') {
        // Resume/fork eski turun sayacını yeniden bildirir; yalnız bu turunkiler sayılır.
        const { last, total } = params['tokenUsage'] ?? {};
        if (last && total && params['turnId'] === turnId) {
          const sum = toUsage(total);
          // Araç kullanan tur birden çok model çağrısıdır: tüketim, toplamın tur başına göre farkıdır.
          before ??= minus(sum, toUsage(last));
          usage = { ...minus(sum, before), context: last.inputTokens ?? 0 };
        }
      } else if (method === 'error') {
        if (!params['willRetry']) lastError = params['error'];
      } else if (method === 'turn/completed') {
        const turn = params['turn'] ?? {};
        if (usage) sink.emit({ type: 'usage', usage });
        if (turn.status === 'completed') this.complete(req, sink, text, threadId!);
        else sink.finish(turnError(turn.error ?? lastError));
        release();
      }
    };

    const open = async () => {
      server = await this.ensureServer();
      if (stopped) return;
      const settings = {
        ...(req.model ? { model: req.model } : {}),
        approvalPolicy: 'never',
        developerInstructions: req.system,
        cwd: req.desk,
      };
      let id = req.sessionId;
      if (id) {
        await this.interrupting.get(id);
        if (this.abandoned.has(id)) return fail(failure(CLI, 'session_lost'));
        if (!server.loaded.has(id)) checkProfile(await server.request('thread/resume', { threadId: id, ...settings }));
      } else {
        const opened = await server.request('thread/start', settings);
        checkProfile(opened);
        id = opened.thread.id as string;
      }
      if (stopped) return;
      if (this.busy.has(id)) return fail(failure(CLI, 'unknown', 'bu oturumda süren bir istek var'));
      threadId = id;
      this.busy.add(id);
      server.loaded.add(id);
      server.threads.set(id, onNote);
      offExit = server.onExit((exit) => fail(exited(CLI, exit)));
      sink.emit({ type: 'started', sessionId: id });
      turnSent = true;
      const model = req.model ?? this.model;
      if (model) sink.emit({ type: 'model', name: model });
      const { turn } = await server.request('turn/start', {
        threadId: id,
        input: [{ type: 'text', text: req.prompt }],
        // Seçim thread'de kalıcıdır; seçim kaldırılınca kullanıcının Codex ayarı yeniden verilir.
        ...(req.effort ?? this.effort ? { effort: req.effort ?? this.effort } : {}),
        ...(model ? { model } : {}),
        ...(req.schema ? { outputSchema: req.schema } : {}),
      });
      turnId ??= turn.id;
      if (stopped) interrupt();
    };

    open().catch((e: unknown) => {
      if (e instanceof ServerExit) fail(exited(CLI, e.exit));
      else fail(reported(CLI, (e as Error).message));
    });

    return () => {
      stopped = true;
      if (!turnSent || !threadId || !this.busy.has(threadId)) return;
      const id = threadId;
      interrupt();
      // Ortak sunucu öldürülmez: interrupt yanıtlanmazsa yalnız bu thread terk edilir.
      const settled = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.abandoned.add(id);
          void server!.request('thread/unsubscribe', { threadId: id }).catch(() => {});
          release();
        }, this.group.graceMs).unref();
        void turnEnded.then(() => {
          clearTimeout(timer);
          this.interrupting.delete(id);
          resolve();
        });
      });
      this.interrupting.set(id, settled);
    };
  }

  private complete(req: ProviderRequest, sink: Sink, text: string, sessionId: string): void {
    if (!req.schema) return sink.finish({ type: 'done', text, sessionId });
    let structured: unknown;
    try {
      structured = JSON.parse(text);
    } catch {
      return sink.finish(failure(CLI, 'protocol', 'yapısal çıktı geçerli JSON değil'));
    }
    sink.finish({ type: 'done', text, structured, sessionId });
  }

  private remember(limits: Msg | undefined): void {
    for (const w of [limits?.['primary'], limits?.['secondary']]) {
      if (typeof w?.usedPercent !== 'number') continue;
      const label = w.windowDurationMins && w.windowDurationMins <= 24 * 60 ? '5s' : '7g';
      const next: QuotaWindow = { label, usedPercent: w.usedPercent, ...(w.resetsAt ? { resetsAt: w.resetsAt * 1000 } : {}) };
      this.windows = [...this.windows.filter((x) => x.label !== label), next].sort((a, b) => a.label.localeCompare(b.label));
    }
  }
}

/** Ekranda gösterilecek araç; düşünme ve mesaj öğelerinde yoktur. */
function toolOf(item: Msg, desk: string): { name: string; detail: string } | undefined {
  const short = (path: string) => (isAbsolute(path) ? relative(desk, path) : path);
  switch (item['type']) {
    case 'commandExecution': return { name: 'Komut', detail: String(item['command'] ?? '').replace(/^\S*sh -l?c (['"]?)([\s\S]*)\1$/, '$2') };
    case 'fileChange': return { name: 'Düzenle', detail: (item['changes'] ?? []).map((c: Msg) => short(String(c['path'] ?? ''))).join(', ') };
    case 'mcpToolCall': return { name: `${item['server']}.${item['tool']}`, detail: '' };
    case 'dynamicToolCall': case 'collabAgentToolCall': case 'webSearch': case 'imageView': case 'imageGeneration':
      return { name: item['tool'] ?? item['type'], detail: String(item['query'] ?? '') };
    default: return undefined;
  }
}

function toUsage(u: Msg): Usage {
  const cacheRead = u['cachedInputTokens'] ?? 0;
  const cacheWrite = u['cacheWriteInputTokens'] ?? 0;
  return { input: Math.max(0, (u['inputTokens'] ?? 0) - cacheRead - cacheWrite), output: u['outputTokens'] ?? 0, cacheRead, cacheWrite };
}
const minus = (a: Usage, b: Usage): Usage =>
  ({ input: a.input - b.input, output: a.output - b.output, cacheRead: a.cacheRead - b.cacheRead, cacheWrite: a.cacheWrite - b.cacheWrite });

/** Ajan komut çalıştırabildiği için sınır uygulanmamışsa hiçbir istek gönderilmez. */
function checkProfile(response: Msg): void {
  if (response['activePermissionProfile']?.id !== 'sef') {
    throw new RpcError('sandbox profili uygulanamadı; güvenlik için Codex çalıştırılmadı (Codex CLI sürümünü güncelleyin)');
  }
}

function turnError(error: Msg | undefined): ErrorEvent {
  const info = error?.['codexErrorInfo'];
  const status = typeof info === 'object' && info ? (Object.values(info)[0] as Msg)?.['httpStatusCode'] : undefined;
  if (/limitExceeded|LimitExceeded|BudgetExceeded/.test(String(info)) || status === 429) return failure(CLI, 'quota');
  if (info === 'unauthorized' || status === 401) return failure(CLI, 'auth');
  return reported(CLI, String(error?.['message'] ?? 'tur tamamlanmadı'));
}
