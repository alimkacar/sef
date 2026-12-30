/** Yerel uygulama köprüsü: stdout'a durum yamaları (ndjson), stdin'den eylemler. Ağ yok. */
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import type { AppState, Controller, TaskView } from '../contracts/index.js';
import { COMMANDS } from '../core/commands.js';

export const PROTOCOL = 1;
const INTERVAL_MS = 100;
/** Yapıştırılmış uzun istemlere yeter; satır sonu gelmeyen girdi belleği şişirmesin. */
export const MAX_LINE = 4_000_000;

const ActionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('submit'), text: z.string() }),
  z.strictObject({ type: z.literal('cancel') }),
  z.strictObject({ type: z.literal('answerPlan'), note: z.string() }),
  z.strictObject({ type: z.literal('approve'), hash: z.string() }),
  z.strictObject({ type: z.literal('reject') }),
  z.strictObject({ type: z.literal('revise'), note: z.string() }),
  z.strictObject({ type: z.literal('quit') }),
]);
export type Action = z.infer<typeof ActionSchema>;

/** Akış yarım emojiyle bitebilir: yüksek vekil, eşi gelene kadar gönderilmez; ekler karakter sınırında kalır. */
function whole(text: string): string {
  const code = text.charCodeAt(text.length - 1);
  return code >= 0xd800 && code <= 0xdbff ? text.slice(0, -1) : text;
}

/** Başka yerde kesilmiş vekil çifti (ör. kısaltılan başlık) U+FFFD olur; Swift çözücüsü satırın tamamını reddederdi. */
const LONE_SURROGATE = /(?<!\\)((?:\\\\)*)\\ud[89a-f][0-9a-f]{2}/g;
const serialize = (message: object): string => `${JSON.stringify(message).replace(LONE_SURROGATE, '$1\\ufffd')}\n`;

interface TaskDelta { id: string; set?: Record<string, unknown>; append?: string }

/** Metin yalnız uzadıysa ek, değilse tamamı; diğer alanlar değiştiyse tam değeriyle, silinen null. */
function taskDelta(before: TaskView, after: TaskView): TaskDelta | undefined {
  const set: Record<string, unknown> = {};
  let append: string | undefined;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof TaskView>) {
    if (before[key] === after[key]) continue;
    if (key !== 'text') set[key] = after[key] ?? null;
    else {
      const old = whole(before.text);
      const text = whole(after.text);
      if (text === old) continue;
      if (text.startsWith(old)) append = text.slice(old.length);
      else set.text = text;
    }
  }
  const changed = Object.keys(set).length > 0;
  if (!changed && append === undefined) return undefined;
  return { id: after.id, ...(changed ? { set } : {}), ...(append === undefined ? {} : { append }) };
}

/** Kimliğe göre ek uygulanabilir mi: aynı id'ler aynı sırada ve yinelenmeden. */
const sameIds = (before: readonly TaskView[], after: readonly TaskView[]): boolean =>
  before.length === after.length && after.every((t, i) => t.id === before[i]!.id)
  && new Set(after.map((t) => t.id)).size === after.length;

/**
 * İstemciye en son yazılan durumdan farkı: referansı değişen üst düzey alanlar (silinen null);
 * görev listesi aynıysa görev başına fark, uzayan metinlerde yalnız ek. İstemci sırası: patch, tasks, summaryAppend.
 */
function diff(before: Partial<AppState>, after: AppState) {
  const patch: Record<string, unknown> = {};
  let tasks: TaskDelta[] = [];
  let summaryAppend: string | undefined;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof AppState>) {
    if (before[key] === after[key]) continue;
    if (key === 'tasks') {
      const old = before.tasks;
      if (old && sameIds(old, after.tasks)) tasks = after.tasks.flatMap((t, i) => (t === old[i] ? [] : taskDelta(old[i]!, t) ?? []));
      else patch.tasks = after.tasks.map((t) => ({ ...t, text: whole(t.text) }));
    } else if (key === 'summary') {
      const old = before.summary === undefined ? undefined : whole(before.summary);
      const summary = whole(after.summary);
      if (summary === old) continue;
      if (old !== undefined && summary.startsWith(old)) summaryAppend = summary.slice(old.length);
      else patch.summary = summary;
    } else if (key === 'skills') {
      // Skill gövdesi ve klasörü arayüze gitmez.
      patch.skills = after.skills.map(({ name, description }) => ({ name, description }));
    } else patch[key] = after[key] ?? null;
  }
  if (!Object.keys(patch).length && !tasks.length && summaryAppend === undefined) return undefined;
  return { patch, ...(tasks.length ? { tasks } : {}), ...(summaryAppend === undefined ? {} : { summaryAppend }) };
}

