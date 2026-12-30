/** Metin -> görsel satır (artımlı önbellek), diff sınıflandırma ve kaydırma hesabı. */
import type { ProviderId } from '../contracts/index.js';
import type { Line } from './format.js';
import { reveal, sanitize, wrapLine } from './text.js';

export type Kind =
  | 'plain' | 'heading' | 'list' | 'code' | 'fence' | 'dim' | 'error' | 'strong' | 'warn'
  | 'user' | 'add' | 'del' | 'hunk' | 'file';
/** Yanıtın sahibi: soldaki renkli çizgi. joint: birden çok ajanın ortak sonucu. */
export type Mark = ProviderId | 'joint';
export interface Row {
  text: string;
  kind: Kind;
  /** Mantıksal satırın ilk görsel satırı. */ first: boolean;
  mark?: Mark;
  /** Metnin solundaki soluk sütun (diff satır numarası). */ gutter?: string;
  /** Hazır biçimli satır; verilirse text yerine bu çizilir. */ line?: Line;
}

export function pushRows(rows: Row[], line: string, max: number, kind: Kind, mark?: Mark): void {
  const parts = wrapLine(line, max);
  for (let i = 0; i < parts.length; i++) rows.push({ text: parts[i]!, kind, first: i === 0, ...(mark ? { mark } : {}) });
}

export function plainRows(text: string, max: number, kind: Kind, mark?: Mark): Row[] {
  const rows: Row[] = [];
  for (const line of sanitize(text).split('\n')) pushRows(rows, line, max, kind, mark);
  return rows;
}

/**
 * Akan metin için artımlı sarma: metin yalnız sona eklendiyse yalnız son mantıksal satır
 * ve yenileri sarılır. Markdown türü (kod bloğu durumu) burada satır bazında belirlenir.
 */
export class Wrapped {
  readonly rows: Row[] = [];
  private source = '';
  private max = 0;
  private tailStart = 0; // son mantıksal satırın metindeki başı
  private tailRow = 0; // o satırdan önceki görsel satır sayısı
  private inCode = false; // o satırdan önceki kod bloğu durumu
  constructor(private readonly mark?: Mark) {}

  update(text: string, max: number): Row[] {
    if (max === this.max && text === this.source) return this.rows;
    if (max !== this.max || !text.startsWith(this.source)) {
      this.tailStart = this.tailRow = 0;
      this.inCode = false;
    }
    this.source = text;
    this.max = max;
    this.rows.length = this.tailRow;
    if (!text) return this.rows;
    for (let pos = this.tailStart; ; ) {
      const end = text.indexOf('\n', pos);
      const line = sanitize(text.slice(pos, end < 0 ? text.length : end));
      this.tailStart = pos;
      this.tailRow = this.rows.length;
      const fence = /^\s*```/.test(line);
      const kind: Kind = fence ? 'fence' : this.inCode ? 'code'
        : /^#{1,6}\s/.test(line) ? 'heading'
        : /^\s*(?:[-*+]|\d+\.)\s/.test(line) ? 'list' : 'plain';
      pushRows(this.rows, line, max, kind, this.mark);
      if (end < 0) return this.rows;
      if (fence) this.inCode = !this.inCode;
      pos = end + 1;
    }
  }
}

/**
 * Unified diff; hunk satır sayıları izlenir, böylece "--- x" silinen satır başlık sanılmaz.
 * numbered: solda dosyadaki satır numarası (silinende eski, diğerlerinde yeni).
 */
export function diffRows(diff: string, max: number, numbered = false): Row[] {
  const rows: Row[] = [];
  let oldLeft = 0;
  let newLeft = 0;
  let oldAt = 0;
  let newAt = 0;
  const last = numbered ? Math.max(0, ...[...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)]
    .map((m) => Math.max(Number(m[1]) + Number(m[2] ?? 1), Number(m[3]) + Number(m[4] ?? 1)))) : 0;
  const digits = numbered ? String(last).length + 1 : 0;
  const lines = diff.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const raw of lines) {
    let kind: Kind = 'file';
    let number = 0;
    if (oldLeft > 0 || newLeft > 0) {
      if (raw.startsWith('+')) { kind = 'add'; newLeft--; number = newAt++; }
      else if (raw.startsWith('-')) { kind = 'del'; oldLeft--; number = oldAt++; }
      else if (raw.startsWith('\\')) kind = 'dim';
      else { kind = 'plain'; oldLeft--; newLeft--; number = newAt++; oldAt++; }
    } else {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
      if (hunk) {
        kind = 'hunk';
        oldLeft = Number(hunk[2] ?? 1);
        newLeft = Number(hunk[4] ?? 1);
        oldAt = Number(hunk[1]);
        newAt = Number(hunk[3]);
      } else if (raw.startsWith('\\')) kind = 'dim';
    }
    // Uzun satır kesilmez, sarılır; devam satırı "↳" ile işaretlenir.
    const gutter = kind === 'file' ? 0 : digits;
    wrapLine(reveal(raw), Math.max(2, max - 1 - gutter)).forEach((text, i) =>
      rows.push({
        text: i === 0 ? text : `↳${text}`, kind, first: i === 0,
        ...(gutter ? { gutter: `${i === 0 && number ? number : ''}`.padStart(gutter - 1) + ' ' } : {}),
      }));
  }
  return rows;
}

export interface Scroll { top: number; follow: boolean }

export function visibleTop(scroll: Scroll, total: number, height: number): number {
  const last = Math.max(0, total - height);
  return scroll.follow ? last : Math.min(Math.max(0, scroll.top), last);
}

export function scrollBy(scroll: Scroll, delta: number, total: number, height: number): Scroll {
  const last = Math.max(0, total - height);
  const top = Math.min(Math.max(0, visibleTop(scroll, total, height) + delta), last);
  return { top, follow: top >= last };
}

/** Blokları birleştirmeden [top, top+height) aralığını verir. */
export function sliceBlocks(blocks: readonly Row[][], top: number, height: number): Row[] {
  const out: Row[] = [];
  let offset = 0;
  for (const block of blocks) {
    const from = Math.max(0, top - offset);
    const to = Math.min(block.length, top + height - offset);
    for (let i = from; i < to; i++) out.push(block[i]!);
    offset += block.length;
    if (offset >= top + height) break;
  }
  return out;
}
