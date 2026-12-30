/** Çok satırlı giriş: saf durum makinesi. İmleç hep grafem sınırındaki kod birimi indeksidir. */
import { graphemes, nextBoundary, prevBoundary, width } from './text.js';

export interface ComposerState {
  text: string;
  cursor: number;
  history: string[];
  /** Geçmişte gezinirken konum; yoksa null. */
  index: number | null;
  draft: string;
}
export type ComposerAction =
  | { type: 'insert'; text: string }
  | { type: 'newline' | 'backspace' | 'delete' | 'left' | 'right' | 'home' | 'end' | 'killLine' | 'killWord' }
  | { type: 'up' | 'down'; width: number };

export const emptyComposer: ComposerState = { text: '', cursor: 0, history: [], index: null, draft: '' };

export interface Layout {
  rows: string[];
  /** Her görsel satırın metindeki başlangıcı. */
  starts: number[];
  row: number;
  col: number;
}

/** Karakter bazlı sarma (imleç eşlemesi için kelime sarma yok). */
export function layout(text: string, cursor: number, max: number): Layout {
  const limit = Math.max(2, max);
  const rows: string[] = [];
  const starts: number[] = [];
  let offset = 0;
  for (const line of text.split('\n')) {
    const lineEnd = offset + line.length;
    let row = '';
    let used = 0;
    let start = offset;
    let pos = offset;
    const cells = /^[\x20-\x7e]*$/.test(line) ? line : graphemes(line);
    for (const g of cells) {
      const w = width(g);
      if (used + w > limit) {
        rows.push(row);
        starts.push(start);
        row = '';
        used = 0;
        start = pos;
      }
      row += g;
      used += w;
      pos += g.length;
    }
    rows.push(row);
    starts.push(start);
    // Dolu satırın sonundaki imleç bir alt satıra düşer.
    if (cursor === lineEnd && used >= limit) {
      rows.push('');
      starts.push(lineEnd);
    }
    offset = lineEnd + 1;
  }
  let current = 0;
  while (current + 1 < starts.length && starts[current + 1]! <= cursor) current++;
  return { rows, starts, row: current, col: width(text.slice(starts[current], cursor)) };
}

const lineStart = (text: string, cursor: number) => (cursor <= 0 ? 0 : text.lastIndexOf('\n', cursor - 1) + 1);
const lineEnd = (text: string, cursor: number) => {
  const end = text.indexOf('\n', cursor);
  return end < 0 ? text.length : end;
};

const edit = (s: ComposerState, from: number, to: number, insert = ''): ComposerState => ({
  ...s,
  text: s.text.slice(0, from) + insert + s.text.slice(to),
  cursor: from + insert.length,
  index: null,
});

const recall = (s: ComposerState, index: number | null): ComposerState => {
  const text = index === null ? s.draft : s.history[index]!;
  return { ...s, index, text, cursor: text.length };
};

function vertical(s: ComposerState, step: -1 | 1, max: number): ComposerState {
  const view = layout(s.text, s.cursor, max);
  const target = view.row + step;
  if (target < 0) {
    if (s.history.length === 0) return s;
    if (s.index === null) return recall({ ...s, draft: s.text }, s.history.length - 1);
    return recall(s, Math.max(0, s.index - 1));
  }
  if (target >= view.rows.length) {
    if (s.index === null) return s;
    return recall(s, s.index + 1 < s.history.length ? s.index + 1 : null);
  }
  let cursor = view.starts[target]!;
  let used = 0;
  for (const g of graphemes(view.rows[target]!)) {
    used += width(g);
    if (used > view.col) break;
    cursor += g.length;
  }
  return { ...s, cursor };
}

export function composerReducer(s: ComposerState, a: ComposerAction): ComposerState {
  const { text, cursor } = s;
  switch (a.type) {
    case 'insert': return edit(s, cursor, cursor, a.text);
    case 'newline': return edit(s, cursor, cursor, '\n');
    case 'backspace': return edit(s, prevBoundary(text, cursor), cursor);
    case 'delete': return cursor >= text.length ? s : edit(s, cursor, nextBoundary(text, cursor));
    case 'left': return { ...s, cursor: prevBoundary(text, cursor) };
    case 'right': return { ...s, cursor: nextBoundary(text, cursor) };
    case 'home': return { ...s, cursor: lineStart(text, cursor) };
    case 'end': return { ...s, cursor: lineEnd(text, cursor) };
    case 'killLine': {
      const start = lineStart(text, cursor);
      return edit(s, start < cursor ? start : Math.max(0, cursor - 1), cursor);
    }
    case 'killWord': {
      let from = cursor;
      while (from > 0 && text[from - 1] === ' ') from--;
      if (from === cursor && text[from - 1] === '\n') return edit(s, from - 1, cursor);
      while (from > 0 && !/\s/.test(text[from - 1]!)) from--;
      return edit(s, from, cursor);
    }
    case 'up': return vertical(s, -1, a.width);
    case 'down': return vertical(s, 1, a.width);
  }
}

/** Enter. `\` ile biten satırda yeni satır açar; boş girişte hiçbir şey yapmaz. */
export function submitComposer(s: ComposerState): { state: ComposerState; value: string | null } {
  const { text, cursor } = s;
  if (text[cursor - 1] === '\\' && lineEnd(text, cursor) === cursor) {
    return { state: edit(s, cursor - 1, cursor, '\n'), value: null };
  }
  if (!text.trim()) return { state: s, value: null };
  const history = s.history.at(-1) === text ? s.history : [...s.history, text].slice(-100);
  return { state: { ...emptyComposer, history }, value: text };
}
