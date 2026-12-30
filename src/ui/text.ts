/** Saf metin yardımcıları: temizleme, grafem, genişlik, sarma. */
import stringWidth from 'string-width';

const segmenter = new Intl.Segmenter('tr', { granularity: 'grapheme' });

/** OSC/DCS/CSI ve diğer ESC dizileri (8 bit C1 karşılıkları dahil). */
const ESCAPES = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?|(?:\x1b[P^_X]|[\x90\x98\x9e\x9f])[^\x1b\x9c\n]*(?:\x1b\\|\x9c)?|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]/g;
/** Satır sonu ve sekme dışındaki C0/C1 ile yön değiştirme (bidi) karakterleri. */
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;

/** Model/dosya kaynaklı metni terminale güvenli hale getirir. */
export function sanitize(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(ESCAPES, '').replace(/\t/g, '    ').replace(CONTROLS, '');
}

/** İnceleme için: kontrol karakteri silinmez, görünür yazılır (diske gidecek olan gizlenmesin). */
export function reveal(line: string): string {
  return line.replace(/\r$/, '').replace(/\t/g, '    ')
    .replace(CONTROLS, (c) => `<U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}>`);
}

export function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (s) => s.segment);
}
export function prevBoundary(text: string, index: number): number {
  return index <= 0 ? 0 : (segmenter.segment(text).containing(index - 1)?.index ?? 0);
}
export function nextBoundary(text: string, index: number): number {
  const found = segmenter.segment(text).containing(index);
  return found ? found.index + found.segment.length : text.length;
}

/** Tamamı tek sütunluk karakterler (ASCII + Latin, Türkçe dahil): pahalı ölçüm gerekmez. */
const NARROW = /^[\x20-\x7e\u00a1-\u00ac\u00ae-\u02ff]*$/;

export function width(text: string): number {
  return NARROW.test(text) ? text.length : stringWidth(text);
}

/** En fazla `max` sütun; taşarsa sonuna "…". */
export function truncate(text: string, max: number): string {
  if (max <= 0) return '';
  const head = text.slice(0, max * 8); // çok uzun satırın tamamını ölçme
  if (head.length === text.length && width(text) <= max) return text;
  let out = '';
  let used = 0;
  for (const g of graphemes(head)) {
    const w = width(g);
    if (used + w > max - 1) break;
    out += g;
    used += w;
  }
  return `${out}…`;
}

/** Kelime sınırından sarar; sığmayan kelimeyi böler. */
export function wrapLine(line: string, max: number): string[] {
  const limit = Math.max(1, max);
  const narrow = NARROW.test(line);
  if (narrow && line.length <= limit) return [line];
  const cells = narrow ? line : graphemes(line);
  const out: string[] = [];
  const join = (from: number, to: number) =>
    typeof cells === 'string' ? cells.slice(from, to) : cells.slice(from, to).join('');
  let start = 0;
  let used = 0;
  let space = -1;
  let seenWord = false;
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]!;
    const w = narrow ? 1 : width(cell);
    if (used + w > limit && i > start) {
      // Taşan karakter boşluksa orada kes; değilse son boşluktan, o da yoksa tam buradan.
      const cut = cell === ' ' && seenWord ? i : space;
      const end = cut > start ? cut : i;
      out.push(join(start, end));
      start = cut > start ? cut + 1 : i;
      used = 0;
      space = -1;
      seenWord = false;
      for (let j = start; j <= i && j < cells.length; j++) {
        if (cells[j] !== ' ') seenWord = true;
        if (j < i) used += narrow ? 1 : width(cells[j]!);
      }
      if (start > i) continue;
    }
    if (cell === ' ') {
      if (seenWord) space = i;
    } else seenWord = true;
    used += w;
  }
  if (start < cells.length || out.length === 0) out.push(join(start, cells.length));
  return out;
}
