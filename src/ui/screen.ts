/** Durum -> ekran satırları. Saf hesap; React'e yalnız görünür satırlar gider. */
import { ALERTS, PROVIDERS, type AppState, type Decision, type ProviderId, type Review, type TaskStatus, type TaskView, type Turn, type Usage } from '../contracts/index.js';
import { diffRows, plainRows, pushRows, sliceBlocks, visibleTop, Wrapped, type Mark, type Row, type Scroll } from './buffer.js';
import { layout, type ComposerState } from './composer.js';
import { findMenu, type Menu } from './menu.js';
import {
  boardLines, boardTasks, DECISIONS, duration, fit, footerLine, headerLine, isBusy, isWorking, lineWidth, oneLine, placeholder, shortModel, stateLabel, STATUS,
  trackLine, usageText, type Line, type Segment,
} from './format.js';
import { sanitize, truncate, width, wrapLine } from './text.js';

export interface Ui {
  focus: 'input' | 'nav';
  /** Açık ajan ayrıntısı (0 tabanlı). */
  detail: number | null;
  scroll: (Scroll & { key: string }) | null;
  composer: ComposerState;
  /** Arayüzün kendi uyarısı (çıkış onayı, meşgul). */
  notice: string | null;
  menu: { index: number; /** Esc ile kapatılan metin */ closed: string | null };
  /** İncelemede düzeltme notu yazılıyor; kenara konan taslak. */ fixing: ComposerState | null;
}
export interface Size { columns: number; rows: number }
export interface Cache {
  run: number | undefined;
  wrapped: Map<string, Wrapped>;
  turns: WeakMap<Turn, { columns: number; rows: Row[] }>;
  diff?: { review: Review; columns: number; rows: Row[]; files: number[] };
}
export interface Screen {
  lines: Line[];
  menu: Menu | null;
  cursor?: { x: number; y: number };
  view: { key: string; total: number; height: number; scroll: Scroll; /** İncelemede dosyaların başladığı satırlar. */ files: number[] };
}

export const createCache = (): Cache => ({ run: undefined, wrapped: new Map(), turns: new WeakMap() });
export const composerWidth = (columns: number) => Math.max(2, columns - 2);
export const isReviewing = (state: AppState) =>
  state.review !== undefined && (state.phase === 'review' || state.phase === 'applying');

/** Boş ekran: tuş listesi değil, sef'in ne işe yaradığı. */
const START: readonly (readonly [string, string])[] = [
  ['Tek ajan', 'yaz ve Enter. Sorar, dosya açar, komut çalıştırır'],
  ['İşi böl', '/orch iş. Ajanlar paralel yapar, şef birleştirir'],
  ['Birlikte planla', '/konsey iş. Üç plan, tek karar, onayınla başlar'],
  ['Karşılaştır', '/compare soru. Hepsi aynı anda yanıtlar'],
];

/** Yanıtın solundaki çizgi ve boşluğu. */
const BAR = 2;

function wrap(cache: Cache, key: string, text: string, columns: number, mark?: Mark): Row[] {
  const id = `${key}|${mark ?? ''}`;
  let entry = cache.wrapped.get(id);
  if (!entry) cache.wrapped.set(id, (entry = new Wrapped(mark)));
  return entry.update(text, columns - (mark ? BAR : 0));
}

const blank: Row = { text: '', kind: 'plain', first: true };
const lineRow = (line: Line, columns: number, mark?: Mark): Row =>
  ({ text: '', kind: 'plain', first: true, line: fit(line, columns - (mark ? BAR : 0)), ...(mark ? { mark } : {}) });

function promptRows(prompt: string, columns: number): Row[] {
  return plainRows(prompt.trim(), columns - 2, 'user').map((row, i) => ({ ...row, text: `${i ? '  ' : '› '}${row.text}` }));
}

/** Bir ajanın yanıtı; süren ve bitmiş turlarda aynı biçimde gösterilir. */
interface Answer { provider: ProviderId; status: TaskStatus; text: string; model?: string; error?: string; tools?: number; usage?: Usage; ms?: number }
const answerOf = (t: TaskView): Answer => ({
  ...t, tools: t.log?.length ?? 0, ...(t.startedAt !== undefined && t.endedAt !== undefined ? { ms: t.endedAt - t.startedAt } : {}),
});

