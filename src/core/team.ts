import {
  ALERTS, PlanSchema, VerdictSchema,
  type FileSlice, type JsonSchema, type Plan, type ProviderId, type Task, type TaskView, type Verdict, type Workspace,
} from '../contracts/index.js';
import type { z } from 'zod';
import type { Outcome } from './call.js';
import { deskFiles } from '../workspace/context.js';
import { validatePlan } from './plan.js';
import { chiefKey, type SessionKey } from './history.js';
import { changedNote, requestPrompt, type Result } from './prompts.js';
import { linkTo, type Ask, type Chief, type Link, type Profile, type Run, type Result as Offer, type RunCommand, type Talk } from './run.js';
import { runDag } from './scheduler.js';
import type { createStore } from './store.js';
import {
  finalPrompt, fixPrompt, PLAN_JSON, planPrompt, proposalInstruction, renderPlan, reviewPrompt, revisePrompt, VERDICT_JSON, verdictText, workPrompt,
  type Worker,
} from './team-prompts.js';

/** Denetleyicinin ekibe verdiği işlevler. */
export interface Kit {
  store: ReturnType<typeof createStore>;
  workspace: Workspace;
  info(text: string): void;
  fail(text: string): void;
  errorText(error: unknown): string;
  abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T>;
  /** İptal edildiyse çalışmayı sonlandırır. */
  check(run: Run): void;
  random(): number;
  graceMs: number;
  view(id: string, provider: ProviderId, title: string, dependsOn?: readonly string[]): TaskView;
  finishTask(id: string, outcome: Outcome, text?: string): void;
  read(run: Run, refs: readonly string[]): Promise<FileSlice[]>;
  /** Projenin anlık görüntüsü: bütün masaların ortak başlangıcı. */
  snapshot(run: Run): Promise<string>;
  members(run: Run, council: boolean): Promise<{ seats: ProviderId[]; workers: ProviderId[] }>;
  /** Kotası yeni iş almaya yeter mi; tight: yeter ama bu hızla sıfırlanmadan biter. */
  fits(id: ProviderId): boolean;
  tight(id: ProviderId): boolean;
  /** Şefin kotası biterse yerine geçebilecek olan. */
  backupChief(run: Run): Promise<Chief | undefined>;
  profile(run: Pick<Run, 'efforts' | 'models'>, id: ProviderId, planned?: Task['effort']): Profile;
  seatProfile(run: Run, id: ProviderId): Profile;
  chiefProfile(run: Run): Profile;
  /** Konuşma boyunca süren oturumda bir tur; history yalnız oturumun görmediklerini taşır. */
  converse(run: Run, talk: Talk, work: (link: Link, history: string, moved: readonly string[]) => Promise<Outcome>): Promise<Outcome>;
  takesFiles(id: ProviderId): boolean;
  answer(run: Run, id: string, provider: ProviderId, input: Ask): Promise<Outcome>;
  structured<T>(run: Run, id: string, provider: ProviderId, input: Omit<Ask, 'toSummary'> & {
    schema: z.ZodType<T>; json: JsonSchema; check?: (value: T) => string[];
  }): Promise<{ value?: T; outcome: Outcome }>;
  /** Masadaki değişikliği sürüm yapar, alınmayan dosyaları görevde bildirir. */
  save(taskId: string, desk: string, title: string, key?: SessionKey): Promise<string>;
  openReview(run: Run, result: Offer, unresolved?: readonly string[]): Promise<void>;
}

/** Konsey üyesi. late: yalnız süresi doldu; önerisi yoktur ama iş yapabilir. */
interface Seat { label: string; provider: ProviderId; profile: Profile; text?: string; late?: boolean }
/** Bir ajanın iş yaptığı masa. key: konuşma boyunca süren oturum; yoksa (paralel ikinci iş) session yalnız bu işe aittir. */
interface Lane { desk: string; key?: SessionKey; session: Link; version?: string; used: boolean; busy: boolean }

