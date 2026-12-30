import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Plan, ProviderRequest, Task } from '../contracts/index.js';
import { fileSystemOf } from '../workspace/data.js';
import { validatePlan } from './plan.js';
import { isTight, loadQuotas } from './quota.js';
import { fail, gate, reply, settled, setup, structured, tempDir, writes, type Script } from './testing/fakes.js';

const task = (id: string, worker: string, extra: Partial<Task> = {}): Task =>
  ({ id, title: `iş ${id}`, worker, instruction: `${id} yap`, acceptance: [], files: [`${id}.ts`], dependsOn: [], effort: 'high', ...extra });
const plan = (tasks: Task[], extra: Partial<Plan> = {}): Plan => ({ goal: 'hedef', findings: ['a.ts:1 var'], decisions: [], questions: [], tasks, risk: '', ...extra });

/** Görev kimliğine göre davranan ajanlar; verilmeyen her şey kısa yanıt. */
function team(scripts: Record<string, Script>, options: Parameters<typeof setup>[1] = {}, desks?: Parameters<typeof setup>[2]) {
  const kit = setup(undefined, { random: () => 0, ...options }, desks);
  const calls: (ProviderRequest & { by: string })[] = [];
  for (const provider of Object.values(kit.providers)) {
    provider.script = (req, signal) => {
      calls.push({ ...req, by: provider.id });
      return (scripts[req.taskId] ?? reply(`${req.taskId} metni`, `${provider.id}-${req.taskId}`))(req, signal);
    };
  }
  const ids = () => calls.map((c) => c.taskId);
  return { ...kit, calls, ids };
}
const approval = (kit: ReturnType<typeof team>) => vi.waitFor(() => expect(kit.controller.getSnapshot().phase).toBe('approval'), { timeout: 4000 });

it('/orch: görevler ayrı masalarda paralel yapılır, şef birleştirir, tek diff çıkar', async () => {
  const both = [gate(), gate()];
  const wait = (i: number, script: Script): Script => async function* (req, signal) {
    for await (const _ of both[i]!.script(req, signal));
    yield* script(req, signal);
  };
  const kit = team({
    chief: structured(plan([task('g1', 'claude'), task('g2', 'codex')]), 'sef'),
    g1: wait(0, writes({ 'g1.ts': '1\n' })), g2: wait(1, writes({ 'g2.ts': '2\n' })),
    final: async function* (req) {
      expect(readFileSync(join(req.desk, 'g1.ts'), 'utf8') + readFileSync(join(req.desk, 'g2.ts'), 'utf8')).toBe('1\n2\n');
      yield { type: 'done', text: 'birleşti', sessionId: 'sef' };
    },
  });
  kit.controller.submit('/orch iş');
  await vi.waitFor(() => expect(kit.ids()).toEqual(expect.arrayContaining(['g1', 'g2'])));
  both.forEach((g) => g.open());
  const state = await settled(kit.controller);
  expect(kit.ids().sort()).toEqual(['chief', 'final', 'g1', 'g2']);
  // Şef kendi parçasını planladığı oturumda ve masada yapar; öteki ajan kendi masasındadır.
  expect(new Set(kit.calls.map((c) => c.desk)).size).toBe(2);
  expect(kit.calls.find((c) => c.taskId === 'g1')!.sessionId).toBe('sef');
  expect(kit.calls.find((c) => c.taskId === 'final')!.sessionId).toBe('sef');
  expect(state).toMatchObject({ summary: 'birleşti', phase: 'review' });
  expect(state.review!.files.map((f) => f.path)).toEqual(['g1.ts', 'g2.ts']);
});

it('tek görevde birleştirme çağrısı yapılmaz; soruda şef doğrudan yanıtlar', async () => {
  const kit = team({ chief: structured(plan([task('g1', 'agy')])), g1: writes({ 'g1.ts': '1' }, 'yaptım') });
  kit.controller.submit('/orch iş');
  const state = await settled(kit.controller);
  expect(kit.calls.map((c) => [c.taskId, c.by])).toEqual([['chief', 'claude'], ['g1', 'agy']]);
  expect(kit.calls[0]!.prompt).toContain('Tek görevse worker "claude" olsun');
  expect(state).toMatchObject({ summary: 'yaptım', phase: 'review' });

  const question = team({ chief: structured(plan([])), final: reply('yanıt') });
  question.controller.submit('/orch soru');
  expect(await settled(question.controller)).toMatchObject({ summary: 'yanıt', phase: 'idle' });
});