/** Kim yanıtladı, ne kadar sürdü, ne kullandı. */
function metaRow(answers: readonly Answer[], ms: number | undefined, columns: number, mark?: Mark): Row {
  const names = new Map(answers.map((a) => [`${a.provider}${a.model ? ` ${shortModel(a.model)}` : ''}`, a.provider]));
  const tools = answers.reduce((n, a) => n + (a.tools ?? 0), 0);
  const rest = [ms === undefined ? '' : duration(ms), tools ? `${tools} araç` : '', usageText(answers.map((a) => a.usage))].filter(Boolean);
  return lineRow([
    ...[...names].flatMap(([name, id], i): Line => [
      ...(i ? [{ text: ' + ', dim: true }] : []), { text: id, tone: id, bold: true }, { text: name.slice(id.length), dim: true },
    ]),
    { text: `${names.size && rest.length ? ' · ' : ''}${rest.join(' · ')}`, dim: true },
  ], columns, mark);
}

/** Hata veya iptal; yanıt metni varsa ayrıca gösterilir. */
function failureRows(answer: Answer, columns: number): Row[] {
  if (answer.error !== undefined) return plainRows(oneLine(answer.error), columns - BAR, 'error', answer.provider);
  return answer.status === 'cancelled' ? plainRows(`${answer.provider}: iptal edildi`, columns - BAR, 'warn', answer.provider) : [];
}

const decisionRow = (decision: Decision, columns: number): Row => lineRow([DECISIONS[decision]], columns);

