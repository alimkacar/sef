import {
  PROVIDERS, RESERVE,
  type AppState, type Controller, type Decision, type Effort, type ErrorCode, type FileSlice, type JsonSchema, type ModelSlot,
  type Provider, type ProviderHealth, type ProviderId, type ProviderRequest, type Review, type Skill, type TaskView, type Turn, type Usage, type Workspace,
} from '../contracts/index.js';
import type { z } from 'zod';
import { call, type Outcome } from './call.js';
import { HELP, parseCommand, type Command } from './commands.js';
import { chiefKey, createHistory, liveTurn, unseen, type Conversation, type Session, type SessionKey } from './history.js';
import { createMetrics, type Metric } from './metrics.js';
import { block, changedNote, correctionPrompt, historyBlock, parseObject, repairInstruction, requestPrompt, SYSTEM } from './prompts.js';
import { linkTo, type Ask, type Chief, type Link, type Profile, type Run, type Result, type RunCommand, type Talk } from './run.js';
import { createStore } from './store.js';
import { missingRules, projectMap } from '../workspace/context.js';
import { listFiles } from '../workspace/list.js';
import { isTight, loadQuotas, nearLimit, QUOTA_LIMIT, saveQuotas, seatsFor } from './quota.js';
import { CHIEF_DESK, createTeam, type Kit } from './team.js';

/** Şef olabilenler. */
const CHIEFS: readonly ProviderId[] = ['claude', 'codex'];
const chiefName = (models: AppState['models'], catalog: AppState['catalog']): string => {
  const { id, model } = chiefOf(models, catalog);
  return `${id} ${model ?? 'auto'}`;
};
/** Yüksek eforda uzun düşünme kesilmesin; kullanıcı her an iptal edebilir. */
const TIMEOUT_MS = 60 * 60_000;
const MAX_LOG = 200;
const QUOTA_WAIT_MS = 1_500;
/** Claude önbelleği 1 saat yaşar. */
const WARM_MS = 55 * 60_000;
const LONG_CONTEXT = 120_000;
/** Şefli işte bundan uzun ve önbelleği soğumuş oturum sürdürülmez: yeniden yazmak, projeyi yeniden okumaktan pahalıdır. */
const RESTART_CONTEXT = 60_000;
/** Üst üste ikincisinde oturumun kendisi bozuk sayılır. Kota, giriş, zaman aşımı ve iptal oturumu bozmaz. */
const SUSPECT: readonly ErrorCode[] = ['crash', 'protocol', 'unknown'];
const CHIEF: ProviderId = 'claude';
/** Plan ve sentez bütün işi belirler: ayrıca seçilmediyse Claude için seçilen model, o da yoksa en güçlü takma ad. */
function chiefOf(models: AppState['models'], catalog: AppState['catalog']): Chief {
  const model = models.chief;
  if (model === undefined) return { id: CHIEF, model: models.claude ?? 'opus' };
  return { id: catalog.codex?.some((m) => m.id === model) || model.startsWith('gpt-') ? 'codex' : CHIEF, model };
}
/** Plan bütün işi belirler: efor seçilmediyse düşük tutulmaz. */
const CHIEF_EFFORT: Effort = 'high';

type Request = Omit<ProviderRequest, 'timeoutMs'>;

const stepOf = (kind: Run['kind'], task: string): Metric['step'] => (kind === 'direct' || kind === 'compare' ? null
  : task === 'chief' ? 'plan' : task === 'final' ? 'merge' : task === 'review' ? 'review' : /^[A-F]$/.test(task) ? 'propose' : 'work');

const relativeTo = (desk: string, text: string): string =>
  [`file://${encodeURI(desk)}/`, `file://${desk}/`, `${desk}/`].reduce((t, prefix) => t.replaceAll(prefix, ''), text);

class Cancelled extends Error {}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const describe = (outcome: Outcome): string =>
  outcome.type === 'error' ? `${outcome.code}: ${outcome.message}` : 'iptal edildi';
const titleOf = (text: string): string => text.replace(/\s+/g, ' ').slice(0, 60);
const view = (id: string, provider: ProviderId, title: string, dependsOn: readonly string[] = []): TaskView =>
  ({ id, provider, title, status: 'waiting', text: '', ...(dependsOn.length ? { dependsOn: [...dependsOn] } : {}) });
const protocolError = (message: string): Outcome => ({ type: 'error', code: 'protocol', message });
const sum = (a: Usage | undefined, b: Usage): Usage => (a ? {
  ...b, input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite,
} : b);
const issuesOf = (error: z.ZodError): string => error.issues.map((i) => `${i.path.join('.') || 'kök'}: ${i.message}`).join('; ');
const isFinished = (t: TaskView): boolean => t.status !== 'waiting' && t.status !== 'running';

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(new Cancelled());
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Model kullanmadan, görev sırasıyla deterministik birleştirme. */
function collect(tasks: readonly TaskView[]): string {
  return tasks.map((t) => {
    const body = t.status === 'done' ? t.text
      : t.status === 'error' ? `BAŞARISIZ: ${t.error ?? 'bilinmeyen hata'}`
        : t.status === 'skipped' ? 'ATLANDI: bağımlı olduğu görev başarısız' : 'İPTAL EDİLDİ';
    return `## ${t.provider} · ${t.title}\n${body}`;
  }).join('\n\n');
}

