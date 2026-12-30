import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fail, gate, reply, settled, setup, writes, type Script } from './testing/fakes.js';

const idle = (kit: ReturnType<typeof setup>) => vi.waitFor(() => expect(kit.controller.getSnapshot().phase).toBe('idle'));

describe('tek ajan', () => {
  it('yanıtı özet yapar, masasında çalışır ve oturumu sürdürür; /new sıfırlar', async () => {
    const { providers, controller, root } = setup((p) => { p.claude.script = reply('selam', 's1'); });
    controller.submit('merhaba');
    expect((await settled(controller)).summary).toBe('selam');
    controller.submit('devam');
    await settled(controller);
    const [first, second] = providers.claude.calls;
    expect(second).toMatchObject({ sessionId: 's1', system: first!.system, desk: first!.desk });
    expect(first!.model).toBeUndefined(); // kullanıcının CLI ayarı
    expect(first!.desk.startsWith(root)).toBe(false);
    controller.submit('/new');
    controller.submit('yeni');
    await settled(controller);
    expect(providers.claude.calls[2]!.sessionId).toBeUndefined();
  });
  it('dosya değiştirirse diff onaya gelir; onaylanmadan proje değişmez', async () => {
    const kit = setup((p) => { p.claude.script = writes({ 'a.ts': 'const a = 9;\n', 'yeni/c.ts': 'c\n' }); });
    kit.controller.submit('düzelt');
    const state = await settled(kit.controller);
    expect(state.review!.files.map((f) => [f.path, f.kind])).toEqual([['a.ts', 'changed'], ['yeni/c.ts', 'new']]);
    expect(kit.file('a.ts')).toBe('const a = 1;\n');
    kit.controller.submit('başka iş');
    expect(kit.controller.getSnapshot().message?.level).toBe('error');
    kit.controller.approve('yanlış');
    kit.controller.approve(state.review!.diffHash);
    await idle(kit);
    expect(kit.file('a.ts')).toBe('const a = 9;\n');
    expect(kit.file('yeni/c.ts')).toBe('c\n');
    expect(kit.controller.getSnapshot().decision).toBe('applied');
  });
  it('reddedilen değişiklik masadan da silinir; inceleme sırasında değişen dosya ezilmez', async () => {
    const kit = setup((p) => { p.claude.script = writes({ 'c.ts': 'c\n' }); });
    kit.controller.submit('ekle');
    await settled(kit.controller);
    kit.controller.reject();
    kit.providers.claude.script = async function* (req) { yield { type: 'done', text: String(existsSync(join(req.desk, 'c.ts'))) }; };
    kit.controller.submit('var mı');
    expect((await settled(kit.controller)).summary).toBe('false');

    kit.providers.claude.script = writes({ 'a.ts': 'ajan\n' });
    kit.controller.submit('yaz');
    const { review } = await settled(kit.controller);
    writeFileSync(join(kit.root, 'a.ts'), 'ben\n');
    kit.controller.approve(review!.diffHash);
    await idle(kit);
    expect(kit.controller.getSnapshot().message?.text).toContain('Ajanlar başladıktan sonra değişti: a.ts');
    expect(kit.file('a.ts')).toBe('ben\n');
  });
  it('düzeltme aynı oturum ve masada sürer, diff ilk hale göre çıkar; olmazsa önceki diff geri gelir', async () => {
    const kit = setup((p) => { p.claude.script = writes({ 'a.ts': 'const a = 9;\n', 'c.ts': 'c\n' }, 'ilk', 's1'); });
    kit.controller.submit('düzelt');
    const first = (await settled(kit.controller)).review!;
    kit.providers.claude.script = fail('çöktü');
    kit.controller.revise('c olmasın');
    expect((await settled(kit.controller)).review).toBe(first);
    kit.providers.claude.script = async function* (req, signal) {
      unlinkSync(join(req.desk, 'c.ts'));
      yield* reply('sildim', 's1')(req, signal);
    };
    kit.controller.revise('c olmasın');
    const state = await settled(kit.controller);
    expect(kit.providers.claude.calls.at(-1)).toMatchObject({ sessionId: 's1', desk: kit.providers.claude.calls[0]!.desk, prompt: expect.stringContaining('c olmasın') });
    expect(state).toMatchObject({ phase: 'review', summary: 'sildim' });
    expect(state.review!.files.map((f) => f.path)).toEqual(['a.ts']);
    kit.controller.approve(state.review!.diffHash);
    await idle(kit);
    expect(kit.file('a.ts')).toBe('const a = 9;\n');
  });
  it('/geri uygulananı sırayla geri alır; sonradan elle değişen dosyayı ezmez; kararlar ölçüme yazılır', async () => {
    const kit = setup((p) => { p.claude.script = writes({ 'a.ts': 'bir\n', 'yeni.ts': 'y\n' }); });
    const apply = async (text: string) => {
      kit.controller.submit(text);
      kit.controller.approve((await settled(kit.controller)).review!.diffHash);
      await idle(kit);
    };
    const undo = async () => { kit.controller.submit('/geri'); await idle(kit); return kit.controller.getSnapshot(); };
    await apply('ilk');
    kit.providers.claude.script = writes({ 'a.ts': 'iki\n' });
    await apply('ikinci');
    writeFileSync(join(kit.root, 'a.ts'), 'elle\n');
    expect((await undo()).message?.text).toContain('Uygulandıktan sonra değişti: a.ts');
    expect(kit.file('a.ts')).toBe('elle\n');
    writeFileSync(join(kit.root, 'a.ts'), 'iki\n');
    expect((await undo()).decision).toBe('undone');
    expect(kit.file('a.ts')).toBe('bir\n');
    expect((await undo()).history[0]!.decision).toBe('undone');
    expect([kit.file('a.ts'), existsSync(join(kit.root, 'yeni.ts'))]).toEqual(['const a = 1;\n', false]);
    expect((await undo()).message?.text).toBe('Geri alınacak değişiklik yok');
    await kit.controller.dispose();
    const decisions = readFileSync(kit.metricsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.decision);
    expect(decisions.map((m) => m.decision)).toEqual(['applied', 'applied', 'undone', 'undone']);
    expect(decisions[0]).toMatchObject({ provider: 'claude', files: 2, mode: 'direct', waitedMs: expect.any(Number) });
  });
  it("yeni oturum dosya haritasını ve CLI'ın yüklemediği yönergeyi bir kez alır", async () => {
    const kit = setup((p) => { p.claude.script = reply('tamam', 's1'); p.codex.script = reply('tamam', 's2'); });
    Object.assign(kit.providers.codex, { rules: () => ['AGENTS.md'] });
    writeFileSync(join(kit.root, 'AGENTS.md'), 'KURAL BİR\n');
    writeFileSync(join(kit.root, 'CLAUDE.md'), '@AGENTS.md\n');
    for (const text of ['bir', 'iki', '/codex üç']) { kit.controller.submit(text); await settled(kit.controller); }
    expect(kit.providers.claude.calls.map((c) => c.prompt.split('KURAL BİR').length - 1)).toEqual([1, 0]);
    expect(kit.providers.codex.calls[0]!.prompt).not.toContain('KURAL');
    expect(kit.providers.claude.calls.map((c) => c.prompt.includes('./: AGENTS.md CLAUDE.md a.ts b.ts'))).toEqual([true, false]);
  });
  it('@dosya istekten önce gelir; okunamayan çağrı yapmadan hata verir', async () => {
    const { providers, controller } = setup();
    controller.submit('açıkla @a.ts');
    await settled(controller);
    expect(providers.claude.calls[0]!.prompt).toMatch(/const a = 1;[\s\S]*açıkla/);
    controller.submit('bak @yok.ts');
    expect((await settled(controller)).message?.level).toBe('error');
    expect(providers.claude.calls).toHaveLength(1);
  });
  it('sonuçsuz biten akış hata olur; API anahtarlı girişte hiç çağrılmaz', async () => {
    const { controller } = setup((p) => { p.claude.script = async function* () { yield { type: 'delta', text: 'a' }; }; });
    controller.submit('x');
    expect((await settled(controller)).tasks[0]!.error).toContain('protocol');
    const api = setup((p) => { p.claude.health = { available: true, authMode: 'api' }; });
    api.controller.submit('x');
    expect((await settled(api.controller)).message?.level).toBe('error');
    expect(api.providers.claude.calls).toHaveLength(0);
  });
});