/** Biten konsey turunda planın ilk satırı. */
function planRow(plan: string, columns: number): Row {
  const first = sanitize(plan).split('\n').find((line) => line.trim()) ?? '';
  return lineRow([{ text: `Plan: ${first.replace(/^\s*#+\s*|\*\*|`/g, '').trim()}`, dim: true }], columns);
}

/** Özetin başında kodun yazdığı uyarılar (başarısız görev, kapanmamış bulgu) ve kalan metin. */
function splitAlerts(summary: string): { alerts: string; open: number; rest: string } {
  let end = 0;
  let open = 0;
  for (const title of [ALERTS.failed, ALERTS.open]) {
    if (!summary.startsWith(`${title}\n`, end)) continue;
    const next = summary.indexOf('\n\n', end);
    const stop = next < 0 ? summary.length : next + 2;
    if (title === ALERTS.open) open = summary.slice(end, stop).split('\n').filter((l) => l.startsWith('- ')).length;
    end = stop;
  }
  return { alerts: summary.slice(0, end).trimEnd(), open, rest: end ? summary.slice(end) : summary };
}
const alertRows = (alerts: string, columns: number): Row[] => (alerts ? [...plainRows(alerts.replace(/^- /gm, '• '), columns, 'warn'), blank] : []);

/** /compare ve sentezsiz /orch: her yanıt kendi sahibiyle, ayrı ayrı. */
const isSeparate = (mode: string | undefined, synthesized: boolean | undefined, count: number): boolean =>
  (mode === 'compare' || mode === 'orch') && !synthesized && count > 1;

function turnRows(turn: Turn, cache: Cache, columns: number): Row[] {
  const hit = cache.turns.get(turn);
  if (hit?.columns === columns) return hit.rows;
  const ms = turn.endedAt === undefined ? undefined : turn.endedAt - turn.at;
  const rows = promptRows(turn.prompt, columns);
  if (isSeparate(turn.mode, turn.synthesized, turn.tasks.length)) {
    for (const [i, task] of turn.tasks.entries()) {
      if (i) rows.push(blank);
      rows.push(metaRow([task], undefined, columns, task.provider));
      if (task.text) rows.push(...new Wrapped(task.provider).update(task.text, columns - BAR));
      rows.push(...failureRows(task, columns));
    }
  } else {
    const mark: Mark = turn.tasks.length === 1 ? turn.tasks[0]!.provider : 'joint';
    const { alerts, rest } = splitAlerts(turn.summary || turn.tasks.map((t) => t.text).filter(Boolean).join('\n\n'));
    if (turn.tasks.length) rows.push(metaRow(turn.tasks, ms, columns, mark));
    if (turn.plan) rows.push(planRow(turn.plan, columns));
    rows.push(...alertRows(alerts, columns));
    if (rest) rows.push(...new Wrapped(mark).update(rest, columns - BAR));
    for (const task of turn.tasks) if (task.error === undefined || !turn.summary) rows.push(...failureRows(task, columns));
  }
  if (turn.decision) rows.push(decisionRow(turn.decision, columns));
  rows.push(blank);
  cache.turns.set(turn, { columns, rows });
  return rows;
}

/** Süren tek ajan: ne yaptığı yanıtın hemen altında görünür. */
function liveRows(task: TaskView, columns: number, now: number): Row[] {
  const time = task.startedAt === undefined ? '' : ` ${duration(now - task.startedAt)}`;
  const log = task.log ?? [];
  const line: Line = [{ text: task.provider, tone: task.provider, bold: true }, { text: ` ${STATUS[task.status].label.toLowerCase()}${time}`, bold: true }];
  if (task.text) return [lineRow(log.length ? [...line, { text: ` · ${oneLine(log.at(-1)!)}`, dim: true }] : line, columns, task.provider)];
  // Yanıt gelmeden önceki bekleyişte son araçlar tek tek yazılır: ilerlediği görülür.
  return [
    lineRow(log.length ? [...line, { text: ` · ${log.length} araç`, dim: true }] : line, columns, task.provider),
    ...log.slice(-4).map((entry) => lineRow([{ text: `  ${oneLine(entry)}`, dim: true }], columns, task.provider)),
  ];
}

function mainBlocks(state: AppState, cache: Cache, { columns, rows }: Size, now: number, all: boolean): Row[][] {
  const blocks: Row[][] = state.history.map((turn) => turnRows(turn, cache, columns));
  const { tasks } = state;
  const busy = isBusy(state.phase);
  const roomy = rows >= 16;
  const only = tasks.length === 1 ? tasks[0]! : undefined;
  const separate = isSeparate(state.activeMode, state.synthesized, tasks.length);
  const mark: Mark = only?.provider ?? 'joint';
  if (state.prompt) blocks.push(promptRows(state.prompt, columns));
  if (roomy && state.sentRefs.length) {
    const [a, b, ...rest] = state.sentRefs.map(oneLine);
    blocks.push([lineRow([{ text: `gönderilen: ${[a, b].filter(Boolean).join(', ')}${rest.length ? ` +${rest.length}` : ''}`, dim: true }], columns)]);
  }

  // Çok ajanlı iş sürerken orta alan panodur: hangi aşamada, kim ne yapıyor, kim bekleniyor.
  const track = busy && roomy ? trackLine(state, now) : undefined;
  if (track) blocks.push([blank, lineRow(track, columns), blank]);
  if (separate) {
    for (const task of tasks.filter((t) => t.status !== 'waiting' && t.status !== 'running')) {
      const answer = answerOf(task);
      blocks.push([metaRow([answer], answer.ms, columns, task.provider)]);
      // Biten yanıt en yavaş ajan beklenmeden okunur.
      if (task.text) blocks.push(wrap(cache, `task:${task.id}`, task.text, columns, task.provider));
      blocks.push([...failureRows(answer, columns), ...(task.notice ? plainRows(task.notice, columns - BAR, 'warn', task.provider) : []), blank]);
    }
  }
  if (busy && tasks.length > 1) {
    const shown = boardTasks(state, all).filter((i) => !separate || ['waiting', 'running'].includes(tasks[i]!.status));
    const live = shown.filter((i) => tasks[i]!.status === 'running').length;
    const logs = !separate && rows >= 24 && live <= 3 ? 3 : 0;
    blocks.push(boardLines(state, shown, columns, now, logs).map((line) => lineRow(line, columns)));
    if (state.summary && !separate) blocks.push([blank]);
  }

  if (!busy && state.prompt && tasks.length && !separate) {
    const ends = tasks.flatMap((t) => t.endedAt ?? []);
    const ms = ends.length && state.runStartedAt !== undefined ? Math.max(...ends) - state.runStartedAt : undefined;
    blocks.push([metaRow(tasks.map(answerOf), ms, columns, mark)]);
  }
  if (only?.notice) blocks.push(plainRows(only.notice, columns, 'warn'));
  if (state.plan && !busy) blocks.push([planRow(state.plan.text, columns)]);
  if (state.summary && !separate) {
    const { alerts, rest } = splitAlerts(state.summary);
    if (alerts) blocks.push(alertRows(alerts, columns));
    blocks.push(wrap(cache, 'summary', rest, columns, tasks.length ? mark : undefined));
  } else if (only) {
    if (only.text) blocks.push(wrap(cache, `task:${only.id}`, only.text, columns, mark));
    if (only.error !== undefined) blocks.push(plainRows(only.error, columns - BAR, 'error', mark));
  } else if (tasks.length > 1 && !busy && !separate) {
    blocks.push([lineRow([{ text: 'Birleşik sonuç yok. Ajanlar için Tab.', dim: true }], columns)]);
  } else if (!state.prompt && !state.history.length && !state.message) {
    const label = Math.max(...START.map(([title]) => width(title))) + 3;
    blocks.push([
      ...START.map(([title, how]) => lineRow([{ text: title.padEnd(label) }, { text: how, dim: true }], columns)),
      blank,
      lineRow([{ text: 'Ajanlar projenin kopyasında çalışır; diff\'i onaylamadan projen değişmez.', dim: true }], columns),
      lineRow([{ text: 'Shift+Tab hedef · Ctrl+J yeni satır · Tab ajanlar · /help bütün komutlar', dim: true }], columns),
    ]);
  }
  if (state.decision && !busy) blocks.push([decisionRow(state.decision, columns)]);
  if (only && (only.status === 'running' || only.status === 'waiting')) blocks.push(liveRows(only, columns, now));
  return blocks;
}

function detailBlocks(state: AppState, task: TaskView, index: number, cache: Cache, columns: number, now: number): Row[][] {
  const status = STATUS[task.status];
  const time = task.startedAt === undefined ? '' : ` ${duration((task.endedAt ?? now) - task.startedAt)}`;
  const head: Row[] = [lineRow([
    { text: `${index + 1} · `, dim: true }, { text: task.provider, tone: task.provider, bold: true }, { text: ` · ${oneLine(task.title)}`, bold: true },
  ], columns)];
  const meta = [`${status.mark} ${status.label}${time}`, task.model ? shortModel(task.model) : '', task.effort ? `efor ${task.effort}` : '', usageText([task.usage]), 'Esc geri'];
  pushRows(head, meta.filter(Boolean).join(' · '), columns, 'dim');
  if (task.notice) head.push(...plainRows(task.notice, columns, 'warn'));
  if (task.error !== undefined) head.push(...plainRows(task.error, columns, 'error'));
  if (state.sentRefs.length) head.push(...plainRows(`gönderilen: ${state.sentRefs.join(', ')}`, columns, 'dim'));
  for (const line of task.log ?? []) pushRows(head, `  ${oneLine(line)}`, columns, 'dim');
  return [head, wrap(cache, `task:${task.id}`, task.text, columns, task.provider)];
}

const KINDS = { new: 'yeni', deleted: 'silinecek', changed: '' } as const;
const totals = (review: Review): string =>
  `${review.files.length} dosya  +${review.files.reduce((n, f) => n + f.added, 0)} -${review.files.reduce((n, f) => n + f.removed, 0)}`;

function reviewRows(review: Review, cache: Cache, columns: number): { rows: Row[]; files: number[] } {
  if (cache.diff?.review !== review || cache.diff.columns !== columns) {
    const rows: Row[] = [];
    pushRows(rows, totals(review), columns, 'strong');
    for (const f of review.files) {
      rows.push(lineRow([
        { text: `  ${oneLine(f.path)}  ` }, { text: `+${f.added}`, tone: 'ok' }, { text: ' ' }, { text: `-${f.removed}`, tone: 'error' },
        ...(KINDS[f.kind] ? [{ text: `  ${KINDS[f.kind]}`, dim: true }] : []),
      ], columns));
    }
    for (const c of review.conflicts) {
      pushRows(rows, `ÇAKIŞMA ${oneLine(c.path)}: ${oneLine(c.reason)}`, columns, 'error');
    }
    const body = diffRows(review.diff, columns, true);
    if (body.some((r) => r.text.includes('<U+'))) pushRows(rows, 'Uyarı: diff görünmez/kontrol karakteri içeriyor.', columns, 'warn');
    const files: number[] = [];
    // Her dosyanın "diff --git" satırı başlığa döner; yol, listeyle aynı sıradaki dosyadan gelir. Diğer git başlıkları atlanır.
    for (const row of body) {
      if (row.kind !== 'file') rows.push(row);
      else if (row.first && row.text.startsWith('diff --git ')) {
        const file = review.files[files.length];
        files.push(rows.length + 1);
        rows.push(blank, { ...row, text: file ? `${oneLine(file.path)}${KINDS[file.kind] ? ` (${KINDS[file.kind]})` : ''}` : row.text });
      } else if (/^(Binary files|(old|new) mode )/.test(row.text)) rows.push({ ...row, kind: 'dim', text: row.text.startsWith('Binary') ? 'İkili dosya, içeriği gösterilmez' : row.text });
    }
    cache.diff = { review, columns, rows, files };
  }
  return cache.diff;
}

const STYLES: Partial<Record<Row['kind'], Omit<Segment, 'text'>>> = {
  heading: { bold: true }, fence: { dim: true }, dim: { dim: true }, user: { bold: true }, error: { tone: 'error' }, strong: { bold: true },
  warn: { tone: 'warn' }, add: { tone: 'ok' }, del: { tone: 'error' }, hunk: { dim: true }, file: { bold: true },
};

/** Hafif Markdown: yalnız görünür satırda uygulanır. */
function styleText(row: Row): Line {
  const style = STYLES[row.kind] ?? {};
  if (row.gutter !== undefined || (row.kind !== 'plain' && row.kind !== 'list' && row.kind !== 'heading')) return [{ ...style, text: row.text }];
  let { text } = row;
  if (row.first && row.kind === 'list') text = text.replace(/^(\s*)[-*+] /, '$1• ');
  if (row.first && row.kind === 'heading') text = text.replace(/^#+\s+/, '');
  // split yakalama grubu: tek indeksler kalın parçalardır.
  return text.split(/\*\*([^*]+)\*\*/).flatMap((part, i) => part.split(/`([^`]+)`/).flatMap((piece, j) =>
    piece ? [{ ...style, text: piece, ...(i % 2 ? { bold: true } : {}), ...(j % 2 ? { tone: 'code' as const } : {}) }] : []));
}
function styleRow(row: Row): Line {
  const line = row.line ?? styleText(row);
  if (row.mark) return [{ text: '▎ ', ...(row.mark === 'joint' ? { dim: true } : { tone: row.mark }) }, ...line];
  return row.gutter === undefined ? line : [{ text: row.gutter, dim: true }, ...line];
}

/** Planda ajan adları kendi renginde: kimin yapıp kimin denetleyeceği bir bakışta seçilir. */
const nameAgents = (line: Line): Line => line.flatMap((segment) => (segment.tone ? [segment]
  : segment.text.split(/\b(claude|codex|agy)\b/).flatMap((text, i) => (text ? [{ ...segment, text, ...(i % 2 ? { tone: text as ProviderId } : {}) }] : []))));

export function buildScreen(state: AppState, ui: Ui, size: Size, now: number, cache: Cache): Screen {
  const { columns, rows } = size;
  if (cache.run !== state.runStartedAt) {
    cache.run = state.runStartedAt;
    cache.wrapped.clear();
  }
  if (columns < 20 || rows < 8) {
    return {
      lines: [fit([{ text: 'Terminal çok küçük' }], columns)],
      menu: null,
      view: { key: 'small', total: 0, height: 1, scroll: { top: 0, follow: true }, files: [] },
    };
  }
  const roomy = rows >= 16;
  const review = isReviewing(state) ? state.review : undefined;
  const detail = !review && ui.detail !== null ? state.tasks[ui.detail] : undefined;
  const header = headerLine(state, columns, !roomy, now);
  const plan = !review && !detail && state.phase === 'approval' ? state.plan : undefined;
  const alerts = review ? splitAlerts(state.summary) : undefined;
  // /devam ancak en az bir öneri hazırken işe yarar; ondan önce önerilmez.
  const ready = state.phase === 'proposing' ? state.tasks.filter((t) => t.status === 'done').map((t) => t.provider) : [];
  const fixing = review !== undefined && ui.fixing !== null && state.phase === 'review';
  const hint = fixing ? 'Enter düzelttir · Esc diff\'e dön' : review ? undefined
    : ready.length && ready.length < state.tasks.length ? `${ready.join(' ve ')} hazır · /devam kalanları beklemeden planlar`
    : state.phase !== 'approval' ? undefined
    : state.plan?.questions ? `${state.plan.questions} soru var: yanıtla ve Enter · /onay yine de onayla · Ctrl+C vazgeç`
    : 'Enter onayla · yazıp Enter: düzelt · Ctrl+C vazgeç';

  // Alt bölge: inceleme çubuğu ya da giriş.
  let bottom: Line[];
  let cursorAt: { col: number; row: number } | undefined;
  let hiddenInput = 0;
  if (review && !fixing) {
    const keys: Line = review.conflicts.length ? [{ text: 'Çakışma: uygulanamaz', tone: 'error', bold: true }, { text: ' · d düzelt · n reddet' }]
      : [{ text: 'y uygula', bold: true }, { text: ' · d düzelt · n reddet' }];
    bottom = [fit(state.phase === 'applying' ? [{ text: 'Uygulanıyor…', bold: true }] : [
      ...keys,
      ...(alerts?.open ? [{ text: ` · ${alerts.open} denetim bulgusu`, tone: 'warn' as const, bold: true }] : []),
      { text: ` · ${totals(review)}${review.files.length > 1 ? ' · ←/→ dosya' : ''} · PgUp/PgDn`, dim: true },
    ], columns)];
  } else {
    const { composer } = ui;
    const view = layout(composer.text, composer.cursor, composerWidth(columns));
    const max = Math.max(1, Math.min(6, Math.floor(rows / 4)));
    const from = Math.max(0, Math.min(view.row - max + 1, view.rows.length - max));
    hiddenInput = Math.max(0, view.rows.length - max);
    const dim = ui.focus !== 'input' && !fixing;
    bottom = view.rows.slice(from, from + max).map((text, i): Line => [{ text: from + i === 0 ? '› ' : '  ', bold: !dim, dim }, { text, dim }]);
    if (!composer.text) bottom = [[...bottom[0]!.slice(0, 1), { text: truncate(fixing ? 'Neyi düzeltsin?' : placeholder(state), columns - 2), dim: true }]];
    if (!dim) cursorAt = { col: 2 + view.col, row: view.row - from };
  }

  // Tamamlama menüsü: seçili öğe görünür pencerede kalır.
  const found = !review && ui.focus === 'input' ? findMenu(state, ui.composer) : null;
  const menu = found && ui.menu.closed !== ui.composer.text ? found : null;
  const menuLines: Line[] = [];
  if (menu) {
    const max = Math.min(menu.items.length, roomy ? 7 : 2);
    const selected = Math.min(ui.menu.index, menu.items.length - 1);
    const from = Math.min(Math.max(0, selected - max + 1), menu.items.length - max);
    const labelWidth = Math.min(Math.floor(columns / 2), Math.max(...menu.items.map((i) => width(i.label))) + 2);
    menu.items.slice(from, from + max).forEach((item, i) => {
      const active = from + i === selected;
      const label = truncate(oneLine(item.label), labelWidth);
      const agent = PROVIDERS.find((id) => item.label === id || item.label === `/${id}`);
      menuLines.push(fit([
        { text: active ? '❯ ' : '  ', bold: true },
        {
          text: item.description ? label + ' '.repeat(Math.max(0, labelWidth - width(label))) : truncate(oneLine(item.label), columns - 2),
          bold: active, ...(agent ? { tone: agent } : {}),
        },
        { text: oneLine(item.description), dim: !active },
      ], columns));
    });
  }
  // Konsey ipucu girişin altında; küçük ekranda menü açıkken yer açılır.
  if (hint && (roomy || !menu)) {
    const parts = roomy ? wrapLine(hint, columns).slice(0, 2) : [hint];
    bottom.push(...parts.map((text) => fit([{ text, dim: true }], columns)));
  }
  const footer = !review && roomy ? [footerLine(state, columns)] : [];

  // Durum satırı; uzun mesaj (ör. /help) içerik alanına gider.
  const status: Line[] = [];
  let longMessage: Row[] | undefined;
  if (ui.notice) status.push(fit([{ text: ui.notice, tone: 'warn', bold: true }], columns));
  else if (state.message) {
    const isError = state.message.level === 'error';
    const wrapped = plainRows(`${isError ? 'Hata: ' : ''}${state.message.text}`, columns, isError ? 'error' : 'plain');
    if (wrapped.length <= (roomy ? 2 : 1)) status.push(...wrapped.map(styleRow));
    else longMessage = wrapped;
  } else if (ui.focus === 'nav' && !review) {
    const agents = state.tasks.length ? `1-${Math.min(9, state.tasks.length)} veya ←/→ ajan · ` : '';
    status.push(fit([{ text: 'GEZİNME', bold: true }, { text: ` · ${agents}Esc/Tab giriş`, dim: true }], columns));
  }

  /** Ayraç: solda durum, sağda kaydırma bilgisi. */
  const rule = (left: Line, right: string): Line => {
    const label = fit(left, Math.max(0, columns - width(right) - 4));
    const lead: Line = label.length ? [{ text: '─ ', dim: true }, ...label, { text: ' ' }] : [];
    const tail = truncate(right, columns - 2);
    return [...lead, { text: '─'.repeat(Math.max(0, columns - lineWidth(lead) - width(tail))), dim: true }, { text: tail }];
  };

  // Gezinmede ajan listesi. İş sürerken pano zaten içeriktedir.
  const cards: Line[] = [];
  if (!review && !detail && ui.focus === 'nav' && state.tasks.length > 1 && !isWorking(state.phase)) {
    const max = Math.max(1, Math.min(6, rows - 10));
    const shown = state.tasks.length > max ? max - 1 : state.tasks.length;
    // Yer yetmezse en son bitenler; numaralar değişmez.
    cards.push(rule([], ''), ...boardLines(state, state.tasks.map((_, i) => i).slice(-shown), columns, now));
    if (shown < state.tasks.length) cards.push(fit([{ text: `+${state.tasks.length - shown} ajan daha`, dim: true }], columns));
  }

  const height = Math.max(1, rows - cards.length - status.length - menuLines.length - bottom.length - footer.length - 3);
  const diff = review && reviewRows(review, cache, columns);
  const blocks = diff ? [diff.rows]
    : detail ? detailBlocks(state, detail, ui.detail!, cache, columns, now)
    : plan ? [wrap(cache, 'plan', plan.text, columns)]
    : mainBlocks(state, cache, size, now, ui.focus === 'nav');
  // Ajanın raporu ve uyarılar diff'ten önce okunur.
  if (alerts && state.summary) {
    const mark: Mark = state.tasks.length === 1 ? state.tasks[0]!.provider : 'joint';
    blocks.unshift(alertRows(alerts.alerts, columns), wrap(cache, 'summary', alerts.rest, columns, mark), [blank]);
  }
  const before = blocks.slice(0, -1).reduce((n, b) => n + b.length, 0);
  if (longMessage) blocks.push(longMessage);
  const total = blocks.reduce((n, b) => n + b.length, 0);
  // `plan:` anahtarı arayüzün onay güvenliğinde de kullanılır: plan gerçekten ekranda.
  const key = review ? `review:${review.diffHash}` : detail ? `task:${detail.id}:${state.runStartedAt}`
    : plan ? `plan:${state.runStartedAt}:${plan.text}` : `main:${state.runStartedAt}`;
  const scroll: Scroll = ui.scroll?.key === key ? ui.scroll : { top: 0, follow: !review && !plan };
  const top = visibleTop(scroll, total, height);
  const body = sliceBlocks(blocks, top, height).map(styleRow).map((line) => (plan ? nameAgents(line) : line));
  while (body.length < height) body.push([]);

  const below = total - top - height;
  const notes = [below > 0 ? ` ↓ ${below} satır${review || columns < 60 ? '' : ' · End'} ` : '', hiddenInput ? ` giriş +${hiddenInput} ` : ''].join('');
  const lines = [header, rule([], top > 0 ? ` ↑ ${top} ` : ''), ...body, ...cards, rule(stateLabel(state, now), notes), ...status, ...menuLines, ...bottom, ...footer];
  return {
    lines,
    menu,
    view: { key, total, height, scroll, files: (diff?.files ?? []).map((row) => row + before) },
    ...(cursorAt ? { cursor: { x: cursorAt.col, y: lines.length - footer.length - bottom.length + cursorAt.row } } : {}),
  };
}

export const pasteText = (text: string) => sanitize(text.replace(/\r\n?/g, '\n'));