export function createController(options: {
  providers: Provider[]; workspace: Workspace; metricsPath?: string; skills?: readonly Skill[];
  /** Konuşmaların saklandığı klasör; verilmezse saklanmaz. */
  historyDir?: string;
  /** Konsey önerilerinin harf sırası için; testte sabitlenir. */
  random?: () => number;
  /** Son bilinen kotaların saklandığı dosya; verilmezse saklanmaz. */
  quotaPath?: string;
  /** Geç kalan konsey üyesine tanınan en kısa ek süre; testte kısaltılır. */
  graceMs?: number;
}): Controller {
  const { workspace } = options;
  const providers = new Map(options.providers.map((p) => [p.id, p]));
  const metrics = createMetrics(options.metricsPath);
  const sessions = new Map<SessionKey, Session>();
  const skills = options.skills ?? [];
  const history = createHistory(options.historyDir, workspace.root);
  const last = history.list()[0];
  let conversationId = '';
  /** Üst üste SUSPECT hata sayısı. */
  const strikes = new Map<SessionKey, number>();
  const store = createStore({
    root: workspace.root, history: last?.turns ?? [], skills, files: [],
    mode: last?.mode ?? 'direct', chief: chiefName(last?.models ?? {}, {}), target: last?.target ?? CHIEF,
    efforts: last?.efforts ?? {}, models: last?.models ?? {}, council: last?.council ?? {}, catalog: {}, phase: 'idle',
    sentRefs: [], tasks: [], summary: '', quotas: loadQuotas(options.quotaPath), health: {},
  });
  let abort: AbortController | undefined;
  /** Onay bekleyen sonuç; at: incelemenin açıldığı an. */
  let offered: { result: Result; review: Review; at: number } | undefined;
  let running: Promise<void> = Promise.resolve();
  let applying: Promise<void> = Promise.resolve();
  let closing: Promise<void> | undefined;

  const info = (text: string) => store.set({ message: { level: 'info', text } }, true);
  const fail = (text: string) => store.set({ message: { level: 'error', text } }, true);

  // --- Konuşma kaydı ---
  const BLANK = {
    tasks: [], summary: '', synthesized: undefined, decision: undefined, plan: undefined, sentRefs: [],
    prompt: undefined, activeMode: undefined, runStartedAt: undefined,
  };
  function restore(conversation: Conversation): void {
    sessions.clear();
    strikes.clear();
    let mine = true;
    try {
      mine = history.claim(conversation.id);
    } catch {
      // kilit yazılamıyorsa kayıt da yazılamaz; persist bildirir
    }
    conversationId = mine ? conversation.id : history.newId();
    if (!mine) return info('Bu konuşma başka bir sef penceresinde açık; burada kopyasıyla devam ediliyor');
    for (const [key, session] of Object.entries(conversation.sessions)) sessions.set(key as SessionKey, session);
  }
  if (last) restore(last);
  else conversationId = history.newId();
  const allTurns = (state: AppState) => {
    const live = liveTurn(state);
    return live ? [...state.history, live] : state.history;
  };
  function persist(): void {
    const state = store.current();
    const turns = allTurns(state);
    if (!turns.length) return;
    // agy oturumunun yeniden açılışta sürdüğü doğrulanmadı; bağlam geçmişten verilir.
    const kept = Object.fromEntries([...sessions].filter(([key]) => key !== 'agy'));
    try {
      conversationId = history.save({ id: conversationId, mode: state.mode, target: state.target, efforts: state.efforts, models: state.models, council: state.council, sessions: kept, turns: [...turns] });
    } catch (error) {
      fail(`Geçmiş kaydedilemedi: ${errorText(error)}`);
    }
  }
  function openConversation(index: number): void {
    const conversation = history.list()[index - 1];
    if (!conversation) return fail(`Kayıt yok: ${index} (/history)`);
    store.set({
      history: conversation.turns, mode: conversation.mode, target: conversation.target,
      efforts: conversation.efforts ?? store.current().efforts, council: conversation.council ?? store.current().council, ...BLANK, message: undefined,
      ...withModels(conversation.models ?? store.current().models),
    }, true);
    restore(conversation);
    releaseIdle();
    void warmUp();
  }
  function showHistory(): void {
    const items = history.list().slice(0, 20).map((c, i) => {
      const when = new Date(c.updatedAt).toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
      return `${String(i + 1).padStart(2)}. ${when} · ${c.turns.length} tur · ${titleOf(c.turns[0]?.prompt ?? '')}`;
    });
    info(items.length ? `Konuşmalar (açmak için /history <sıra>)\n${items.join('\n')}` : 'Kayıtlı konuşma yok');
  }
  function showSkills(): void {
    info(skills.length
      ? `Skill'ler (/<ad> [metin])\n${skills.map((s) => `/${s.name}  ${s.description.slice(0, 90)}`).join('\n')}`
      : 'Skill bulunamadı (.claude/skills, .agents/skills, .codex/skills)');
  }
  const loadFiles = () => workspace.listFiles().then((files) => store.set({ files }), () => {});
  void loadFiles();

  // --- Sağlık ve kota: arka planda, hatası yutulur ---
  const missing: ProviderHealth = { available: false, authMode: 'unknown', reason: 'sağlayıcı yok' };
  const probes = new Map<ProviderId, Promise<ProviderHealth>>(options.providers.map((provider) => [
    provider.id,
    (async () => provider.probe())()
      .catch((error): ProviderHealth => ({ available: false, authMode: 'unknown', reason: errorText(error) }))
      .then((health) => {
        store.set({ health: { ...store.current().health, [provider.id]: health } });
        void warmUp(provider.id);
        if (health.available) void loadModels(provider);
        return health;
      }),
  ]));
  const health = (id: ProviderId, signal: AbortSignal) => abortable(probes.get(id) ?? Promise.resolve(missing), signal);

  async function loadModels(provider: Provider): Promise<void> {
    try {
      const list = await provider.models?.();
      if (list?.length && !closing) store.set({ catalog: { ...store.current().catalog, [provider.id]: list } });
    } catch {
      // liste yalnız tamamlama içindir; ad yine elle yazılabilir
    }
  }
  const refreshQuotas = () => Promise.all(options.providers.map(async (provider) => {
    try {
      const quota = await provider.quota();
      if (quota && !closing) store.set({ quotas: { ...store.current().quotas, [provider.id]: quota } });
    } catch {
      // kota bilgisi isteğe bağlı
    }
  })).then(() => saveQuotas(options.quotaPath, store.current().quotas));
  const firstQuotas = refreshQuotas();

  const near = (id: ProviderId): boolean => nearLimit(store.current().quotas[id]);
  const usable = (h: ProviderHealth): boolean => h.available && h.authMode !== 'api';

  /** Kullanıcının açıkça seçtiği sağlayıcı: uyarıyla çalışır, ücretli API'ye asla geçmez. */
  async function ensureExplicit(run: Run, id: ProviderId): Promise<void> {
    const h = await health(id, run.signal);
    if (h.authMode === 'api') throw new Error(`${id} API anahtarıyla girişli; ücretli kullanım engellendi`);
    if (!h.available) info(`Uyarı: ${id} kullanılamıyor görünüyor${h.reason ? ` (${h.reason})` : ''}`);
    else if (near(id)) info(`Uyarı: ${id} kotası %${QUOTA_LIMIT} üzerinde`);
  }

  // --- Dosyalar ---
  function sent(slices: readonly FileSlice[]): void {
    const refs = new Set([...store.current().sentRefs, ...slices.map((s) => s.ref)]);
    store.set({ sentRefs: [...refs] });
  }

  async function read(run: Run, refs: readonly string[]): Promise<FileSlice[]> {
    return Promise.all([...new Set(refs)].map((ref) => abortable(
      workspace.read(ref).catch((error) => { throw new Error(`@${ref} okunamadı: ${errorText(error)}`); }),
      run.signal,
    )));
  }

  /** log ve logAt birlikte büyür ve birlikte kırpılır. */
  function logged(id: string, lines: readonly string[]) {
    const task = store.current().tasks.find((t) => t.id === id);
    const now = Date.now();
    return {
      log: [...(task?.log ?? []), ...lines].slice(-MAX_LOG),
      logAt: [...(task?.logAt ?? []), ...lines.map(() => now)].slice(-MAX_LOG),
    };
  }

  // --- Tek sağlayıcı çağrısı ---
  /** Yeni oturumun başı: projenin haritası ve CLI'ın yüklemediği yönergeler. İlk mesajdadır; sistem istemi ve önbellek değişmez. */
  async function opening(provider: Provider, desk: string): Promise<string> {
    const [rules, files] = await Promise.all([missingRules(desk, provider.rules?.() ?? []), listFiles(desk).catch(() => [])]);
    return [files.length ? block('HARITA', 'proje dosyaları', projectMap(files)) : '', ...rules.map((r) => block('KURAL', r.name, r.text))].filter(Boolean).join('\n\n');
  }
  async function invoke(
    run: Run, id: ProviderId, request: Request, on: { tool?: () => void; delta?: (text: string) => void } = {},
  ): Promise<Outcome> {
    const provider = providers.get(id);
    if (!provider) return { type: 'error', code: 'unsupported', message: `${id} sağlayıcısı yok` };
    const start = Date.now();
    const taskNow = () => store.current().tasks.find((t) => t.id === request.taskId);
    // Bir görev birden çok çağrı yapabilir (dosya isteme, ek bağlam, onarım): kullanım toplanır.
    const earlier = taskNow()?.usage;
    const prompt = request.sessionId ? request.prompt : [await opening(provider, request.desk), request.prompt].filter(Boolean).join('\n\n');
    let firstTokenMs: number | null = null;
    let tools = 0;
    let tokens: Usage | undefined;
    const outcome = await call(
      provider, { ...request, prompt, timeoutMs: TIMEOUT_MS }, run.signal,
      (event) => {
        if (event.type === 'delta') {
          firstTokenMs ??= Date.now() - start;
          on.delta?.(event.text);
        } else if (event.type === 'model') store.task(request.taskId, { model: event.name });
        else if (event.type === 'usage') {
          tokens = event.usage;
          store.task(request.taskId, { usage: sum(earlier, event.usage) });
        } else if (event.type === 'tool') {
          tools++;
          on.tool?.();
          const line = `${event.name} ${event.detail}`.replace(/\s+/g, ' ').trim().slice(0, 300);
          store.task(request.taskId, logged(request.taskId, [line]));
        }
      },
    );
    // Ajan kendi kopyasının tam yolunu yazabilir; kullanıcı için anlamlı olan projeye göreli yoldur.
    if (outcome.type === 'done') outcome.text = relativeTo(request.desk, outcome.text);
    metrics.record({
      provider: id, model: request.model ?? null, effort: request.effort ?? null, mode: run.kind,
      run: store.current().runStartedAt ?? start, step: stepOf(run.kind, request.taskId), tools, firstTokenMs, totalMs: Date.now() - start, tokens: tokens ?? null, result: outcome.type === 'error' ? outcome.code : outcome.type,
    });
    return outcome;
  }

  const effortsOf = (id: ProviderId, model: string | undefined): readonly Effort[] =>
    store.current().catalog[id]?.find((m) => m.id === model)?.efforts ?? providers.get(id)?.capabilities.efforts ?? [];
  /** İstenen düzey; modelde yoksa en yüksek düzeyi; model efor almıyorsa undefined. */
  function supported(id: ProviderId, model: string | undefined, effort: Effort): Effort | undefined {
    const efforts = effortsOf(id, model);
    return efforts.includes(effort) ? effort : efforts.at(-1);
  }
  /** Ajanın sabit ayarları. Kullanıcının seçimi şefinkinden önce gelir; ikisi de yoksa CLI'ın kendi ayarı geçerlidir. */
  function profile(run: Pick<Run, 'efforts' | 'models'>, id: ProviderId, planned?: Effort): Profile {
    const model = run.models[id];
    const wanted = run.efforts[id] ?? planned;
    const effort = wanted && supported(id, model, wanted);
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), system: SYSTEM };
  }
  function chiefProfile({ chief, efforts }: Pick<Run, 'chief' | 'efforts'>): Profile {
    const effort = supported(chief.id, chief.model, efforts.chief ?? efforts[chief.id] ?? CHIEF_EFFORT);
    return { ...(chief.model ? { model: chief.model } : {}), ...(effort ? { effort } : {}), system: SYSTEM };
  }
  function seatProfile(run: Pick<Run, 'efforts' | 'models' | 'council'>, id: ProviderId): Profile {
    const { model = run.models[id], effort = run.efforts[id] } = run.council[id] ?? {};
    return profile({ models: model ? { [id]: model } : {}, efforts: effort ? { [id]: effort } : {} }, id);
  }
  /** Görev birden çok tur sürebilir (düzeltme, yeniden denetim): süre ilk başlangıçtan sayılır. */
  const startTask = (id: string, effort: Effort | undefined) => store.task(id, {
    status: 'running', startedAt: store.current().tasks.find((t) => t.id === id)?.startedAt ?? Date.now(),
    endedAt: undefined, error: undefined, effort,
  }, true);

  const settings = () => {
    const { efforts, models, council, catalog } = store.current();
    return { efforts, models, council, chief: chiefOf(models, catalog) };
  };
  /** Seçili kipte sıradaki isteği ilk karşılayacak olanlar. */
  function nextUp(): { key: SessionKey; provider: ProviderId; desk: string; profile: Profile }[] {
    const { mode, target } = store.current();
    const now = settings();
    const { id } = now.chief;
    if (mode === 'orch') return [{ key: chiefKey(id), provider: id, desk: CHIEF_DESK, profile: chiefProfile(now) }];
    const known = store.current().health;
    const ids = mode === 'direct' ? [target] : mode === 'compare' ? PROVIDERS
      : seatsFor(now.council, (p) => (!known[p] || usable(known[p])) && !near(p));
    return ids.map((p) => ({ key: p, provider: p, desk: p, profile: mode === 'council' ? seatProfile(now, p) : profile(now, p) }));
  }
  /** Onların masasını ve sürecini istek gelmeden açar; model çağrısı yapmaz. */
  async function warmUp(only?: ProviderId): Promise<void> {
    const ready = () => {
      const { phase, health: known } = store.current();
      return closing || phase !== 'idle' ? [] : nextUp().filter(({ provider: id }) => (!only || id === only) && known[id] && usable(known[id]));
    };
    if (!ready().length) return;
    try {
      const { version } = await workspace.snapshot();
      await Promise.all(ready().map(async ({ key, provider, desk }) => {
        const path = await workspace.openDesk(desk, version);
        const still = ready().find((r) => r.key === key); // bu sırada iş başlamış veya hedef değişmiş olabilir
        const session = sessions.get(key);
        if (still) providers.get(provider)?.warm?.({ ...still.profile, desk: path, ...(session ? { sessionId: session.id } : {}) });
      }));
    } catch {
      // ısıtma yalnız hız içindir; gerçek hata istekte görünür
    }
  }
  /** Ajanların ve şefin ana oturumları dışındaki bekleyen süreçleri kapatır. */
  function releaseIdle(): void {
    for (const [id, provider] of providers) provider.release?.([id, chiefKey(id)].flatMap((key) => sessions.get(key)?.id ?? []));
  }

  function finishTask(id: string, outcome: Outcome, text?: string): void {
    store.task(id, {
      status: outcome.type,
      endedAt: Date.now(),
      ...(text ? { text } : {}),
      ...(outcome.type === 'error' ? { error: describe(outcome) } : {}),
    }, true);
  }

  /**
   * Şemaya uyan yanıt. Şema istemdedir; süren oturumun cache'ini bozmayan sağlayıcıya ayrıca bayrakla verilir.
   * check'in bulduğu sorunlar dahil en çok iki onarım, aynı oturumda. Görevi bitirmek çağırana aittir.
   */
  async function structured<T>(run: Run, id: string, provider: ProviderId, input: Omit<Ask, 'toSummary'> & {
    schema: z.ZodType<T>; json: JsonSchema; check?: (value: T) => string[];
  }): Promise<{ value?: T; outcome: Outcome }> {
    startTask(id, input.profile.effort);
    const flag = providers.get(provider)?.capabilities.schemaInSession ? { schema: input.json } : {};
    let { prompt, link } = input;
    for (let repairs = 0; ;) {
      const outcome = await invoke(run, provider, { taskId: id, ...input.profile, desk: input.desk, ...flag, ...link, prompt });
      if (outcome.type !== 'done') return { outcome };
      link = linkTo(outcome);
      const parsed = input.schema.safeParse(outcome.structured ?? parseObject(outcome.text));
      const problems = parsed.success ? input.check?.(parsed.data) ?? [] : [issuesOf(parsed.error)];
      if (parsed.success && !problems.length) return { value: parsed.data, outcome };
      if (repairs++ === 2 || !link.sessionId) return { outcome: protocolError(`geçersiz yanıt: ${problems.join('; ').slice(0, 300)}`) };
      prompt = repairInstruction(problems.join('; '));
    }
  }

  /** Bir ajanın masasında bir tur: yanıt akar, araçlar kaydedilir. */
  async function answer(run: Run, id: string, provider: ProviderId, input: Ask): Promise<Outcome> {
    startTask(id, input.profile.effort);
    // Aynı görevin ikinci turunda (denetim düzeltmesi) metin baştan yazılır.
    store.task(id, { text: '' });
    let wrote = false;
    let gap = false; // araçtan önceki ara metin ile sonraki yanıt bitişmesin
    const outcome = await invoke(run, provider, { taskId: id, ...input.profile, desk: input.desk, ...input.link, prompt: input.prompt }, {
      tool: () => { gap = wrote; },
      delta: (text) => {
        const chunk = gap ? `\n\n${text}` : text;
        gap = false;
        wrote = true;
        store.append(id, chunk);
        if (input.toSummary) store.append(null, chunk);
      },
    });
    finishTask(id, outcome, outcome.type === 'done' ? outcome.text : undefined);
    return outcome;
  }

  // --- Masalar ---
  /** Son söylenen veri uyarısı; değişmedikçe yinelenmez. */
  let told = '';
  async function snapshot(run: Run): Promise<string> {
    const { version, data, skipped } = await abortable(workspace.snapshot(), run.signal);
    const names = (list: readonly string[]) => `${list.slice(0, 3).join(', ')}${list.length > 3 ? ` +${list.length - 3}` : ''}`;
    const notes = [
      data.length ? `Veri, ajanlara yalnız kopya olarak verildi; oradaki değişiklik projene dönmez: ${names(data)}` : '',
      skipped.length ? `Ajanlara verilmeyen: ${names(skipped)}` : '',
    ].filter(Boolean);
    if (notes.join() !== told && notes.length) info(notes.join('\n'));
    told = notes.join();
    return version;
  }
  /** Masadaki değişikliği sürüm yapar; key verilirse o oturum klasörü son olarak bu haliyle görmüştür. */
  async function save(taskId: string, desk: string, title: string, key?: SessionKey): Promise<string> {
    const { version, files, left } = await workspace.save(desk, title);
    store.task(taskId, {
      ...(files.length ? { changed: files.length } : {}),
      ...(left.length ? { notice: `Alınmadı (gizli, büyük veya sembolik bağ): ${left.join(', ')}` } : {}),
    }, true);
    const session = key && sessions.get(key);
    if (session) sessions.set(key, { ...session, version });
    return version;
  }

  // --- Oturumlar ---
  function historyFor(taskId: string, turns: readonly Turn[]): string {
    const { text, note } = historyBlock(turns);
    if (note) store.task(taskId, { notice: note }, true);
    return text;
  }

  /**
   * Ajanın (veya şefin) konuşma boyunca süren oturumunda bir tur. İşe görmediği turlar ve o zamandan beri değişen dosyalar verilir.
   * CLI oturumu bulamadıysa istek hiç çalışmamıştır: geçmişle birlikte yeni oturumda bir kez daha sorulur.
   */
  async function converse(run: Run, talk: Talk, work: (link: Link, history: string, moved: readonly string[]) => Promise<Outcome>): Promise<Outcome> {
    const { key, provider, taskId, base, model = null } = talk;
    const turns = store.current().history;
    let session = providers.get(provider)?.capabilities.resume ? sessions.get(key) : undefined;
    if (session) {
      const { context = 0, at = 0 } = session;
      const cold = Date.now() - at > WARM_MS;
      if (run.kind === 'orch' || run.kind === 'council') {
        if (context > RESTART_CONTEXT && (cold || (session.model ?? null) !== model)) session = undefined;
      } else if (cold && context > LONG_CONTEXT) {
        info(`Uyarı: ${key} konuşması uzun (~${Math.round(context / 1000)} bin token) ve önbelleği soğudu; yeni konuda /new daha ucuzdur`);
      }
    }
    const moved = session?.version ? await workspace.changed(session.version, base) : [];
    let outcome = await work(session ? { sessionId: session.id } : {}, [historyFor(taskId, unseen(turns, session, key)), changedNote(moved)].filter(Boolean).join('\n\n'), moved);
    if (session && outcome.type === 'error' && outcome.code === 'session_lost') {
      if (sessions.get(key) === session) sessions.delete(key);
      store.task(taskId, { error: undefined, endedAt: undefined, notice: undefined }, true);
      outcome = await work({}, historyFor(taskId, turns), []);
    }
    if (outcome.type === 'done') {
      strikes.delete(key);
      const context = store.current().tasks.find((t) => t.id === taskId)?.usage?.context;
      if (outcome.sessionId) sessions.set(key, { id: outcome.sessionId, seen: turns.length + 1, at: Date.now(), model, version: base, ...(context ? { context } : {}) });
    } else if (outcome.type === 'error' && SUSPECT.includes(outcome.code)) {
      const count = (strikes.get(key) ?? 0) + 1;
      strikes.set(key, count);
      if (count > 1) {
        strikes.delete(key);
        sessions.delete(key);
      }
    }
    return outcome;
  }

  /** Değişiklik varsa diff onaya gelir; çakışması çözülmemiş dosya varsa uygulanamaz. */
  async function openReview(run: Run, result: Result, unresolved: readonly string[] = []): Promise<void> {
    if (result.version === result.base) return;
    const found = await abortable(workspace.review(result.base, result.version), run.signal);
    if (!found.files.length) return;
    offered = { result, at: Date.now(), review: { ...found, conflicts: unresolved.map((path) => ({ path, reason: 'birleştirme çakışması çözülemedi' })) } };
    store.set({ review: offered.review, phase: 'review', decision: 'pending' }, true);
  }

  /** İncelenen sonucu sahibi, kullanıcının notuna göre aynı oturum ve masada düzeltir. Diff yine projenin ilk haline göre çıkar. */
  async function correct(run: Run, { result }: NonNullable<typeof offered>, note: string): Promise<boolean> {
    const { key, provider, desk, profile: mine, version } = result;
    store.set({ tasks: [view(provider, provider, 'Düzeltme')] }, true);
    const outcome = await converse(run, { key, provider, taskId: provider, model: mine.model, base: version }, async (link, history) => {
      const path = await abortable(workspace.openDesk(desk, version), run.signal);
      return answer(run, provider, provider, { profile: mine, desk: path, link, prompt: requestPrompt({ history, instruction: correctionPrompt(note) }), toSummary: true });
    });
    if (outcome.type !== 'done') return false;
    store.set({ summary: outcome.text }, true);
    const next = { ...result, version: await save(provider, desk, titleOf(note), key) };
    const unresolved = await workspace.unresolved(desk, (await workspace.changed(result.base, next.version)));
    await openReview(run, next, unresolved);
    return true;
  }

  // --- Modlar ---
  const displayText = (command: RunCommand) => (command.skill ? `/${command.skill} ${command.text}`.trim() : command.text);
  const promptOf = (command: RunCommand) => ({
    skill: skills.find((s) => s.name === command.skill),
    instruction: command.text || `${command.skill} skill'ini bu proje için uygula.`,
  });

  /** Seçilen ajanların her birine, kendi ana oturumunda ve masasında aynı istek. Projenin başlangıç sürümünü döndürür. */
  async function ask(run: Run, ids: readonly ProviderId[], command: RunCommand): Promise<string> {
    const slices = await read(run, command.refs);
    const base = await snapshot(run);
    await Promise.all(ids.map((id) => {
      const mine = profile(run, id);
      return converse(run, { key: id, provider: id, taskId: id, model: mine.model, base }, async (link, history) => {
        const desk = await abortable(workspace.openDesk(id, base), run.signal);
        const prompt = requestPrompt({ ...promptOf(command), slices, history });
        return answer(run, id, id, { profile: mine, desk, link, prompt, toSummary: ids.length === 1 });
      });
    }));
    return base;
  }

  async function direct(run: Run, target: ProviderId, command: RunCommand): Promise<void> {
    store.set({ tasks: [view(target, target, titleOf(displayText(command)))] }, true);
    await ensureExplicit(run, target);
    const base = await ask(run, [target], command);
    const task = store.current().tasks[0]!;
    if (task.error) fail(`${target} ${task.error}${task.error.startsWith('quota') ? ' Konuşma başka ajanla kaldığı yerden sürer, ör. /' + PROVIDERS.find((id) => id !== target && !near(id)) + ' devam et' : ''}`);
    if (task.status !== 'done') return;
    if (task.text) store.set({ summary: task.text }, true);
    const version = await save(target, target, titleOf(command.text), target);
    await openReview(run, { key: target, provider: target, desk: target, profile: profile(run, target), base, version });
  }

  async function compare(run: Run, command: RunCommand): Promise<void> {
    const states = await Promise.all(PROVIDERS.map(async (id) => [id, await health(id, run.signal)] as const));
    const ids = states.filter(([, h]) => usable(h)).map(([id]) => id);
    if (!ids.length) throw new Error('Kullanılabilir sağlayıcı yok');
    store.set({ tasks: ids.map((id) => view(id, id, titleOf(command.text))) }, true);
    const full = ids.filter(near);
    if (full.length) info(`Uyarı: kota %${QUOTA_LIMIT} üzerinde: ${full.join(', ')}`);
    await ask(run, ids, command);
    if (run.signal.aborted) return;
    for (const { id } of store.current().tasks.filter((t) => t.status === 'done')) {
      await save(id, id, 'karşılaştırma', id as ProviderId);
      if (store.current().tasks.find((t) => t.id === id)?.changed) store.task(id, { notice: 'Dosya da değiştirdi; /compare\'de uygulanmaz, bu ajanı seçip iste' });
    }
    store.set({ summary: collect(store.current().tasks) }, true);
  }

  // --- Ekip: /orch ve /konsey ---
  const kit: Kit = {
    store, workspace, info, fail, errorText, abortable, view, finishTask, read, snapshot, save, answer, structured, openReview, profile, chiefProfile, seatProfile, converse,
    random: options.random ?? Math.random, graceMs: options.graceMs ?? 60_000,
    takesFiles: (id) => providers.get(id)?.capabilities.takesFiles ?? false, fits: (id) => !near(id), tight: (id) => isTight(store.current().quotas[id]),
    async backupChief(run: Run): Promise<Chief | undefined> {
      const id = CHIEFS.find((c) => c !== run.chief.id)!;
      if (near(id) || run.spent.has(id) || !usable(await health(id, run.signal))) return undefined;
      return { id, model: run.models[id] ?? (id === CHIEF ? 'opus' : undefined) };
    },
    check(run: Run): void {
      if (run.signal.aborted) throw new Cancelled();
    },
    /** Öneri yazacaklar ve iş yapabilecekler; şef kullanılamıyorsa hata. */
    async members(run: Run, council: boolean): Promise<{ seats: ProviderId[]; workers: ProviderId[] }> {
      // Açılışta sorulan kotalar gelmediyse kısa süre beklenir; iş kime verilecek buna bağlıdır.
      await Promise.race([firstQuotas, new Promise((done) => { setTimeout(done, QUOTA_WAIT_MS).unref(); })]);
      const states = await Promise.all(PROVIDERS.map(async (id) => [id, usable(await health(id, run.signal))] as const));
      const able = states.filter(([, ok]) => ok).map(([id]) => id);
      if (!able.includes(run.chief.id)) throw new Error(`Şef ${run.chief.id} kullanılamıyor (/model şef … ile değiştir)`);
      const fit = (id: ProviderId) => able.includes(id) && !near(id);
      const wanted = council ? seatsFor(run.council, fit) : [];
      const seats = wanted.filter((id) => able.includes(id));
      if (council && !seats.length) throw new Error('Konseyde kullanılabilir üye yok (ör. /konsey codex açık)');
      const workers = able.some(fit) ? able.filter(fit) : seats;
      if (!workers.length) throw new Error('İş verilebilecek ajan yok (kota)');
      const absent = council ? PROVIDERS.filter((id) => id !== RESERVE && !run.council[id]?.off && !seats.includes(id)) : [];
      const full = able.filter(near);
      const warnings = [
        absent.length ? `konseye katılamıyor: ${absent.join(', ')}${seats.includes(RESERVE) ? `; yerine ${RESERVE} katıldı` : ''}` : '',
        full.length ? `kota %${QUOTA_LIMIT} üzerinde: ${full.join(', ')}` : '',
      ].filter(Boolean);
      if (warnings.length) info(`Uyarı: ${warnings.join('; ')}`);
      return { seats, workers };
    },
  };
  const team = createTeam(kit);

  /** from: incelenen sonucun düzeltilmesi; olmazsa inceleme olduğu gibi geri gelir. */
  function start(command: RunCommand, from?: typeof offered): void {
    const { mode, target: current } = store.current();
    const kind = command.kind ?? mode;
    const target = command.target ?? current;
    const controller = new AbortController();
    abort = controller;
    const run: Run = { kind, signal: controller.signal, spent: new Set(), ...settings() };
    workspace.beginRun();
    const turns = allTurns(store.current());
    store.set({
      history: turns,
      target: command.persist ? target : current,
      mode: command.persist ? 'direct' : mode,
      phase: kind === 'orch' ? 'planning' : kind === 'council' ? 'proposing' : 'running',
      activeMode: kind, runStartedAt: Date.now(), prompt: displayText(command),
      sentRefs: [], tasks: [], summary: '', synthesized: undefined, decision: undefined, plan: undefined, review: undefined, message: undefined,
    }, true);

    running = (async () => {
      let corrected = false;
      try {
        if (from) corrected = await correct(run, from, command.text);
        else if (kind === 'direct') await direct(run, target, command);
        else if (kind === 'compare') await compare(run, command);
        else await team.run(run, command);
      } catch (error) {
        if (!(error instanceof Cancelled)) {
          for (const t of store.current().tasks.filter((t) => !isFinished(t))) {
            finishTask(t.id, { type: 'error', code: 'unknown', message: errorText(error) });
          }
          fail(errorText(error));
        }
      } finally {
        // İnceleme açılınca kullanıcı hemen karar verip yeni istek başlatmış olabilir; ekran artık onundur.
        if (abort === controller) {
          if (run.signal.aborted) {
            for (const t of store.current().tasks.filter((t) => !isFinished(t))) finishTask(t.id, { type: 'cancelled' });
            store.set({ phase: 'idle', review: undefined, message: { level: 'info', text: 'İptal edildi' } }, true);
          } else if (!['review', 'applying'].includes(store.current().phase)) store.set({ phase: 'idle' }, true);
          if (from && !corrected) {
            offered = from;
            store.set({ phase: 'review', review: from.review, decision: 'pending' }, true);
            fail('Düzeltme tamamlanamadı; önceki diff duruyor');
          }
          persist();
          releaseIdle();
        }
        if (!closing) void refreshQuotas();
      }
    })();
  }

  /** Önerinin sonucu geçmişe yazılır ve sonraki istekte ajana bildirilir. */
  function decide(decision: Exclude<Decision, 'pending'>): void {
    const { runStartedAt, activeMode = null } = store.current();
    if (offered && runStartedAt !== undefined) {
      const { result, review: { files }, at } = offered;
      const total = (key: 'added' | 'removed') => files.reduce((n, f) => n + f[key], 0);
      metrics.record({
        run: runStartedAt, mode: activeMode, decision, provider: result.provider,
        files: files.length, added: total('added'), removed: total('removed'), waitedMs: at - runStartedAt,
      });
    }
    offered = undefined;
    store.set({ phase: 'idle', review: undefined, decision }, true);
    persist();
  }
  /** Son uygulanan değişiklik geri alınır; hangi turda uygulandıysa geçmişte de öyle görünür. */
  async function undo(): Promise<void> {
    store.set({ phase: 'applying', message: undefined }, true);
    try {
      const result = await workspace.undo();
      if (!result) return info('Geri alınacak değişiklik yok');
      if (!result.ok) return fail(`Geri alınamadı: ${result.reason}`);
      const { history: turns, runStartedAt, decision } = store.current();
      const turn = turns.find((t) => t.at === result.at);
      store.set({
        history: turns.map((t) => (t === turn ? { ...t, decision: 'undone' as const } : t)),
        decision: runStartedAt === result.at ? 'undone' : decision,
      });
      metrics.record({ run: result.at, mode: turn?.mode ?? store.current().activeMode ?? null, decision: 'undone', files: result.files.length });
      info(`Geri alındı: ${result.files.join(', ')}`);
    } catch (error) {
      fail(`Geri alınamadı: ${errorText(error)}`);
    } finally {
      store.set({ phase: 'idle' }, true);
      persist();
    }
  }
  function discard(): void {
    if (store.current().phase !== 'review') return;
    decide('rejected');
    info('Değişiklikler reddedildi');
  }

  const withModels = (models: AppState['models']) => ({ models, chief: chiefName(models, store.current().catalog) });
  const modelNames = (id: ProviderId) => store.current().catalog[id]?.map((m) => m.id) ?? [];
  const hasModel = (id: ProviderId, name: string) => modelNames(id).includes(name) || (id === 'claude' && name.startsWith('claude-'));
  /** Listesi alınamamış ajanın adı denetlenemez; hatayı CLI verir. */
  const knownModel = (ids: readonly ProviderId[], name: string) => ids.some((id) => hasModel(id, name)) || ids.every((id) => !modelNames(id).length);
  const unknownModel = (ids: readonly ProviderId[], name: string) =>
    `Model bulunamadı: ${name}\n${ids.map((id) => `${id}: ${modelNames(id).join(', ') || 'liste alınamadı'}`).join('\n')}`;
  const seatText = (id: ProviderId, seats: AppState['council']) => {
    const { efforts, models } = store.current();
    const seat = seats[id];
    return `${id} ${seat?.off ? 'kapalı' : id === RESERVE && seat?.off === undefined ? 'yedek' : `${seat?.model ?? models[id] ?? 'auto'} · efor ${seat?.effort ?? efforts[id] ?? 'auto'}`}`;
  };
  function setSeat({ target, name, level, off }: Extract<Command, { type: 'seat' }>): void {
    const { council: seats, models } = store.current();
    let { model, effort, off: closed } = seats[target] ?? {};
    if (name && name !== 'auto' && !knownModel([target], name)) return fail(unknownModel([target], name));
    if (name) model = name === 'auto' ? undefined : name;
    if (level) {
      const wanted = level === 'auto' ? undefined : level;
      if (wanted && supported(target, model ?? models[target], wanted) !== wanted) {
        return fail(`${target} ${wanted} desteklemiyor: ${effortsOf(target, model ?? models[target]).join(', ') || 'bu model efor almıyor'}`);
      }
      effort = wanted;
    }
    if (off !== undefined) closed = off;
    else if (name ?? level) closed = false;
    const next = { ...seats, [target]: { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(closed || (closed === false && target === RESERVE) ? { off: closed } : {}) } };
    store.set({ council: next });
    info(councilText(next));
  }
  const councilText = (seats: AppState['council']) =>
    `Konsey: ${PROVIDERS.map((id) => seatText(id, seats)).join(' | ')}\nŞef: ${store.current().chief} · efor ${store.current().efforts.chief ?? 'auto'} (/model şef …, /effort şef …)`;

  function setModel({ slot, name }: Extract<Command, { type: 'model' }>): void {
    const state = store.current();
    const models = { ...state.models };
    let note = '';
    if (name) {
      const target = state.mode === 'direct' ? state.target : undefined;
      const has = (id: ProviderId) => hasModel(id, name);
      let slots: ModelSlot[];
      if (name === 'auto') slots = slot ? [slot] : target ? [target] : [...PROVIDERS, 'chief'];
      else {
        // Hedef yazılmadıysa: seçili ajanın modeli, değilse adı bilen ajan.
        const found = slot ?? (target && has(target) ? target : PROVIDERS.find(has));
        // Şef şemalı plan yazabilmeli: claude veya codex.
        const owners = found === 'chief' ? CHIEFS : found ? [found] : PROVIDERS;
        if (!found || !knownModel(owners, name)) return fail(unknownModel(owners, name));
        slots = [found];
      }
      for (const s of slots) {
        if (name === 'auto') delete models[s];
        else models[s] = name;
        if (s !== 'chief' && sessions.has(s) && models[s] !== state.models[s]) note = '\nKonuşma yeni modelle kaldığı yerden sürer.';
      }
      store.set(withModels(models));
      void warmUp();
    }
    info(`Model: ${PROVIDERS.map((id) => `${id} ${models[id] ?? 'auto'}`).join(' · ')} · şef ${chiefOf(models, state.catalog).model} (auto: CLI'ın kendi ayarı)${note}`);
  }

  function setEffort({ target, level }: Extract<Command, { type: 'effort' }>): void {
    const state = store.current();
    const ids: ModelSlot[] = target ? [target] : state.mode === 'direct' ? [state.target] : [...PROVIDERS];
    const efforts = { ...state.efforts };
    const chief = chiefOf(state.models, state.catalog);
    const owner = (slot: ModelSlot) => (slot === 'chief' ? chief : { id: slot, model: state.models[slot] });
    if (level) {
      const lacking = ids.filter((id) => level !== 'auto' && supported(owner(id).id, owner(id).model, level) !== level);
      if (lacking.length === ids.length && level !== 'auto') {
        return fail(`${ids.join(', ')} ${level} desteklemiyor: ${effortsOf(owner(ids[0]!).id, owner(ids[0]!).model).join(', ') || 'bu model efor almıyor'}`);
      }
      for (const id of ids) {
        const effort = level === 'auto' ? undefined : supported(owner(id).id, owner(id).model, level);
        if (effort) efforts[id] = effort;
        else delete efforts[id];
      }
      store.set({ efforts });
      void warmUp();
    }
    info(`Efor: ${PROVIDERS.map((id) => `${id} ${efforts[id] ?? 'auto'}`).join(' · ')} · şef ${efforts.chief ?? 'auto'} (auto: CLI'ın kendi ayarı; /orch ve /konsey görevlerinde şef high ve üstünden seçer)`);
  }

  return {
    getSnapshot: (): AppState => store.get(),
    subscribe: (fn) => store.subscribe(fn),

    submit(input) {
      if (closing) return;
      const command = parseCommand(input, skills);
      if (command.type === 'empty') return;
      const { phase } = store.current();
      if (phase === 'review') return fail('İnceleme açık: önce uygula (y), düzelt (d) veya reddet (n)');
      if (phase === 'applying') return fail('Değişiklikler uygulanıyor, bekleyin');
      const busy = phase !== 'idle';
      switch (command.type) {
        case 'invalid': return fail(command.message);
        case 'help': return info(HELP);
        case 'quit': return info('Çıkmak için Ctrl+C iki kez');
        case 'skills': return showSkills();
        case 'history':
          if (command.index === undefined) return showHistory();
          if (busy) return fail('Çalışma sürüyor; önce iptal edin');
          return openConversation(command.index);
        case 'set':
          store.set({ mode: command.mode, ...(command.target ? { target: command.target } : {}), message: undefined }, true);
          if (command.mode === 'council') info(councilText(store.current().council));
          return void warmUp();
        case 'effort': return setEffort(command);
        case 'seat': return setSeat(command);
        case 'approve': return team.answer(null) ? undefined : fail('Onay bekleyen plan yok');
        case 'undo':
          if (busy) return fail('Çalışma sürüyor; bitmesini bekleyin veya iptal edin');
          applying = undo();
          return;
        case 'proceed': return team.proceed() ? undefined : fail('Beklenen öneri yok veya henüz hiçbir öneri hazır değil');
        case 'model': return setModel(command);
        case 'new':
          if (busy) return fail('Çalışma sürüyor; önce iptal edin');
          sessions.clear();
          strikes.clear();
          history.release();
          conversationId = history.newId();
          void loadFiles();
          store.set({ history: [], ...BLANK, message: { level: 'info', text: 'Yeni konuşma (eskiler: /history)' } }, true);
          releaseIdle();
          return void warmUp();
        case 'run':
          if (busy) return fail('Çalışma sürüyor; bitmesini bekleyin veya iptal edin');
          return start(command);
      }
    },

    /** İncelemede iptal = reddet (arayüz Ctrl+C'yi buraya yollar). Uygulama yarıda kesilmez. */
    cancel() {
      if (store.current().phase === 'review') discard();
      else abort?.abort();
    },

    answerPlan(note) {
      const { phase, plan } = store.current();
      if (phase !== 'approval') return;
      const text = note.trim();
      if (!text && plan?.questions) return fail('Önce soruları yanıtla; yine de onaylamak için /onay');
      store.set({ message: undefined });
      team.answer(text || null);
    },

    approve(diffHash) {
      const { phase, review } = store.current();
      if (phase !== 'review' || !review) return;
      if (review.conflicts.length) return fail('Çakışma var, uygulanamaz; düzelt (d) veya reddet (n)');
      if (diffHash !== review.diffHash) return fail('Onay güncel diff ile eşleşmiyor');
      store.set({ phase: 'applying', message: undefined }, true);
      applying = (async () => {
        let decision: 'applied' | 'failed' = 'failed';
        try {
          const result = await workspace.apply(review, diffHash, store.current().runStartedAt);
          if (result.ok) decision = 'applied';
          if (result.ok) info(`Uygulandı: ${result.files.join(', ')}`);
          else fail(`Uygulanamadı: ${result.reason}${result.rolledBack ? ' (geri alındı)' : ''}`);
        } catch (error) {
          fail(`Uygulanamadı: ${errorText(error)}`);
        } finally {
          decide(decision);
        }
      })();
    },

    reject: discard,

    revise(note) {
      const from = offered;
      const text = note.trim();
      if (store.current().phase !== 'review' || !from || !text) return;
      decide('revised');
      start({ type: 'run', kind: 'direct', text, refs: [] }, from);
    },

    dispose() {
      closing ??= (async () => {
        abort?.abort();
        await Promise.allSettled([running, applying]); // süren yazma yarıda bırakılmaz
        await Promise.allSettled(options.providers.map((p) => p.dispose()));
        await Promise.allSettled([metrics.flush(), workspace.dispose()]);
        history.release();
        store.dispose();
      })();
      return closing;
    },
  };
}
