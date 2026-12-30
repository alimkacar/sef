/**
 * Üst şerit, durum etiketi, aşama çizgisi ve ajan panosu. Satır = parça listesi.
 * Renk kuralı: ajan rengi yalnız kimliktir (kim konuşuyor); yeşil, sarı ve kırmızı yalnız durumdur; gerisi kalın veya soluktur.
 */
import { homedir } from 'node:os';
import { PROVIDERS, RESERVE, type AppState, type Decision, type Phase, type ProviderId, type TaskStatus, type TaskView, type Usage } from '../contracts/index.js';
import { sanitize, truncate, width } from './text.js';

export type Tone = 'code' | 'warn' | 'error' | 'ok' | ProviderId;
export interface Segment { text: string; tone?: Tone; bold?: boolean; dim?: boolean }
export type Line = Segment[];

/** Parçaları toplam `max` sütuna sığdırır. */
export function fit(line: Line, max: number): Line {
  const out: Line = [];
  let left = max;
  for (const segment of line) {
    if (left <= 0) break;
    const text = truncate(segment.text, left);
    out.push({ ...segment, text });
    left -= width(text);
  }
  return out;
}
export const lineWidth = (line: Line) => line.reduce((sum, s) => sum + width(s.text), 0);

export const oneLine = (text: string) => sanitize(text.slice(0, 2000)).replace(/\s+/g, ' ').trim();

export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}sn` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const count = (n: number): string => (n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 9_950 ? 1 : 0).replace('.', ',')}k`);

/** Toplam girdi, cache'ten okunan payı ve çıktı; ölçüm yoksa boş. */
export function usageText(usages: readonly (Usage | undefined)[]): string {
  const known = usages.filter((u) => u !== undefined);
  const total = (pick: (u: Usage) => number): number => known.reduce((n, u) => n + pick(u), 0);
  const read = total((u) => u.cacheRead);
  const input = read + total((u) => u.input + u.cacheWrite);
  return input ? `${count(input)} girdi (cache %${Math.floor((read / input) * 100)}) · ${count(total((u) => u.output))} çıktı` : '';
}

export const DECISIONS: Record<Decision, { text: string; tone: Tone }> = {
  pending: { text: 'Öneriye karar verilmedi', tone: 'warn' }, applied: { text: '✓ Değişiklik uygulandı', tone: 'ok' },
  rejected: { text: '⊘ Değişiklik reddedildi', tone: 'warn' }, failed: { text: '✗ Değişiklik uygulanamadı', tone: 'error' },
  revised: { text: '↻ Düzeltme istendi', tone: 'warn' }, undone: { text: '↩ Uygulanan değişiklik geri alındı', tone: 'warn' },
};

const PHASES: Record<Phase, string> = {
  idle: 'Hazır', proposing: 'Öneriler yazılıyor', planning: 'Planlıyor', approval: 'Plan onayı bekliyor', running: 'Çalışıyor', merging: 'Birleştiriyor',
  review: 'İnceleme', applying: 'Uygulanıyor',
};
export const isBusy = (phase: Phase) => phase !== 'idle';
/** Süren veya son işin modu; hiç iş yoksa seçili mod. */
const activeMode = (state: AppState) => state.activeMode ?? state.mode;
/** Süre yalnız iş sürerken akar; kullanıcının karar süresi iş süresi değildir. */
export const isWorking = (phase: Phase) => isBusy(phase) && phase !== 'review' && phase !== 'approval';

export const STATUS: Record<TaskStatus, { mark: string; label: string; tone?: Tone }> = {
  waiting: { mark: '○', label: 'Bekliyor' },
  running: { mark: '●', label: 'Çalışıyor' },
  done: { mark: '✓', label: 'Bitti', tone: 'ok' },
  error: { mark: '✗', label: 'Hata', tone: 'error' },
  cancelled: { mark: '⊘', label: 'İptal', tone: 'warn' },
  skipped: { mark: '–', label: 'Atlandı' },
};

function elapsed(state: AppState, now: number): number | undefined {
  const start = state.runStartedAt;
  if (start === undefined) return undefined;
  if (isWorking(state.phase)) return now - start;
  const end = Math.max(0, ...state.tasks.map((t) => t.endedAt ?? 0));
  return end ? end - start : undefined;
}

/** Kotanın açılmasına kalan süre, kısa. */
function until(at: number, now: number): string {
  const minutes = Math.max(1, Math.ceil((at - now) / 60_000));
  return minutes < 60 ? `${minutes}dk` : minutes < 48 * 60 ? `${Math.round(minutes / 60)}sa` : `${Math.round(minutes / 1440)}g`;
}

