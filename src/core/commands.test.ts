import { describe, expect, it } from 'vitest';
import { parseCommand } from './commands.js';

describe('parseCommand', () => {
  it('düz metin ve @ref ayrıştırır', () => {
    expect(parseCommand('bak @a.ts, ve @src/b.ts:10-40 a@b.com')).toEqual({
      type: 'run', text: 'bak @a.ts, ve @src/b.ts:10-40 a@b.com', refs: ['a.ts', 'src/b.ts:10-40'],
    });
  });
  it('komutları ayrıştırır', () => {
    expect(parseCommand('/compare')).toEqual({ type: 'set', mode: 'compare' });
    expect(parseCommand('/codex')).toEqual({ type: 'set', mode: 'direct', target: 'codex' });
    expect(parseCommand('/codex selam')).toMatchObject({ type: 'run', kind: 'direct', target: 'codex', persist: true, text: 'selam' });
    expect(parseCommand('/orch iş')).toMatchObject({ type: 'run', kind: 'orch', text: 'iş' });
    expect(parseCommand('/new').type).toBe('new');
    expect(parseCommand('/quit').type).toBe('quit');
    expect(parseCommand('/help').type).toBe('help');
    expect(parseCommand('/yok').type).toBe('invalid');
    expect(parseCommand('  ').type).toBe('empty');
    expect(parseCommand('/effort')).toEqual({ type: 'effort' });
    expect(parseCommand('/effort max')).toEqual({ type: 'effort', level: 'max' });
    expect(parseCommand('/effort codex auto')).toEqual({ type: 'effort', target: 'codex', level: 'auto' });
    for (const bad of ['/effort ultra', '/effort max codex', '/effort low high']) expect(parseCommand(bad).type).toBe('invalid');
    expect(parseCommand('/model')).toEqual({ type: 'model' });
    expect(parseCommand('/model opus')).toEqual({ type: 'model', name: 'opus' });
    expect(parseCommand('/model şef opus')).toEqual({ type: 'model', slot: 'chief', name: 'opus' });
    expect(parseCommand('/model codex auto')).toEqual({ type: 'model', slot: 'codex', name: 'auto' });
    for (const bad of ['/model a b', '/model --yolo', '/model claude -x']) expect(parseCommand(bad).type).toBe('invalid');
    expect(parseCommand('/usr/bin nedir')).toMatchObject({ type: 'run', text: '/usr/bin nedir' });
  });
});

describe('konsey komutları', () => {
  it('iş metni ile üye ayarını ayırır', () => {
    expect(parseCommand('/konsey')).toEqual({ type: 'set', mode: 'council' });
    expect(parseCommand('/konsey @a.ts düzelt')).toMatchObject({ type: 'run', kind: 'council', refs: ['a.ts'] });
    expect(parseCommand('/konsey codex')).toEqual({ type: 'seat', target: 'codex' });
    expect(parseCommand('/konsey codex gpt-6.3-astra xhigh')).toEqual({ type: 'seat', target: 'codex', name: 'gpt-6.3-astra', level: 'xhigh' });
    expect(parseCommand('/konsey agy auto')).toEqual({ type: 'seat', target: 'agy', name: 'auto', level: 'auto' });
    expect(parseCommand('/konsey claude kapalı')).toEqual({ type: 'seat', target: 'claude', off: true });
    expect(parseCommand('/konsey claude max')).toEqual({ type: 'seat', target: 'claude', level: 'max' });
    for (const job of ['codex çıktısını ayrıştır', 'claude --yolo', 'codex adaptörünü baştan sona incele']) {
      expect(parseCommand(`/konsey ${job}`)).toMatchObject({ type: 'run', kind: 'council' });
    }
    expect(parseCommand('/onay')).toEqual({ type: 'approve' });
    expect(parseCommand('/devam')).toEqual({ type: 'proceed' });
    expect(parseCommand('/effort şef xhigh')).toEqual({ type: 'effort', target: 'chief', level: 'xhigh' });
  });
});