it('bağımlı görev öncekinin dosyalarını görür; aynı ajanın sıradaki işi aynı oturumda sürer', async () => {
  const kit = team({
    chief: structured(plan([task('g1', 'claude'), task('g2', 'codex', { dependsOn: ['g1'] }), task('g3', 'claude', { dependsOn: ['g2'] })])),
    g1: writes({ 'g1.ts': '1\n' }, 'g1 raporu', 'c1'),
    g2: async function* (req, signal) { yield* writes({ 'g2.ts': readFileSync(join(req.desk, 'g1.ts'), 'utf8') })(req, signal); },
    g3: async function* (req, signal) { yield* writes({ 'g3.ts': readFileSync(join(req.desk, 'g2.ts'), 'utf8') })(req, signal); },
  });
  kit.controller.submit('/orch iş');
  const state = await settled(kit.controller);
  expect(state.review!.files.map((f) => f.path)).toEqual(['g1.ts', 'g2.ts', 'g3.ts']);
  const [, g1, g2, g3] = kit.calls;
  expect(g2!.prompt).toContain('g1 raporu');
  expect(g3).toMatchObject({ sessionId: 'c1', desk: g1!.desk, prompt: expect.stringMatching(/klasörde değişen dosyalar.*: g2\.ts/) });
});

it('çakışan değişiklikleri şef çözer; işaret kalırsa uygulanamaz', async () => {
  const conflicting = (final: Script) => team({
    chief: structured(plan([task('g1', 'claude'), task('g2', 'codex')])),
    g1: writes({ 'a.ts': 'bir\n' }), g2: writes({ 'a.ts': 'iki\n' }), final,
  });
  const solved = conflicting(writes({ 'a.ts': 'bir ve iki\n' }));
  solved.controller.submit('/orch iş');
  const state = await settled(solved.controller);
  expect(solved.calls.at(-1)!.prompt).toContain('çakışma işareti var, iki tarafın amacını koruyarak çöz: a.ts');
  expect(state.review).toMatchObject({ conflicts: [], files: [{ path: 'a.ts' }] });
  expect(state.review!.diff).toContain('+bir ve iki');

  const left = conflicting(reply('çözemedim'));
  left.controller.submit('/orch iş');
  expect((await settled(left.controller)).review!.conflicts).toEqual([{ path: 'a.ts', reason: expect.any(String) }]);
});

it('görev düşünce bağımlısı atlanır, diğerlerinin işi kaybolmaz', async () => {
  const kit = team({
    chief: structured(plan([task('g1', 'claude'), task('g2', 'codex'), task('g3', 'codex', { dependsOn: ['g2'] })])),
    g1: writes({ 'g1.ts': '1' }), g2: fail('çöktü'), final: reply('kalan'),
  });
  kit.controller.submit('/orch iş');
  const state = await settled(kit.controller);
  expect(state.tasks.filter((t) => /^g/.test(t.id)).map((t) => t.status)).toEqual(['done', 'error', 'skipped']);
  expect(state.summary).toMatch(/^Tamamlanamayan görevler:\n- iş g2 \(codex\): crash: çöktü\n- iş g3 \(codex\): atlandı\n\nkalan$/);
  expect(state.review!.files.map((f) => f.path)).toEqual(['g1.ts']);
});

it('/konsey: öneriler kimliksiz, plan onayla başlar; öneri sahibi kendi oturumunda sürer; denetim eklenmez', async () => {
  const kit = team({ chief: structured(plan([task('g1', 'A'), task('g2', 'B')]), 'sef'), g1: writes({ 'g1.ts': '1' }), g2: writes({ 'g2.ts': '2' }) });
  kit.controller.submit('/konsey iş');
  await approval(kit);
  const planning = kit.calls.find((c) => c.taskId === 'chief')!;
  expect(planning.prompt).toContain('Öneri A');
  expect(planning.prompt).not.toMatch(/Öneri (claude|codex|agy)/);
  expect(kit.controller.getSnapshot().plan!.text).toContain('**iş g1**: claude');
  kit.controller.answerPlan('daha küçük olsun');
  await vi.waitFor(() => expect(kit.calls.filter((c) => c.taskId === 'chief')).toHaveLength(2));
  expect(kit.calls.at(-1)).toMatchObject({ sessionId: 'sef', prompt: expect.stringContaining('daha küçük olsun') });
  await approval(kit);
  expect(kit.ids()).not.toContain('g1');
  kit.controller.answerPlan('');
  const state = await settled(kit.controller);
  expect(kit.calls.find((c) => c.taskId === 'g1')!.sessionId).toBe('claude-A');
  expect(kit.ids().sort()).toEqual(['A', 'B', 'chief', 'chief', 'final', 'g1', 'g2']); // agy yedektir
  expect(state.phase).toBe('review');
});