/** Ajan başına en dolu kota penceresi: işi ilk o durdurur. */
function quotaSegments(state: AppState, detail: 'full' | 'compact' | 'warnings', now: number): Line {
  const out: Line = [];
  for (const id of PROVIDERS) {
    const health = state.health[id];
    const top = [...state.quotas[id]?.windows ?? []].sort((a, b) => b.usedPercent - a.usedPercent)[0];
    const api = health?.authMode === 'api';
    const near = (top?.usedPercent ?? 0) >= 90;
    const closed = health?.available === false;
    if (detail === 'warnings' && !closed && !near && !api) continue;
    const label = detail === 'full' && top ? `${top.label} ` : '';
    const reset = detail === 'full' && near && top?.resetsAt && top.resetsAt > now ? ` ↻${until(top.resetsAt, now)}` : '';
    const usage = closed ? ' ✗kapalı' : `${top ? ` ${label}%${Math.round(top.usedPercent)}` : ''}${near ? '!' : ''}${reset}${api ? ' (API!)' : ''}`;
    if (out.length) out.push({ text: '  ' });
    out.push({ text: id, ...(closed ? { dim: true } : { tone: id }) });
    if (usage) out.push({ text: usage, ...(closed || near || api ? { tone: 'warn' as const } : { dim: true }) });
  }
  return out;
}

/** Shift+Tab sırası: üç tek hedef, sonra çoklu modlar. */
export const TARGETS = [
  { command: 'claude', label: 'claude' }, { command: 'codex', label: 'codex' }, { command: 'agy', label: 'agy' },
  { command: 'compare', label: 'hepsi' }, { command: 'orch', label: 'orkestra' },
  { command: 'konsey', label: 'konsey' },
] as const;
const currentTarget = (state: AppState) =>
  state.mode === 'direct' ? state.target : state.mode === 'council' ? 'konsey' : state.mode;
const targetLabel = (state: AppState) => TARGETS.find((t) => t.command === currentTarget(state))!.label;

/** Kapalı sağlayıcılar atlanır. */
export function nextTarget(state: AppState): string {
  const open = TARGETS.filter((t) => t.command === currentTarget(state)
    || state.health[t.command as ProviderId]?.available !== false); // çoklu modların sağlık kaydı yoktur
  return `/${open[(open.findIndex((t) => t.command === currentTarget(state)) + 1) % open.length]!.command}`;
}

export const shortModel = (name: string): string => name.replace(/^claude-/, '');
/** Seçim yokken CLI'ın gerçekte kullandığı model, son yanıttan. */
function lastModel(state: AppState, id: string): string | undefined {
  const tasks = [...state.history.flatMap((t) => t.tasks), ...state.tasks];
  const name = tasks.findLast((t) => t.provider === id && t.model)?.model;
  return name && shortModel(name);
}

const TARGET_HINT: Record<(typeof TARGETS)[number]['command'], string> = {
  claude: "claude'a yaz", codex: "codex'e yaz", agy: "agy'ye yaz", compare: 'Üçüne birden sor',
  orch: 'İşi yaz, şef bölsün, ajanlar paralel yapsın', konsey: 'İşi yaz, iki model planlasın, sen onayla',
};
/** Boş girişte Enter'ın ne yapacağını söyler. */
export function placeholder(state: AppState): string {
  if (state.phase === 'approval') return 'Düzeltme notu';
  return isBusy(state.phase) ? 'Sıradaki isteği hazırlayabilirsin · Ctrl+C iptal'
    : `${TARGET_HINT[currentTarget(state)]}   / komut · @ dosya · Shift+Tab hedef`;
}

/** Sol ve sağ parça arasını boşlukla doldurur; sığmazsa sağ parça sola yanaşır. */
const spread = (left: Line, right: Line, columns: number): Line =>
  [...left, { text: ' '.repeat(Math.max(right.length ? 2 : 0, columns - lineWidth(left) - lineWidth(right))) }, ...right];

/** Kullanılacak model ve efor: tek hedefte tek değer, çoklu modda ajan başına (auto yazılmaz). */
function settings(state: AppState): Line {
  if (state.mode === 'direct') {
    const { target } = state;
    return [{ text: `${state.models[target] ?? lastModel(state, target) ?? 'model auto'} · efor ${state.efforts[target] ?? 'auto'}`, dim: true }];
  }
  const council = state.mode === 'council';
  const ids = PROVIDERS.filter((id) => !(council && state.council[id]?.off));
  const waiting = (id: ProviderId) => council && id === RESERVE && state.council[id]?.off === undefined;
  if (!ids.length) return [{ text: 'açık üye yok', tone: 'warn' }];
  const chosen = ids.map((id) => {
    const seat = council ? state.council[id] : undefined;
    return { id, text: waiting(id) ? 'yedek' : [seat?.model ?? state.models[id], seat?.effort ?? state.efforts[id]].filter(Boolean).join(' ') };
  });
  if (ids.length === PROVIDERS.length && chosen.every((c) => !c.text)) return [{ text: 'model auto · efor auto', dim: true }];
  return chosen.flatMap(({ id, text }, i): Line => [{ text: `${i ? '  ' : ''}${id}`, tone: id }, { text: ` ${text || 'auto'}`, dim: true }]);
}

