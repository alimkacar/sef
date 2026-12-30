import { randomUUID } from 'node:crypto';
import { EFFORTS, type AgentEvent, type ModelInfo, type Provider, type ProviderHealth, type ProviderRequest, type Quota, type QuotaWindow } from '../contracts/index.js';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { REGISTRIES, SECRET_GLOBS, SKILL_DIRS, type Access } from './shared/access.js';
import { exited, failure, reported, type CliInfo } from './shared/errors.js';
import { parseJsonObject } from './shared/ndjson.js';
import { Pool, type Pooled } from './shared/pool.js';
import { childEnv, ProcGroup, type Exit } from './shared/process.js';
import { runStream, type Sink } from './shared/run.js';

const CLI: CliInfo = { name: 'Claude', login: 'claude auth login' };
type Msg = Record<string, any>;

export interface ClaudeOptions {
  access?: Access;
  /** Test için: çalıştırılacak komut ve ön argümanları. */
  command?: string[];
  env?: Record<string, string>;
  idleTtlMs?: number;
  graceMs?: number;
}

/** Süreç bayraklarını belirleyen alanlar; yalnız aynı profil süreç paylaşır. */
interface Profile {
  model?: string | undefined;
  effort?: string | undefined;
  system: string;
  schema?: string | undefined;
  desk: string;
}

const profileOf = (req: Pick<ProviderRequest, 'model' | 'effort' | 'system' | 'schema' | 'desk'>): Profile =>
  ({ model: req.model, effort: req.effort, system: req.system, schema: req.schema && JSON.stringify(req.schema), desk: req.desk });

/**
 * Kullanıcının izin ve hook ayarları ne olursa olsun geçerli sınır: masada her şey serbest, dışarısı kapalı.
 * Komutları işletim sistemi sandbox'ı, dosya araçlarını izin kuralları sınırlar; sandbox kurulamazsa Claude başlamaz.
 */
export const settingsFor = (access: Access | undefined): string => JSON.stringify({
  disableAllHooks: true,
  // Aşağıdaki iki ayar yalnız başlangıç metnini kısaltır; bu metin oturumdaki her araç adımında yeniden okunur.
  // Commit ve PR yönergesi: ajanlar commit yapmaz. Skill listesi: ad ve ilk cümle seçmeye yeter, tamamı skill açılınca yüklenir.
  includeGitInstructions: false,
  skillListingMaxDescChars: 200,
  permissions: {
    // Bash serbesttir çünkü her komut sandbox'tadır ve dışında çalıştırma kapalıdır (allowUnsandboxedCommands).
    allow: ['Bash', 'Edit(./**)', 'Skill', ...SKILL_DIRS.map((d) => `Read(${d}/**)`), 'Read(~/.claude/plugins/**)'],
    deny: SKILL_DIRS.flatMap((d) => SECRET_GLOBS.map((g) => `Read(${d}/${g})`)),
  },
  sandbox: {
    enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false,
    filesystem: { denyRead: ['~/', ...(access ? [access.root] : [])], allowRead: [...access?.read ?? [], ...SKILL_DIRS], allowWrite: access?.write ?? [] },
    network: { allowedDomains: REGISTRIES, allowLocalBinding: true },
  },
});

/** Proje ayarları yalnız kullanıcı klasöre Claude Code'da güvendiyse yüklenir (-p güven sorusunu atlar). */
function trusted(project: string | undefined): boolean {
  if (!project) return false;
  try {
    const { projects } = JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf8'));
    return projects?.[project]?.hasTrustDialogAccepted === true;
  } catch {
    return false;
  }
}

/** Araç girdisinin ekranda gösterilecek kısmı. */
function toolDetail(input: Msg | undefined, desk: string): string {
  const value = String(input?.['skill'] ?? input?.['command'] ?? input?.['pattern'] ?? input?.['file_path'] ?? input?.['path'] ?? '');
  const rel = !input?.['command'] && isAbsolute(value) ? relative(desk, value) : value;
  return rel.startsWith('..') ? value : rel;
}

interface Session extends Pooled {
  onMessage?: ((msg: Msg) => void) | undefined;
  onExit?: ((exit: Exit) => void) | undefined;
}

