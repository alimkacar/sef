import { describe, expect, it } from 'vitest';
import { diffRows, scrollBy, sliceBlocks, visibleTop, Wrapped } from './buffer.js';
import { lastLine } from './format.js';
import { reveal, sanitize, truncate, width, wrapLine } from './text.js';

describe('sanitize', () => {
  it('ANSI, OSC, DCS, C1, bidi ve kontrol karakterlerini temizler', () => {
    const dirty = 'a\x1b[31mb\x1b[0m\x1b]52;c;ZXZpbA==\x07c\x1b]0;baslik\x1b\\d\x1bPq\x1b\\e\x9b2Jf\x07\x08\u202eg\rh\x1bc';
    expect(sanitize(dirty)).toBe('abcdefgh');
  });
  it('sekmeyi boşluk yapar, CRLF korunur', () => {
    expect(sanitize('a\tb\r\nc')).toBe('a    b\nc');
  });
  it('yarım kalan dizide ESC bırakmaz', () => {
    expect(sanitize('x\x1b[3')).not.toContain('\x1b');
    expect(sanitize('x\x1b]0;yarım')).toBe('x');
  });
  it('incelemede gizli karakterleri görünür yapar', () => {
    expect(reveal('a\u202eb\x1b[2J')).toBe('a<U+202E>b<U+001B>[2J');
  });
});

describe('sarma', () => {
  it('kelime sınırından sarar, uzun kelimeyi böler', () => {
    expect(wrapLine('hello world', 6)).toEqual(['hello', 'world']);
    expect(wrapLine('abc def', 3)).toEqual(['abc', 'def']);
    expect(wrapLine('abcdefgh', 3)).toEqual(['abc', 'def', 'gh']);
    expect(wrapLine('', 3)).toEqual(['']);
  });
  it('hiçbir satır genişliği aşmaz, karakter kaybolmaz (geniş karakterler dahil)', () => {
    const line = 'Türkçe ığüşöç 漢字漢字漢字 👨‍👩‍👧 emoji ve çokuzunbirkelimebirlikte   son';
    for (let max = 2; max < 30; max++) {
      const rows = wrapLine(line, max);
      for (const row of rows) expect(width(row)).toBeLessThanOrEqual(max);
      expect(rows.join('').replace(/ /g, '')).toBe(line.replace(/ /g, ''));
    }
  });
  it('truncate genişliğe uyar', () => {
    expect(truncate('merhaba', 4)).toBe('mer…');
    expect(width(truncate('漢字漢字', 5))).toBeLessThanOrEqual(5);
  });
});

describe('Wrapped (artımlı)', () => {
  it('parça parça beslenince baştan sarmayla aynı sonucu verir', () => {
    const text = '# Başlık\n\n- madde bir iki üç dört beş\n```ts\nconst a = 1;\n```\n**kalın** son satır uzunca uzunca';
    const stream = new Wrapped();
    for (let i = 1; i <= text.length; i++) stream.update(text.slice(0, i), 12);
    expect(stream.rows).toEqual(new Wrapped().update(text, 12));
    expect(stream.rows.find((r) => r.text === 'const a = 1;')?.kind).toBe('code');
    expect(stream.rows.at(-1)?.kind).toBe('plain');
  });
  it('genişlik değişince yeniden sarar', () => {
    const w = new Wrapped();
    expect(w.update('aaa bbb', 3)).toHaveLength(2);
    expect(w.update('aaa bbb', 20)).toHaveLength(1);
  });
});

describe('diff ve kaydırma', () => {
  it('hunk içindeki "--- " satırı silme sayılır', () => {
    const rows = diffRows('--- a/x.sql\n+++ b/x.sql\n@@ -1,2 +1,2 @@\n--- eski\n+-- yeni\n ayni\n', 40);
    expect(rows.map((r) => r.kind)).toEqual(['file', 'file', 'hunk', 'del', 'add', 'plain']);
  });
  it('uzun diff satırı kesilmez', () => {
    const rows = diffRows(`@@ -0,0 +1 @@\n+${'z'.repeat(100)}`, 30);
    expect(rows.map((r) => r.text.replace('↳', '')).join('')).toContain('z'.repeat(100));
    expect(rows.every((r) => width(r.text) <= 30)).toBe(true);
  });
  it('takip, yukarı kaydırınca durur ve dibe inince açılır', () => {
    const up = scrollBy({ top: 0, follow: true }, -5, 100, 10);
    expect(up).toEqual({ top: 85, follow: false });
    expect(visibleTop(up, 200, 10)).toBe(85);
    expect(scrollBy(up, 999, 100, 10)).toEqual({ top: 90, follow: true });
  });
  it('bloklar arasından dilim alır', () => {
    const row = (text: string) => ({ text, kind: 'plain' as const, first: true });
    expect(sliceBlocks([[row('a'), row('b')], [row('c'), row('d')]], 1, 2).map((r) => r.text)).toEqual(['b', 'c']);
  });
  it('kart için son anlamlı satır', () => {
    expect(lastLine('bir\niki\n```\n\n')).toBe('iki');
  });
});