it('yalnız riskli planda, işi yapmamış bir model bir kez denetler; bulguyu şef bir kez düzeltir', async () => {
  const kit = team({
    chief: structured(plan([task('g1', 'codex')], { risk: 'veri kaybı' })),
    g1: writes({ 'g1.ts': '1\n' }, 'yaptım'),
    review: structured({ issues: [{ path: 'g1.ts', problem: 'yedek yok', fix: 'ekle' }] }),
    final: writes({ 'g1.ts': '2\n' }, 'düzelttim'),
  });
  kit.controller.submit('/orch iş');
  const state = await settled(kit.controller);
  expect(kit.calls.map((c) => [c.taskId, c.by])).toEqual([['chief', 'claude'], ['g1', 'codex'], ['review', 'agy'], ['final', 'claude']]);
  expect(state.summary).toBe('Bağımsız denetimin bulguları:\n- g1.ts: yedek yok\n\nyaptım\n\ndüzelttim');
  expect(state.review!.diff).toContain('+2');
});

it('iki öneri hazırken çok geciken üye beklenmez; ajanın kendi kopyasına verdiği yollar göreli yazılır', async () => {
  const kit = team({
    A: gate().script, chief: structured(plan([task('g1', 'B')])),
    g1: async function* (req, signal) { yield* writes({ 'g1.ts': '1' }, `[g1.ts](file://${req.desk}/g1.ts#L1) ve ${req.desk}/a.ts`)(req, signal); },
  }, { graceMs: 1 });
  kit.controller.submit('/konsey agy açık');
  kit.controller.submit('/konsey iş');
  await approval(kit);
  expect(kit.controller.getSnapshot().tasks[0]!.status).toBe('cancelled');
  expect(kit.controller.getSnapshot().message?.text).toContain('önerisi olmadan');
  expect(kit.calls.find((c) => c.taskId === 'chief')!.prompt).toContain('Uygulayıcılar: A, B, C'); // geç kalan yine iş yapabilir
  kit.controller.answerPlan('');
  expect((await settled(kit.controller)).summary).toBe('[g1.ts](g1.ts#L1) ve a.ts');
});

it('/devam geç kalan üyeyi bırakır; soru varken boş onay geçmez; geçersiz plan aynı oturumda onarılır', async () => {
  let tries = 0;
  const kit = team({
    A: gate().script,
    chief: (req, signal) => structured(tries++ ? plan([task('g1', 'B')], { questions: ['hangisi?'] }) : plan([task('g1', 'Z')]), 'sef')(req, signal),
    g1: writes({ 'g1.ts': '1' }),
  });
  kit.controller.submit('/konsey agy açık');
  kit.controller.submit('/konsey iş');
  await vi.waitFor(() => expect(kit.controller.getSnapshot().tasks.filter((t) => t.status === 'done')).toHaveLength(2), { timeout: 4000 });
  kit.controller.submit('/devam');
  await approval(kit);
  expect(kit.calls.filter((c) => c.taskId === 'chief')[1]).toMatchObject({ sessionId: 'sef', prompt: expect.stringContaining('olmayan uygulayıcı Z') });
  kit.controller.answerPlan('');
  expect(kit.controller.getSnapshot()).toMatchObject({ phase: 'approval', message: { level: 'error' } });
  kit.controller.submit('/onay');
  expect((await settled(kit.controller)).phase).toBe('review');
});