export class ClaudeProvider implements Provider {
  readonly id = 'claude' as const;
  readonly capabilities = { resume: true, schemaInSession: false, takesFiles: false, efforts: EFFORTS };
  private readonly command: string[];
  private readonly group: ProcGroup;
  private readonly pool: Pool<Session>;
  private windows: QuotaWindow[] = [];
  private health: ProviderHealth | undefined;

  constructor(private readonly options: ClaudeOptions = {}) {
    this.command = options.command ?? ['claude'];
    this.group = new ProcGroup('claude', childEnv({ ...options.access?.env, ...options.env }, ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']), options.graceMs ?? 2000);
    this.pool = new Pool(this.group.graceMs, options.idleTtlMs ?? 600_000);
  }

  async probe(): Promise<ProviderHealth> {
    if (this.health) return this.health;
    if (this.group.disposed) return { available: false, authMode: 'unknown', reason: 'kapatıldı' };
    const result = await this.group.exec(this.command, ['auth', 'status']);
    if (result.error) return { available: false, authMode: 'unknown', reason: exited(CLI, result).message };
    let status: Msg = {};
    try {
      status = JSON.parse(result.stdout);
    } catch {}
    if (!status['loggedIn']) return { available: false, authMode: 'unknown', reason: failure(CLI, 'auth').message };
    const subscription = ['claude.ai', 'oauth_token'].includes(status['authMethod']) && (status['apiProvider'] ?? 'firstParty') === 'firstParty';
    if (!subscription) return { available: false, authMode: 'api', reason: 'Claude abonelikle değil API ile girişli; ücretli API kullanılmaz.' };
    return (this.health = { available: true, authMode: 'subscription' });
  }

  run(req: ProviderRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    return runStream(CLI, req, signal, (sink) => this.start(req, sink));
  }

  rules(): readonly string[] {
    return trusted(this.options.access?.root) ? ['CLAUDE.md'] : [];
  }

  /** CLI model listesi vermez: takma adlar güncel sürüme gider, tam ad (claude-...) da yazılabilir. */
  async models(): Promise<readonly ModelInfo[]> {
    return [{ id: 'opus' }, { id: 'sonnet' }, { id: 'haiku' }, { id: 'fable', note: 'ücretli kullanım kredisi isteyebilir' }];
  }

  async quota(): Promise<Quota | null> {
    return this.windows.length ? { windows: this.windows } : null;
  }

  async dispose(): Promise<void> {
    this.pool.clear();
    await this.group.dispose();
  }

  warm(req: Parameters<NonNullable<Provider['warm']>>[0]): void {
    const profile = profileOf(req);
    if (this.group.disposed || this.pool.has(JSON.stringify(profile), req.sessionId)) return;
    this.pool.park(this.spawn(profile, req.sessionId), req.sessionId);
  }

  release(keep: readonly string[]): void {
    this.pool.release(keep);
  }

  private start(req: ProviderRequest, sink: Sink): () => void {
    if (this.group.disposed) {
      sink.finish({ type: 'cancelled' });
      return () => {};
    }
    const profile = profileOf(req);
    const session = this.pool.take(JSON.stringify(profile), req.sessionId) ?? this.spawn(profile, req.sessionId);
    let sessionId: string | undefined;
    let rejected = false;
    let context: number | undefined;

    session.onMessage = (msg) => {
      if (!sessionId && typeof msg['session_id'] === 'string') {
        sessionId = msg['session_id'] as string;
        sink.emit({ type: 'started', sessionId });
      }
      if (msg['type'] === 'rate_limit_event') rejected = msg['rate_limit_info']?.status === 'rejected';
      else if (msg['type'] === 'stream_event' && !msg['parent_tool_use_id']) {
        const message = msg['event']?.type === 'message_start' ? msg['event'].message : undefined;
        if (message?.model) sink.emit({ type: 'model', name: message.model });
        const u = message?.usage;
        if (u) context = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        const event: Msg = msg['event'] ?? {};
        if (event['type'] === 'content_block_delta' && event['delta']?.type === 'text_delta') sink.emit({ type: 'delta', text: event['delta'].text });
      }
      else if (msg['type'] === 'assistant' && !msg['parent_tool_use_id']) {
        for (const block of msg['message']?.content ?? []) {
          if (block.type === 'tool_use' && block.name !== 'StructuredOutput') {
            sink.emit({ type: 'tool', name: block.name, detail: toolDetail(block.input, req.desk) });
          }
        }
      }
      else if (msg['type'] === 'result') {
        session.onMessage = session.onExit = undefined;
        const u = msg['usage'];
        if (u) {
          sink.emit({
            type: 'usage',
            usage: {
              input: u.input_tokens ?? 0,
              output: u.output_tokens ?? 0,
              cacheRead: u.cache_read_input_tokens ?? 0,
              cacheWrite: u.cache_creation_input_tokens ?? 0,
              ...(context ? { context } : {}),
            },
          });
        }
        if (msg['is_error'] || msg['subtype'] !== 'success') {
          const text = String(msg['result'] ?? msg['errors']?.join?.(' ') ?? msg['subtype']);
          const status = msg['api_error_status'];
          sink.finish(
            rejected || status === 429
              ? failure(CLI, 'quota')
              : status === 401 || status === 403
                ? failure(CLI, 'auth')
                : reported(CLI, text),
          );
          void session.proc.kill(this.group.graceMs);
          return;
        }
        const structured: unknown = msg['structured_output'];
        if (req.schema && structured === undefined) sink.finish(failure(CLI, 'protocol', 'yapısal çıktı yok'));
        else {
          sink.finish({
            type: 'done',
            text: msg['result'] || (req.schema ? JSON.stringify(structured) : ''),
            ...(req.schema ? { structured } : {}),
            ...(sessionId ? { sessionId } : {}),
          });
        }
        if (sessionId && !this.group.disposed) this.pool.park(session, sessionId);
        else void session.proc.kill(this.group.graceMs);
      }
    };
    session.onExit = (exit) => {
      if (this.group.disposed) sink.finish({ type: 'cancelled' });
      else sink.finish(exited(CLI, exit));
    };
    session.proc.write({ type: 'user', message: { role: 'user', content: req.prompt } });

    return () => {
      session.onMessage = session.onExit = undefined;
      session.proc.cancel(this.group.graceMs, () =>
        session.proc.write({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } }),
      );
    };
  }

  private spawn(profile: Profile, resume?: string): Session {
    const args = [
      '-p',
      ...(profile.model ? ['--model', profile.model] : []),
      ...(profile.effort ? ['--effort', profile.effort] : []),
      '--strict-mcp-config',
      '--tools', 'Read,Skill,Edit,Write,Bash', // arama ve listeleme Bash ile yapılır (rg, grep, git ls-files)
      '--permission-mode', 'dontAsk',
      '--setting-sources', trusted(this.options.access?.root) ? 'user,project' : 'user',
      '--settings', settingsFor(this.options.access),
      '--append-system-prompt', profile.system,
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      ...(profile.schema ? ['--json-schema', profile.schema] : []),
      ...(resume ? ['--resume', resume] : []),
    ];
    const session = { key: JSON.stringify(profile) } as Session;
    session.proc = this.group.start(this.command, args, (line) => {
      const msg = parseJsonObject(line);
      if (!msg) return;
      if (msg['type'] === 'rate_limit_event') this.remember(msg['rate_limit_info']?.unifiedWindows);
      session.onMessage?.(msg);
    }, profile.desk);
    void session.proc.exited.then((exit) => {
      this.pool.remove(session);
      session.onExit?.(exit);
    });
    return session;
  }

  private remember(windows: Msg | undefined): void {
    const next: QuotaWindow[] = [];
    for (const [key, label] of [['five_hour', '5s'], ['seven_day', '7g']] as const) {
      const w = windows?.[key];
      if (typeof w?.utilization !== 'number') continue;
      next.push({ label, usedPercent: Math.round(w.utilization * 100), ...(w.resetsAt ? { resetsAt: w.resetsAt * 1000 } : {}) });
    }
    if (next.length) this.windows = next;
  }
}