it('/compare paralel başlar, kapalıyı atlar, biri çökünce diğerleri kalır; dosyalar uygulanmaz', async () => {
  const claude = gate('claude cevabı');
  const { providers, controller } = setup((p) => {
    p.claude.script = async function* (req, signal) { await writes({ 'c.ts': '1' })(req, signal)[Symbol.asyncIterator]().next(); yield* claude.script(req, signal); };
    p.codex.script = fail('codex çöktü');
    p.agy.health = { available: false, authMode: 'unknown' };
  });
  controller.submit('/compare soru');
  await vi.waitFor(() => expect([providers.claude.calls.length, providers.codex.calls.length]).toEqual([1, 1]));
  claude.open();
  const s = await settled(controller);
  expect(s.summary).toContain('claude cevabı');
  expect(s.summary).toContain('codex çöktü');
  expect(s.review).toBeUndefined();
  expect(s.tasks[0]!.notice).toContain('uygulanmaz');
  expect(providers.agy.calls).toHaveLength(0);
  expect(s.mode).toBe('direct');
});

it('iptal, sinyali dinlemeyen sağlayıcıda bile hemen olur', async () => {
  const { controller, providers } = setup((p) => { p.claude.script = gate().script; });
  controller.submit('x');
  await vi.waitFor(() => expect(providers.claude.calls).toHaveLength(1));
  controller.cancel();
  expect((await settled(controller)).tasks[0]!.status).toBe('cancelled');
});

it('ölçümde istem, yol, yanıt ve hata metni bulunmaz', async () => {
  const { controller, metricsPath, providers } = setup((p) => {
    p.claude.script = reply('GIZLIYANIT');
    p.codex.script = fail('GIZLIHATA');
  });
  controller.submit('/compare GIZLIISTEM @a.ts');
  await settled(controller);
  expect(providers.claude.calls[0]!.prompt).toContain('GIZLIISTEM');
  await controller.dispose();
  const log = readFileSync(metricsPath, 'utf8');
  expect(log.trim().split('\n')).toHaveLength(3);
  expect(log).not.toMatch(/GIZLI|a\.ts/);
});

it('araç günlüğü zamanlarıyla birlikte büyür ve kırpılır', async () => {
  const script: Script = async function* () {
    for (let i = 0; i < 250; i++) yield { type: 'tool', name: 'Read', detail: `${i}` };
    yield { type: 'done', text: 'bitti' };
  };
  const { controller } = setup((p) => { p.claude.script = script; });
  controller.submit('x');
  const task = (await settled(controller)).tasks[0]!;
  expect(task.log).toHaveLength(200);
  expect(task.logAt).toHaveLength(200);
  expect(task.log!.at(-1)).toBe('Read 249');
});