it('kotası biten ajanın işi yarım diffiyle başkasına, şefliği ötekine geçer', async () => {
  const half: Script = async function* (req, signal) {
    writeFileSync(join(req.desk, 'g1.ts'), 'yarım kod\n');
    yield* fail('limit', 'quota')(req, signal);
  };
  const byClaude = (bad: Script, good: Script): Script => (req, signal) => (kit.calls.at(-1)!.by === 'claude' ? bad : good)(req, signal);
  const planned = structured(plan([task('g1', 'claude'), task('g2', 'agy')]));
  const scripts = { chief: planned, g1: byClaude(half, writes({ 'g1.ts': 'tam\n' }, 'g1 bitti')), g2: writes({ 'g2.ts': '2\n' }), final: reply('birleşti') };
  let kit = team(scripts);
  const by = (id: string) => kit.calls.filter((c) => c.taskId === id).map((c) => c.by);
  kit.controller.submit('/orch iş');
  const state = await settled(kit.controller);
  expect([by('g1'), by('final')]).toEqual([['claude', 'codex'], ['codex']]); // biten ajan aynı çalışmada yeniden denenmez
  expect(kit.calls.filter((c) => c.taskId === 'g1')[1]!.prompt).toContain('+yarım kod');
  expect(kit.calls.find((c) => c.taskId === 'final')!.prompt).toContain('Kullanıcının isteği:\niş'); // planı yapmayan şef isteği de görür
  expect(state.review!.files.map((f) => f.path)).toEqual(['g1.ts', 'g2.ts']);
  expect(state.review!.diff).not.toContain('yarım kod');
  expect(state.tasks.find((x) => x.id === 'g1')).toMatchObject({ status: 'done', provider: 'codex', notice: expect.stringContaining('claude sürdüremedi') });

  kit = team({ ...scripts, chief: byClaude(fail('limit', 'quota'), planned) });
  kit.controller.submit('/orch iş');
  await settled(kit.controller);
  expect([by('chief'), by('g1'), by('final')]).toEqual([['claude', 'codex'], ['codex'], ['codex']]);
});

it('kota: dar olan şefe söylenir, dolu üyenin yerine yedek girer, son bilinen kota sonraki açılışa kalır', async () => {
  const soon = Date.now() + 20 * 60_000;
  const later = Date.now() + 5 * 86_400_000;
  expect([
    isTight({ windows: [{ label: '5s', usedPercent: 85, resetsAt: soon }] }), // birazdan sıfırlanır: harcanabilir
    isTight({ windows: [{ label: '7g', usedPercent: 75, resetsAt: later }] }),
    isTight({ windows: [{ label: '7g', usedPercent: 50, resetsAt: later }] }),
  ]).toEqual([false, true, false]);

  const quotaPath = join(tempDir(), 'quotas.json');
  const kit = team({ chief: structured(plan([task('g1', 'A')])) }, { quotaPath });
  kit.providers.claude.limit = { windows: [{ label: '7g', usedPercent: 75, resetsAt: later }] };
  kit.providers.codex.limit = { windows: [{ label: '5s', usedPercent: 95, resetsAt: later }] };
  kit.controller.submit('ısın'); // kotalar ilk işten sonra da okunur
  await settled(kit.controller);
  await vi.waitFor(() => expect(existsSync(quotaPath)).toBe(true));
  await vi.waitFor(() => expect(kit.controller.getSnapshot().quotas.codex).toBeDefined());
  kit.controller.submit('/konsey iş');
  await approval(kit);
  expect(kit.calls.filter((c) => /^[AB]$/.test(c.taskId)).map((c) => c.by).sort()).toEqual(['agy', 'claude']);
  expect(kit.calls.find((c) => c.taskId === 'chief')!.prompt).toMatch(/Uygulayıcılar: \w \(kotası dar\), \w\. Kotası dar olana yalnız küçük iş ver/);
  kit.controller.cancel();
  expect(loadQuotas(quotaPath).claude!.windows[0]!.usedPercent).toBe(75);
});

it('görevin dosyaları hazır gelir: yeni oturumda hepsi, sürende yalnız değişenler; Claude kendisi okur', async () => {
  const files = { files: ['a.ts', 'b.ts', 'yeni.ts'] };
  const kit = team({ chief: structured(plan([task('g1', 'codex', files)]), 'sef'), g1: reply('baktım', 'c1') });
  const work = async () => {
    kit.controller.submit('/orch iş');
    await settled(kit.controller);
    return kit.calls.findLast((c) => c.taskId === 'g1')!.prompt;
  };
  const shown = (prompt: string) => ['const a = 1', 'const b = 2'].map((text) => prompt.includes(text));
  expect(shown(await work())).toEqual([true, true]);
  writeFileSync(join(kit.root, 'b.ts'), 'const b = 2; // elle\n');
  expect(shown(await work())).toEqual([false, true]);

  const claude = team({ chief: structured(plan([task('g1', 'claude', files), task('g2', 'codex')])) });
  claude.controller.submit('/orch iş');
  await settled(claude.controller);
  expect(shown(claude.calls.find((c) => c.taskId === 'g1')!.prompt)).toEqual([false, false]);
});

it('klon kararı yolun gerçek diskine göre verilir', () => {
  const mounts = '/dev/disk3s1s1 on / (apfs, sealed, local, read-only)\n/dev/disk3s5 on /System/Volumes/Data (apfs, local)\n/dev/disk5s1 on /Volumes/USB Disk (exfat, local, noowners)\n';
  expect(['/Users/a/p', '/Volumes/USB Disk/p', '/Volumes/USB Diskim'].map((p) => fileSystemOf(p, mounts))).toEqual(['apfs', 'exfat', 'apfs']);
});