export function footerLine(state: AppState, columns: number): Line {
  const chosen = currentTarget(state);
  const name = (command: string): Segment =>
    ({ text: `[${targetLabel(state)}]`, bold: true, ...((PROVIDERS as readonly string[]).includes(command) ? { tone: command as ProviderId } : {}) });
  const targets = (pad: (label: string) => string): Line => [{ text: '  ' }, ...TARGETS.map(({ command, label }): Segment =>
    command === chosen ? { ...name(command), text: pad(`[${label}]`) } : { text: pad(` ${label} `), dim: true })];
  const tail = settings(state);
  const fits = (l: Line) => lineWidth(l) + 2 + lineWidth(tail) <= columns;
  let line = targets((label) => label);
  // Sığmıyorsa hedefler sıkışır, yine sığmıyorsa yalnız seçili kalır: model ve efor kesilmesin.
  if (!fits(line)) line = targets((label) => `${label.trim()} `);
  if (!fits(line)) line = [{ text: '  ' }, name(chosen)];
  return fit(spread(line, tail, columns), columns);
}

/** Tek satır: solda proje (küçük ekranda hedef), sağda kotalar. Dar ekranda kotalar kısalır, uyarılar kalır. */
export function headerLine(state: AppState, columns: number, small: boolean, now: number): Line {
  const place = small ? `[${targetLabel(state)}]` : oneLine(state.root.replace(homedir(), '~'));
  const least = Math.min(width(place), 16);
  const options = (small ? ['warnings'] as const : ['full', 'compact', 'warnings'] as const).map((detail) => quotaSegments(state, detail, now));
  const room = (quotas: Line) => columns - 4 - (quotas.length ? 2 + lineWidth(quotas) : 0);
  const quotas = options.find((o) => room(o) >= least) ?? options.at(-1)!;
  return fit(spread([{ text: 'sef ', bold: true }, { text: truncate(place, Math.max(least, room(quotas))), dim: true }], quotas, columns), columns);
}

/** Ne oluyor ve sıra kimde: girişin hemen üstündeki çizgide durur. Boştayken yoktur. */
export function stateLabel(state: AppState, now: number): Line {
  if (!isBusy(state.phase)) return [];
  const time = elapsed(state, now);
  const active = activeMode(state);
  const yours = state.phase === 'approval' || state.phase === 'review';
  const where = active === 'orch' ? `orkestra (şef ${oneLine(state.chief)})` : active === 'council' ? `konsey (şef ${oneLine(state.chief)})`
    : active === 'compare' ? 'hepsi' : '';
  return [
    { text: `${yours ? '◆' : '●'} ${PHASES[state.phase]}${time === undefined ? '' : ` ${duration(time)}`}`, bold: true, ...(yours ? { tone: 'warn' as const } : {}) },
    ...(where ? [{ text: ` · ${where}`, dim: true }] : []),
  ];
}

// --- Aşama çizgisi ve pano ---
/** Şefin kendi adımları: birleştirme ve bağımsız denetim. */
const isClosing = (t: TaskView): boolean => t.id === 'final' || t.id === 'review';
/** Plana kadarki kısım: öneriler ve şefin planı. */
const isPlanning = (state: AppState, i: number): boolean => {
  if (activeMode(state) !== 'council' && activeMode(state) !== 'orch') return false;
  const chief = state.tasks.findIndex((t) => t.id === 'chief');
  return chief < 0 || i <= chief;
};

function span(tasks: readonly TaskView[], now: number): number | undefined {
  const starts = tasks.flatMap((t) => t.startedAt ?? []);
  return starts.length ? Math.max(...tasks.map((t) => (t.startedAt === undefined ? 0 : t.endedAt ?? now))) - Math.min(...starts) : undefined;
}

