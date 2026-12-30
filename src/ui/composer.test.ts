import { describe, expect, it } from 'vitest';
import { composerReducer, emptyComposer, layout, submitComposer, type ComposerAction, type ComposerState } from './composer.js';

const run = (actions: ComposerAction[], state: ComposerState = emptyComposer) => actions.reduce(composerReducer, state);
const typed = (text: string, state?: ComposerState) => run([{ type: 'insert', text }], state);

describe('composer', () => {
  it('birleşik karakter ve emojiyi grafem olarak siler', () => {
    for (const g of ['👨‍👩‍👧', '🇹🇷', 'e\u0301', 'ğ', 'İ']) {
      expect(run([{ type: 'backspace' }], typed(`a${g}`)).text).toBe('a');
      expect(run([{ type: 'left' }, { type: 'delete' }], typed(`a${g}`)).text).toBe('a');
    }
  });
  it('Home/End, Ctrl+U/W satır bazında çalışır', () => {
    const s = typed('bir\niki üç');
    expect(run([{ type: 'home' }], s).cursor).toBe(4);
    expect(run([{ type: 'killWord' }], s).text).toBe('bir\niki ');
    expect(run([{ type: 'killLine' }], s).text).toBe('bir\n');
    expect(run([{ type: 'killLine' }, { type: 'killLine' }], s).text).toBe('bir');
    expect(run([{ type: 'home' }, { type: 'left' }, { type: 'home' }, { type: 'end' }], s).cursor).toBe(3);
  });
  it('\\+Enter yeni satır, boş giriş gönderilmez', () => {
    const first = submitComposer(typed('a\\'));
    expect(first).toMatchObject({ value: null, state: { text: 'a\n' } });
    expect(submitComposer(typed('   ')).value).toBeNull();
    expect(submitComposer(typed('selam')).value).toBe('selam');
  });
  it('geçmiş yalnız ilk/son satırdayken; taslak korunur', () => {
    let s = submitComposer(typed('eski')).state;
    s = submitComposer(typed('yeni', s)).state;
    s = typed('taslak\nikinci', s);
    const up: ComposerAction = { type: 'up', width: 40 };
    const down: ComposerAction = { type: 'down', width: 40 };
    s = run([up], s);
    expect(s.text).toBe('taslak\nikinci'); // önce satır yukarı
    s = run([up], s);
    expect(s.text).toBe('yeni');
    s = run([up, up], s);
    expect(s.text).toBe('eski');
    s = run([down, down], s);
    expect(s.text).toBe('taslak\nikinci');
  });
  it('görsel satır ve imleç sütunu (geniş karakter)', () => {
    expect(layout('abcdef', 6, 3)).toMatchObject({ rows: ['abc', 'def', ''], row: 2, col: 0 });
    expect(layout('漢字ab', 2, 4)).toMatchObject({ rows: ['漢字', 'ab'], row: 1, col: 0 });
    expect(layout('ğ👍x', 3, 10)).toMatchObject({ row: 0, col: 3 });
  });
});