it('plan: aynı anda çalışan görevler aynı dosyayı alamaz, bağlıysa alabilir', () => {
  const workers = [{ label: 'claude' }];
  const shared = { files: ['x.ts'] };
  expect(validatePlan(plan([task('a', 'claude', shared), task('b', 'claude', shared)]), workers)).toEqual([expect.stringContaining('x.ts hem a hem b')]);
  expect(validatePlan(plan([task('a', 'claude', shared), task('b', 'claude', { ...shared, dependsOn: ['a'] })]), workers)).toEqual([]);
  expect(validatePlan(plan([task('a', 'claude', { dependsOn: ['b'] }), task('b', 'claude', { dependsOn: ['a'] })]), workers)).toEqual(['Görev bağımlılıklarında döngü var']);
});

it('şef ve ajanlar sonraki işte aynı oturumda sürer, yalnız değişeni öğrenir; tek işi şef kendi oturumunda yapar', async () => {
  let plans = 0;
  const kit = team({
    chief: (req, signal) => structured(plans++ ? plan([task('g3', 'claude')]) : plan([task('g1', 'claude'), task('g2', 'codex')]), 'sef')(req, signal),
    g1: writes({ 'g1.ts': '1\n' }, 'bir', 'c1'), g2: writes({ 'g2.ts': '2\n' }, 'iki', 'x1'), g3: writes({ 'g3.ts': '3\n' }, 'üç', 'sef'),
    final: reply('birleşti', 'sef'), codex: reply('yanıt', 'x1'),
  });
  kit.controller.submit('/orch iş');
  const first = await settled(kit.controller);
  kit.controller.approve(first.review!.diffHash);
  await vi.waitFor(() => expect(kit.controller.getSnapshot().phase).toBe('idle'));
  writeFileSync(join(kit.root, 'a.ts'), 'ben değiştirdim\n');
  kit.controller.submit('/orch devam');
  await settled(kit.controller);
  const [again, work] = kit.calls.slice(-2);
  expect([again!.taskId, again!.sessionId, work!.taskId, work!.sessionId]).toEqual(['chief', 'sef', 'g3', 'sef']);
  expect(again!.prompt).toContain('hatırladığın halleri geçersiz): a.ts\n');
  expect(again!.prompt).toContain('kullanıcı onayladı');
  expect(work!.desk).toBe(again!.desk);
  kit.controller.reject();
  kit.controller.submit('/codex ne yaptın');
  await settled(kit.controller);
  expect(kit.calls.at(-1)).toMatchObject({ taskId: 'codex', sessionId: 'x1', prompt: expect.stringContaining('g1.ts') });
});

it('veri ve yok sayılan klasör masaya kopya gider, sürüme girmez; gizli dosya hiçbir yoldan girmez ve çıkmaz', async () => {
  const kit = team({
    claude: async function* (req, signal) {
      const seen = ['data/k/1.bin', 'models/m.pt', 'models/.env', '.env', 'ayar.json', 'src/k.py', 'model.bin'].filter((p) => existsSync(join(req.desk, p)));
      yield* writes({ '.env': 'SIZDI', '.env.example': 'A=', 'data/k/2.bin': 'x', 'c.ts': 'c' }, seen.join(' '))(req, signal);
    },
  }, {}, { copy: ['cp', '-R'], limit: 50_000 });
  const put = (path: string, content: string | Buffer) => { mkdirSync(dirname(join(kit.root, path)), { recursive: true }); writeFileSync(join(kit.root, path), content); };
  put('data/k/1.bin', Buffer.alloc(60_000));
  put('src/k.py', 'k');
  put('models/m.pt', 'm');
  put('models/.env', 'GIZLI');
  put('.env', 'GIZLI');
  put('ayar.json', 'GIZLI');
  put('model.bin', Buffer.alloc(11 * 1024 * 1024));
  put('.gitignore', 'models\nayar.json\n');
  kit.controller.submit('yaz');
  const state = await settled(kit.controller);
  expect(state.summary).toBe('data/k/1.bin models/m.pt src/k.py model.bin');
  expect(state.message?.text).toContain('data/, model.bin');
  expect(state.tasks[0]!.notice).toContain('.env');
  expect(state.review!.files.map((f) => f.path)).toEqual(['.env.example', 'c.ts']);
});