/** Çok aşamalı işte nerede olunduğu ve sürenin nereye gittiği. */
export function trackLine(state: AppState, now: number): Line | undefined {
  const { phase, tasks } = state;
  const council = activeMode(state) === 'council';
  if (!isBusy(phase) || (!council && activeMode(state) !== 'orch')) return undefined;
  const first = tasks.filter((_, i) => isPlanning(state, i));
  const work = tasks.filter((t, i) => !isPlanning(state, i) && !isClosing(t));
  const stage = (name: string, at: Phase, part: readonly TaskView[]) => ({ name, at, time: span(part, now) });
  const stages = [
    ...(council ? [stage('Öneri', 'proposing', first.filter((t) => t.id !== 'chief'))] : []),
    stage('Plan', 'planning', first.filter((t) => t.id === 'chief')),
    ...(council || phase === 'approval' ? [stage('Onay', 'approval', [])] : []),
    stage('İş', 'running', work), stage('Birleştirme', 'merging', tasks.filter(isClosing)),
  ];
  const at = stages.findIndex((s) => s.at === phase);
  const reached = at < 0 ? stages.length : at;
  return stages.flatMap(({ name, time, at: when }, i): Line => {
    const shown = time === undefined ? '' : ` ${duration(time)}`;
    const gap = i ? '   ' : '';
    if (i > reached) return [{ text: `${gap}○ ${name}`, dim: true }];
    if (i === reached) return [{ text: `${gap}${when === 'approval' ? '◆' : '●'} ${name}${shown}`, bold: true, ...(when === 'approval' ? { tone: 'warn' as const } : {}) }];
    // Görev gerekmeyen planda iş aşaması atlanmıştır.
    return when === 'running' && !work.length ? [{ text: `${gap}– ${name}`, dim: true }]
      : [{ text: `${gap}✓`, tone: 'ok' }, { text: ` ${name}${shown}`, dim: true }];
  });
}

/** Panodaki sağ sütun: süren işte son araç, bitende sonuç, bekleyende neyi beklediği. */
function activity(state: AppState, task: TaskView, index: number): Segment {
  if (task.error !== undefined) return { text: oneLine(task.error), tone: 'error' };
  if (task.status !== 'done' && task.notice) return { text: oneLine(task.notice), tone: 'warn' };
  if (task.status === 'running') return { text: task.log?.length ? oneLine(task.log.at(-1)!) : lastLine(task.text), dim: true };
  if (task.status === 'waiting') {
    const names = (task.dependsOn ?? []).flatMap((id) => state.tasks.find((t) => t.id === id)?.title ?? []);
    return { text: names.length ? `önce: ${oneLine(names.join(', '))}` : '', dim: true };
  }
  // Öneri ve planın son satırı bir şey anlatmaz; kim, ne kadar kullandı yazılır.
  const parts = isPlanning(state, index) ? [task.model ? shortModel(task.model) : '', usageText([task.usage])]
    : [task.changed ? `${task.changed} dosya` : '', lastLine(task.text)];
  return { text: parts.filter(Boolean).join(' · '), dim: true };
}

/** Ajan başına bir satır; numara gezinmede ayrıntıyı açar. logs: süren işin altında gösterilecek son araç sayısı. */
export function boardLines(state: AppState, indexes: readonly number[], columns: number, now: number, logs = 0): Line[] {
  return indexes.flatMap((i): Line[] => {
    const task = state.tasks[i]!;
    const status = STATUS[task.status];
    const time = task.startedAt === undefined ? '' : duration((task.endedAt ?? now) - task.startedAt);
    // /compare'de başlık sorunun kendisidir; ekranda zaten yazar.
    const title = activeMode(state) === 'compare' ? '' : truncate(oneLine(task.title), Math.max(10, Math.floor(columns / 3)));
    const open = task.status === 'running' && !task.notice && logs > 0 ? (task.log ?? []).slice(-logs) : [];
    const line: Line = [
      { text: `${i + 1} `, dim: true },
      { text: task.provider.padEnd(6), tone: task.provider },
      { text: ` ${status.mark}`, ...(status.tone ? { tone: status.tone } : task.status === 'running' ? { bold: true } : { dim: true }) },
      { text: ` ${time.padEnd(5)} `, dim: true },
      { text: title, ...(task.status === 'waiting' ? { dim: true } : {}) },
    ];
    const detail = open.length ? undefined : activity(state, task, i);
    if (detail?.text && columns - lineWidth(line) >= 10) line.push({ ...detail, text: `${title ? ' · ' : ''}${detail.text}` });
    return [fit(line, columns), ...open.map((entry) => fit([{ text: `${' '.repeat(17)}${oneLine(entry)}`, dim: true }], columns))];
  });
}
/** Panoda yer alanlar: plan bitince öneriler çekilir (süreleri aşama çizgisinde kalır). */
export const boardTasks = (state: AppState, all: boolean): number[] => {
  const indexes = state.tasks.map((_, i) => i);
  const work = indexes.filter((i) => !isPlanning(state, i));
  return all || !work.length ? indexes : work;
};

/** Metnin son anlamlı satırı (yalnız kuyruk taranır). */
export function lastLine(text: string): string {
  const lines = text.slice(-2000).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = sanitize(lines[i]!).trim();
    if (line && !/^[`{}[\],]+$/.test(line)) return line;
  }
  return '';
}