/** Şefin masası: planı burada yapar, sonuçlar burada birleşir. */
export const CHIEF_DESK = 'sef';
const PARALLEL = 2;
const LABELS = 'ABCDEF';
const problemOf = (outcome: Outcome): string => (outcome.type === 'error' ? `${outcome.code}: ${outcome.message}` : 'iptal edildi');
const list = (title: string, lines: readonly string[]): string => (lines.length ? `${title}\n${lines.map((l) => `- ${l}`).join('\n')}\n\n` : '');

/**
 * Şefli iş, tek motor. /orch: plan → paralel iş → birleştirme. /konsey: önce bağımsız öneriler, sonra kullanıcının plan onayı.
 * Model çağrısı yalnız iş üretir: tek görevde birleştirme çağrısı yoktur, bağımsız denetim yalnız riskli planda bir kez yapılır.
 */
export function createTeam(kit: Kit) {
  const { store, workspace } = kit;
  let answerPlan: ((note: string | null) => void) | undefined;
  let stopWaiting: AbortController | undefined;

  const addTasks = (views: readonly TaskView[]) => store.set({ tasks: [...store.current().tasks, ...views] }, true);
  const taskOf = (id: string) => store.current().tasks.find((t) => t.id === id);

  /** Ajan hizmet dışı mı kaldı: aynı işi başkası sürdürebilir. */
  function isSpent(run: Run, provider: ProviderId, outcome: Outcome): boolean {
    if (outcome.type === 'error' && ['quota', 'auth'].includes(outcome.code)) run.spent.add(provider);
    return run.spent.has(provider);
  }
  const handOver = (taskId: string, from: ProviderId, to: ProviderId): void =>
    store.task(taskId, { provider: to, model: undefined, error: undefined, endedAt: undefined, text: '', notice: `${from} sürdüremedi (kota veya giriş); iş ${to} ajanına geçti` }, true);

  /** Şefin oturumunda bir tur. Şefin kotası biterse şeflik bu çalışma için ötekine geçer; yeni şef konuşmayı geçmişten alır. */
  async function asChief(run: Run, taskId: string, base: string, work: (link: Link, history: string) => Promise<Outcome>): Promise<Outcome> {
    const ask = () => kit.converse(run, { key: chiefKey(run.chief.id), provider: run.chief.id, taskId, model: run.chief.model, base }, work);
    const known = run.spent.has(run.chief.id);
    const outcome = known ? undefined : await ask();
    if (outcome && (outcome.type === 'done' || !isSpent(run, run.chief.id, outcome) || run.signal.aborted)) return outcome;
    const backup = await kit.backupChief(run);
    if (!backup) return outcome ?? ask();
    handOver(taskId, run.chief.id, backup.id);
    kit.info(`Uyarı: ${run.chief.id} şefliği sürdüremedi; bu işin şefi ${backup.id}`);
    run.chief = backup;
    return ask();
  }

  /**
   * Üyeler birbirini görmeden önerir. En az iki öneri hazırsa kalanlar, o ana kadar geçen süre kadar daha beklenir:
   * tek yavaş üye bütün konseyi tutmasın.
   */
  async function propose(run: Run, seats: readonly Seat[], command: RunCommand, base: string, slices: FileSlice[]): Promise<void> {
    const stop = new AbortController();
    stopWaiting = stop;
    const waiting: Run = { ...run, signal: AbortSignal.any([run.signal, stop.signal]) };
    const started = Date.now();
    let late: NodeJS.Timeout | undefined;
    await Promise.all(seats.map(async ({ label, provider, profile }, i) => {
      let outcome: Outcome;
      try {
        const desk = await workspace.openDesk(provider, base);
        outcome = await kit.converse(waiting, { key: provider, provider, taskId: label, model: profile.model, base }, (link, history) =>
          kit.answer(waiting, label, provider, { profile, desk, link, prompt: requestPrompt({ history, slices, instruction: proposalInstruction(command.text) }) }));
      } catch (error) {
        outcome = waiting.signal.aborted ? { type: 'cancelled' } : { type: 'error', code: 'unknown', message: kit.errorText(error) };
        kit.finishTask(label, outcome);
      }
      if (outcome.type === 'done' && outcome.text.trim()) seats[i]!.text = outcome.text;
      else if (outcome.type === 'cancelled' && !run.signal.aborted) seats[i]!.late = true;
      if (seats.filter((s) => s.text).length === 2) late ??= setTimeout(() => stop.abort(), Math.max(kit.graceMs, Date.now() - started));
    })).finally(() => {
      clearTimeout(late);
      stopWaiting = undefined;
    });
    kit.check(run);
    if (!seats.some((s) => s.text)) throw new Error('Hiçbir üye öneri yazamadı');
    const lost = seats.filter((s) => !s.text).map((s) => s.provider);
    if (lost.length) kit.info(`Uyarı: plan ${lost.join(' ve ')} önerisi olmadan yapılıyor`);
  }

  /** Plan; konseyde veya soru varsa kullanıcı onaylayana kadar şef düzeltir. */
  async function decide(run: Run, base: string, workers: readonly Worker[], first: (history: string) => string): Promise<Plan> {
    const desk = await workspace.openDesk(CHIEF_DESK, base);
    addTasks([kit.view('chief', run.chief.id, 'Şef: plan')]);
    let revision: { note: string; plan: string } | undefined;
    for (;;) {
      store.set({ phase: 'planning', plan: undefined }, true);
      let plan: Plan | undefined;
      const outcome = await asChief(run, 'chief', base, async (link, history) => {
        // Oturum yeniyse (şef değişti veya CLI oturumu bulamadı) düzeltilecek planı da görmesi gerekir.
        const prompt = !revision ? first(history) : link.sessionId ? revisePrompt(revision.note)
          : [first(history), `Bu istek için hazırlanmış plan:\n${revision.plan}`, revisePrompt(revision.note)].join('\n\n');
        const result = await kit.structured(run, 'chief', run.chief.id, {
          profile: kit.chiefProfile(run), desk, link, prompt, schema: PlanSchema, json: PLAN_JSON, check: (value) => validatePlan(value, workers),
        });
        plan = result.value;
        return result.outcome;
      });
      kit.check(run);
      if (!plan) throw new Error(`Şef ${problemOf(outcome)}`);
      const text = renderPlan(plan, workers);
      kit.finishTask('chief', outcome, text);
      if (!plan.questions.length && (run.kind !== 'council' || !plan.tasks.length)) {
        if (plan.tasks.length) store.set({ plan: { text, questions: 0 } });
        return plan;
      }
      store.set({ phase: 'approval', plan: { text, questions: plan.questions.length } }, true);
      const note = await kit.abortable(new Promise<string | null>((resolve) => { answerPlan = resolve; }), run.signal)
        .finally(() => { answerPlan = undefined; });
      if (note === null) return plan;
      revision = { note, plan: text };
    }
  }

  /** Görevler paralel; her ajan kendi masasında yapar ve kendi değişikliğini dener. */
  async function execute(run: Run, plan: Plan, base: string, workers: readonly Worker[], seats: readonly Seat[]) {
    const results = new Map<string, { provider: ProviderId; text: string; version: string; lane: Pick<Offer, 'key' | 'provider' | 'desk' | 'profile'> }>();
    const lanes = new Map<ProviderId, Lane[]>();
    const providerOf = (task: Task) => workers.find((w) => w.label === task.worker)!.provider;
    addTasks(plan.tasks.map((t) => kit.view(t.id, providerOf(t), t.title, t.dependsOn)));

    // Şef kendine düşen işi planladığı oturumda yapar: projeyi okudu, ikinci kez okumaz ve birleştirirken kendi parçasını bilir.
    const { chief } = run;
    const own = run.kind === 'orch' && (run.models[chief.id] ?? chief.model) === chief.model;
    if (own) lanes.set(chief.id, [{ desk: CHIEF_DESK, key: chiefKey(chief.id), session: {}, used: true, busy: false }]);

    const take = (provider: ProviderId): Lane => {
      const mine = lanes.get(provider) ?? [];
      lanes.set(provider, mine);
      let lane = mine.find((l) => !l.busy);
      if (!lane) {
        lane = mine.length ? { desk: `${provider}-${mine.length + 1}`, session: {}, used: false, busy: false }
          : { desk: provider, key: provider, session: {}, used: seats.some((s) => s.provider === provider), busy: false };
        mine.push(lane);
      }
      lane.busy = true;
      return lane;
    };

    /** Planın seçtiği ajan; hizmet dışı kaldıysa payı en rahat olan öteki. */
    const available = (wanted: ProviderId): ProviderId | undefined => (!run.spent.has(wanted) ? wanted
      : workers.map((w) => w.provider).filter((id) => !run.spent.has(id) && kit.fits(id)).sort((a, b) => Number(kit.tight(a)) - Number(kit.tight(b)))[0]);

    /** Bir ajanın denemesi. left: önceki ajanın yarım bıraktığı değişiklik. */
    async function attempt(task: Task, provider: ProviderId, left: string): Promise<{ outcome: Outcome; left: string }> {
      const lane = take(provider);
      const profile = kit.profile(own && provider === chief.id ? { ...run, models: { ...run.models, [provider]: chief.model } } : run, provider, task.effort);
      try {
        const desk = await workspace.openDesk(lane.desk, lane.version ?? base);
        const needed = task.dependsOn.map((id) => ({ id, ...results.get(id)! }));
        const conflicts = await workspace.merge(lane.desk, needed.map((r) => r.version));
        // Masanın gerçek başlangıcı: ajan, bildiği dosyalardan hangisini başkasının değiştirdiğini öğrenir.
        const start = needed.length ? (await workspace.save(lane.desk, 'önceki görevler')).version : lane.version ?? base;
        const work = async (link: Link, history: string, moved: readonly string[]) => kit.answer(run, task.id, provider, {
          profile, desk, link,
          prompt: workPrompt({
            // Ajanın bilmediği veya eskiyen görev dosyaları hazır gelir: okumak için ayrı adım harcamaz.
            files: kit.takesFiles(provider) ? await deskFiles(desk, link.sessionId ? task.files.filter((f) => moved.includes(f)) : task.files) : [],
            task, plan, history, left, fresh: !lane.used || !link.sessionId, conflicts, results: needed.map((r) => ({ label: r.id, text: r.text })),
          }),
        });
        const alone = (link: Link, moved: readonly string[]) => work(link, changedNote(moved), moved);
        const outcome = lane.key ? await kit.converse(run, { key: lane.key, provider, taskId: task.id, model: profile.model, base: start }, work)
          : await alone(lane.session, lane.version ? await workspace.changed(lane.version, start) : []);
        if (outcome.type !== 'done') {
          // Yarım iş yeni ajana diff olarak gider, dosyalarına karışmaz: derlenmeyen kodu ayıklamak zorunda kalmasın.
          const half = isSpent(run, provider, outcome) ? await workspace.save(lane.desk, 'yarım kalan') : undefined;
          return { outcome, left: half?.files.length ? (await workspace.review(start, half.version)).diff : left };
        }
        lane.session = linkTo(outcome);
        lane.used = true;
        lane.version = await kit.save(task.id, lane.desk, task.title, lane.key);
        results.set(task.id, { provider, text: outcome.text, version: lane.version, lane: { key: lane.key ?? provider, provider, desk: lane.desk, profile } });
        return { outcome, left: '' };
      } catch (error) {
        const outcome: Outcome = run.signal.aborted ? { type: 'cancelled' } : { type: 'error', code: 'unknown', message: kit.errorText(error) };
        kit.finishTask(task.id, outcome);
        return { outcome, left };
      } finally {
        lane.busy = false;
      }
    }

    const runTask = async (task: Task): Promise<boolean> => {
      let left = '';
      let provider = providerOf(task);
      for (let next = available(provider); next; next = available(provider)) {
        if (next !== provider) handOver(task.id, provider, next);
        provider = next;
        const tried = await attempt(task, provider, left);
        if (tried.outcome.type === 'done') return true;
        if (!isSpent(run, provider, tried.outcome) || run.signal.aborted) return false;
        left = tried.left;
      }
      return false;
    };
    await runDag(plan.tasks.map((t) => ({ ...t, provider: providerOf(t) })), runTask, (task, why) => store.task(task.id, { status: why }, true), run.signal, PARALLEL);
    return results;
  }

  /** Riskli sonuca, işi yapmamış bir modelin tek bakışı; bulgu varsa şef bir kez düzeltir. */
  async function independentReview(
    run: Run, command: RunCommand, plan: Plan, base: string, version: string, workers: readonly Worker[], authors: ReadonlySet<ProviderId>,
  ): Promise<{ version: string; issues: Verdict['issues']; reply?: string }> {
    const outside = workers.filter((w) => w.provider !== run.chief.id);
    const reviewer = outside.find((w) => !authors.has(w.provider)) ?? outside[0];
    if (!reviewer) {
      kit.info('Uyarı: riskli işi denetleyecek ikinci bir model yok; diff\'i dikkatle inceleyin');
      return { version, issues: [] };
    }
    addTasks([kit.view('review', reviewer.provider, 'Bağımsız denetim')]);
    const { diff } = await workspace.review(base, version);
    const { value: verdict, outcome } = await kit.structured(run, 'review', reviewer.provider, {
      profile: kit.profile(run, reviewer.provider), desk: await workspace.openDesk(`${reviewer.provider}-denetim`, version), link: {},
      prompt: reviewPrompt({ request: command.text, risk: plan.risk, diff }), schema: VerdictSchema, json: VERDICT_JSON,
    });
    kit.check(run);
    kit.finishTask('review', outcome, verdict && verdictText(verdict));
    if (!verdict) {
      kit.info(`Uyarı: ${reviewer.provider} denetleyemedi (${problemOf(outcome)})`);
      return { version, issues: [] };
    }
    if (!verdict.issues.length) return { version, issues: [] };
    const desk = await workspace.openDesk(CHIEF_DESK, version);
    const fixed = await asChief(run, 'final', version, (link, history) =>
      kit.answer(run, 'final', run.chief.id, { profile: kit.chiefProfile(run), desk, link, prompt: requestPrompt({ history, instruction: fixPrompt(verdict) }) }));
    kit.check(run);
    if (fixed.type !== 'done') return { version, issues: verdict.issues };
    return { version: await kit.save('final', CHIEF_DESK, 'denetim düzeltmesi', chiefKey(run.chief.id)), issues: verdict.issues, reply: fixed.text };
  }

  async function finish(
    run: Run, command: RunCommand, base: string, workers: readonly Worker[], plan: Plan, results: Awaited<ReturnType<typeof execute>>,
  ): Promise<void> {
    const views = plan.tasks.map((t) => taskOf(t.id)!);
    const header = list(ALERTS.failed, views.filter((t) => t.status !== 'done').map((t) => `${t.title} (${t.provider}): ${t.error ?? 'atlandı'}`));
    store.set({ phase: 'merging', summary: header }, true);
    const done = plan.tasks.flatMap((t) => results.get(t.id) ?? []);
    if (plan.tasks.length && !done.length) return;

    let text = done[0]?.text ?? '';
    let unresolved: string[] = [];
    const byChief = () => ({ key: chiefKey(run.chief.id), provider: run.chief.id, desk: CHIEF_DESK, profile: kit.chiefProfile(run), base });
    // Tek görevde sonucun sahibi onu yapan ajandır; birleştirme veya düzeltme olduysa şef.
    let result: Offer = plan.tasks.length === 1 ? { ...done[0]!.lane, base, version: done[0]!.version } : { ...byChief(), version: base };
    const ownFinal = () => addTasks([kit.view('final', run.chief.id, plan.tasks.length ? 'Birleştirme ve son test' : 'Yanıt')]);
    if (plan.tasks.length !== 1) {
      ownFinal();
      const desk = await workspace.openDesk(CHIEF_DESK, base);
      const conflicts = await workspace.merge(CHIEF_DESK, done.map((r) => r.version));
      const outcome = await asChief(run, 'final', base, (link, history) => kit.answer(run, 'final', run.chief.id, {
        profile: kit.chiefProfile(run), desk, link, toSummary: true,
        prompt: finalPrompt({
          plan, conflicts, results: views.map((t) => ({ label: `${t.id} ${t.title}`, text: t.status === 'done' ? results.get(t.id)!.text : `BAŞARISIZ: ${t.error ?? 'atlandı'}` })),
          // Planı bu oturumda yapmamış şef isteği ve konuşmayı bilmez.
          ...(link.sessionId ? {} : { unaware: { request: command.text, history } }),
        }),
      }));
      kit.check(run);
      if (outcome.type === 'done') text = outcome.text;
      else {
        text = views.map((t) => `## ${t.title}\n${t.text}`).join('\n\n');
        kit.fail(`Şef birleştirmeyi tamamlayamadı (${problemOf(outcome)}); ajanların raporları ayrı ayrı gösteriliyor`);
      }
      if (plan.tasks.length) {
        result = { ...byChief(), version: await kit.save('final', CHIEF_DESK, 'birleştirme', chiefKey(run.chief.id)) };
        unresolved = await workspace.unresolved(CHIEF_DESK, conflicts);
      }
    }

    let alerts = header;
    if (plan.risk && plan.tasks.length && !unresolved.length && result.version !== base) {
      if (!taskOf('final')) ownFinal();
      const checked = await independentReview(run, command, plan, base, result.version, workers, new Set(done.map((r) => r.provider)));
      if (checked.version !== result.version) result = { ...byChief(), version: checked.version };
      alerts += list(ALERTS.open, checked.issues.map((i) => `${i.path}: ${i.problem}`));
      if (checked.reply) text = `${text}\n\n${checked.reply}`;
    }
    if (taskOf('final')?.status === 'waiting') store.set({ tasks: store.current().tasks.filter((t) => t.id !== 'final') }, true);
    store.set({ summary: alerts + text, synthesized: true }, true);
    if (plan.tasks.length) await kit.openReview(run, result, unresolved);
  }

  return {
    async run(run: Run, command: RunCommand): Promise<void> {
      const council = run.kind === 'council';
      const { seats: open, workers: able } = await kit.members(run, council);
      // Harfler her çalışmada karışır: şef hangi önerinin kimden geldiğini bilmez.
      const order = open.map((provider) => ({ provider, key: kit.random() })).sort((a, b) => a.key - b.key);
      const seats: Seat[] = order.map(({ provider }, i) => ({ label: LABELS[i]!, provider, profile: kit.seatProfile(run, provider) }));
      store.set({ tasks: seats.map((s) => kit.view(s.label, s.provider, 'Öneri')) }, true);
      const slices = await kit.read(run, command.refs);
      const base = await kit.snapshot(run);
      if (council) await propose(run, seats, command, base, slices);

      const proposed = seats.filter((s) => s.text);
      // Konseyde ad yerine harf; öneri yazmayan ajanlar da iş yapabilir, önerisi hatayla düşen yapamaz.
      const labels = new Map(seats.map((s) => [s.provider, s]));
      const workers = able.filter((id) => !labels.has(id) || labels.get(id)!.text || labels.get(id)!.late).map((provider, i): Worker => ({
        label: council ? labels.get(provider)?.label ?? LABELS[seats.length + i]! : provider, provider,
        proposed: Boolean(labels.get(provider)?.text), tight: kit.tight(provider),
      }));
      if (!workers.length) throw new Error('İş verilebilecek ajan yok (kota)');
      const plan = await decide(run, base, workers, (history) => planPrompt({
        history, slices, workers, // Payı daralan şef tek işi kendine almaz.
        chief: council || (kit.tight(run.chief.id) && workers.length > 1) ? undefined : able.find((id) => id === run.chief.id), request: command.text, proposals: proposed.map((s): Result => ({ label: `Öneri ${s.label}`, text: s.text! })),
      }));
      let results: Awaited<ReturnType<typeof execute>> = new Map();
      if (plan.tasks.length) {
        store.set({ phase: 'running' }, true);
        results = await execute(run, plan, base, workers, proposed);
        kit.check(run);
      }
      await finish(run, command, base, workers, plan, results);
    },

    /** null: onay. Bekleyen plan yoksa false. */
    answer(note: string | null): boolean {
      if (!answerPlan) return false;
      answerPlan(note);
      return true;
    },

    /** Geç kalan üyeler bırakılır; geç gelen öneri plana giremez. En az bir öneri hazır olmalı. */
    proceed(): boolean {
      if (!stopWaiting || !store.current().tasks.some((t) => t.status === 'done')) return false;
      stopWaiting.abort();
      return true;
    },
  };
}
