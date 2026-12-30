import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Skill } from '../contracts/index.js';
import { reply, settled, setup, tempDir, type Script } from './testing/fakes.js';

describe('konuşma geçmişi', () => {
  it('turlar birikir; hedef değişince yeni ajan öncekini görür, eski ajan yalnız kaçırdığını alır', async () => {
    const { providers, controller } = setup((p) => { p.claude.script = reply('mavi', 's1'); p.codex.script = reply('yeşil', 'c1'); });
    for (const text of ['renk?', '/codex peki sen?', '/claude karşılaştır']) {
      controller.submit(text);
      await settled(controller);
    }
    const state = controller.getSnapshot();
    expect(state.history.map((t) => [t.prompt, t.summary])).toEqual([['renk?', 'mavi'], ['peki sen?', 'yeşil']]);
    expect(providers.codex.calls[0]!.prompt).toContain('mavi');
    const third = providers.claude.calls[1]!;
    expect(third.sessionId).toBe('s1');
    expect(third.prompt).toContain('yeşil');
    expect(third.prompt).not.toContain('mavi');
  });

  it('yeniden açılışta sürer; /new ve /history arasında geçilir; dosya yalnız sahibine açık', async () => {
    const historyDir = tempDir();
    const first = setup((p) => { p.codex.script = reply('bir', 'c1'); }, { historyDir });
    first.controller.submit('/codex ilk');
    await settled(first.controller);
    await first.controller.dispose();
    const folder = join(historyDir, readdirSync(historyDir)[0]!);
    expect(statSync(join(folder, readdirSync(folder)[0]!)).mode & 0o777).toBe(0o600);

    const { controller, providers } = setup(undefined, { historyDir, workspace: first.workspace });
    expect(controller.getSnapshot()).toMatchObject({ target: 'codex', history: [{ prompt: 'ilk', summary: 'bir' }] });
    controller.submit('devam');
    await settled(controller);
    expect(providers.codex.calls[0]!.sessionId).toBe('c1');
    controller.submit('/new');
    expect(controller.getSnapshot().history).toEqual([]);
    controller.submit('başka');
    await settled(controller);
    controller.submit('/history');
    expect(controller.getSnapshot().message?.text).toMatch(/1\. .*başka\n.*2\. .*2 tur · ilk/);
    controller.submit('/history 2');
    expect(controller.getSnapshot().history.map((t) => t.prompt)).toEqual(['ilk', 'devam']);
    await controller.dispose();
  });

  it('iki pencere aynı konuşmayı ezmez', async () => {
    const historyDir = tempDir();
    const seed = setup((p) => { p.claude.script = reply('ilk', 's1'); }, { historyDir });
    seed.controller.submit('ortak');
    await settled(seed.controller);
    await seed.controller.dispose();
    const [a, b] = [setup(undefined, { historyDir, workspace: seed.workspace }), setup(undefined, { historyDir, workspace: seed.workspace })];
    a.controller.submit('A');
    await settled(a.controller);
    b.controller.submit('B');
    await settled(b.controller);
    // İkinci pencere aynı CLI oturumuna yazmaz; bağlamı geçmişten alır.
    expect(a.providers.claude.calls[0]!.sessionId).toBe('s1');
    expect(b.providers.claude.calls[0]!.sessionId).toBeUndefined();
    expect(b.providers.claude.calls[0]!.prompt).toContain('ilk');
    expect(b.controller.getSnapshot().history.map((t) => t.prompt)).toEqual(['ortak']);
    const folder = join(historyDir, readdirSync(historyDir)[0]!);
    expect(readdirSync(folder).filter((f) => f.endsWith('.json'))).toHaveLength(2);
  });

  it('CLI oturumu kaybolduysa geçmişle yeni oturumda bir kez sorar', async () => {
    const { providers, controller } = setup((p) => { p.claude.script = reply('mavi', 's1'); });
    controller.submit('renk?');
    await settled(controller);
    providers.claude.script = async function* (req) {
      if (req.sessionId) yield { type: 'error', code: 'session_lost', message: 'oturum bulunamadı' };
      else yield { type: 'done', text: 'tamam', sessionId: 's2' };
    };
    controller.submit('devam');
    const state = await settled(controller);
    expect(state.summary).toBe('tamam');
    expect(state.tasks[0]!.error).toBeUndefined();
    expect(providers.claude.calls.at(-1)!.prompt).toContain('mavi');
  });
});

describe('araç ve skill', () => {
  const skill: Skill = { name: 'kod-sor', description: '', dir: '/s', text: 'YÖNERGE' };
  it('araç kullanımı kaydedilir', async () => {
    const script: Script = async function* () {
      yield { type: 'delta', text: 'bakıyorum' };
      yield { type: 'tool', name: 'Read', detail: 'a.ts' };
      yield { type: 'done', text: 'sonuç' };
    };
    const { controller } = setup((p) => { p.codex.script = script; });
    controller.submit('/codex tara');
    expect((await settled(controller)).tasks[0]).toMatchObject({ text: 'sonuç', log: ['Read a.ts'] });
  });
  it('/skill metni seçili hedefe yönergeyle gider', async () => {
    const { providers, controller } = setup(undefined, { skills: [skill] });
    controller.submit('/codex');
    controller.submit('/kod-sor şunu');
    const state = await settled(controller);
    expect(providers.codex.calls[0]!.prompt).toMatch(/<<<SKILL [\s\S]*YÖNERGE[\s\S]*şunu$/);
    expect(state.prompt).toBe('/kod-sor şunu');
  });
});