/**
 * onQuit bir kez çağrılır: quit eylemi, girdi sonu veya akış hatası. controller'ı kapatmak çağırana aittir.
 * Dönen işlev köprüyü durdurur.
 */
export function runBridge({ controller, input, output, onQuit, intervalMs = INTERVAL_MS }: {
  controller: Controller; input: Readable; output: Writable; onQuit: () => void; intervalMs?: number;
}): () => void {
  let sent: Partial<AppState> = {};
  let hello: object | undefined = { protocol: PROTOCOL, commands: COMMANDS };
  let writtenAt = 0;
  let timer: NodeJS.Timeout | undefined;
  /** output doldu: drain'e kadar değişiklikler birleşir. */
  let blocked = false;
  let stopped = false;
  let buffer = '';
  /** Sınırı aşan satırın kalanı atılıyor. */
  let skipping = false;
  /** Okuyan yavaşken satır biriktirilmez: yalnız son hata bekler. */
  let heldError: string | undefined;

  function write(message: object): void {
    if (output.write(serialize(message))) return;
    blocked = true;
    output.once('drain', () => {
      blocked = false;
      if (stopped) return;
      const error = heldError;
      heldError = undefined;
      if (error !== undefined) reject(error);
      schedule();
    });
  }

  function flush(): void {
    timer = undefined;
    if (stopped || blocked) return;
    const state = controller.getSnapshot();
    const changes = diff(sent, state);
    sent = state;
    if (!changes) return;
    writtenAt = Date.now();
    const first = hello;
    hello = undefined;
    write(first ? { hello: first, ...changes } : changes);
  }

  function schedule(): void {
    if (stopped || blocked || timer) return;
    const wait = writtenAt + intervalMs - Date.now();
    if (wait <= 0) flush();
    else timer = setTimeout(flush, wait);
  }

  const unsubscribe = controller.subscribe(schedule);

  function stop(): void {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    unsubscribe();
    input.off('data', onData);
    input.pause();
    buffer = '';
  }

  function quit(): void {
    if (stopped) return;
    stop();
    onQuit();
  }

  /** Hata metni satırın içeriğini tekrarlamaz. */
  function reject(error: string): void {
    if (blocked) heldError = error;
    else write({ error });
  }

  function handle(line: string): void {
    if (!line.trim()) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return reject('Geçersiz JSON');
    }
    const parsed = ActionSchema.safeParse(value);
    if (!parsed.success) return reject('Geçersiz eylem');
    const action = parsed.data;
    try {
      switch (action.type) {
        // Çekirdek /quit'i yalnız bildirir; TUI gibi burada da çıkış sayılır.
        case 'submit': return action.text.trim() === '/quit' ? quit() : controller.submit(action.text);
        case 'cancel': return controller.cancel();
        case 'answerPlan': return controller.answerPlan(action.note);
        case 'approve': return controller.approve(action.hash);
        case 'reject': return controller.reject();
        case 'revise': return controller.revise(action.note);
        case 'quit': return quit();
      }
    } catch {
      reject('Eylem uygulanamadı');
    }
  }

  function onData(chunk: string): void {
    let start = 0;
    for (let end = chunk.indexOf('\n'); end !== -1 && !stopped; start = end + 1, end = chunk.indexOf('\n', start)) {
      const line = buffer + chunk.slice(start, end);
      buffer = '';
      if (skipping) skipping = false;
      else if (line.length > MAX_LINE) reject('Satır çok uzun');
      else handle(line);
    }
    if (stopped || skipping) return;
    buffer += chunk.slice(start);
    if (buffer.length <= MAX_LINE) return;
    buffer = '';
    skipping = true;
    reject('Satır çok uzun');
  }

  // Dinleyiciler durduktan sonra da kalır: geç gelen EPIPE süreci düşürmesin.
  output.on('error', quit);
  input.on('error', quit);
  input.on('end', quit);
  input.on('close', quit);
  flush(); // ilk satır: hello + bütün durum
  input.setEncoding('utf8'); // parça sınırında bölünen karakterleri birleştirir
  input.on('data', onData);
  return stop;
}
