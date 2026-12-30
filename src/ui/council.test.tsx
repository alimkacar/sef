/** Konsey: gerçek denetleyici + sahte sağlayıcılar + gerçek ekran. */
import { afterEach, expect, it, vi } from 'vitest';
import { reply, setup, structured, writes } from '../core/testing/fakes.js';
import { KEY, mount, wait } from './testing/terminal.js';

let close: (() => void)[] = [];
afterEach(() => {
  for (const fn of close) fn();
  close = [];
});

const task = (id: string, worker: string) => ({ id, title: `iş ${id}`, worker, instruction: 'yap', acceptance: ['ölçüt'], files: [`${id}.ts`], dependsOn: [], effort: 'high' });
const plan = (goal: string) => ({ goal, findings: ['a.ts:1'], decisions: [{ topic: 'önbellek', decision: 'sınır koy', reason: 'a.ts:1' }], questions: [], tasks: [task('a', 'A'), task('b', 'B')], risk: 'veri kaybı' });

it('öneri, düzeltme notu, onay, denetim ve inceleme tek ekranda yürür', async () => {
  const kit = setup(undefined, { random: () => 0 });
  for (const provider of Object.values(kit.providers)) {
    provider.script = (req, signal) => {
      const id = req.taskId;
      const session = `${provider.id}-${id}`;
      return (id === 'chief' ? structured(plan(req.sessionId ? 'ikinci hedef' : 'ilk hedef'), session)
        : id === 'review' ? structured({ issues: [{ path: 'a.ts', problem: 'sınır eksik', fix: 'ekle' }] }, session)
          : id === 'a' || id === 'b' ? writes({ [`${id}.ts`]: `${id}\n` }, 'yazdım', session)
            : reply(`${id} metni`, session))(req, signal);
    };
  }
  const app = await mount(kit.controller, { columns: 100, rows: 30, reviewArmMs: 0 });
  close.push(() => app.unmount());
  const shows = (text: string) => vi.waitFor(() => expect(app.frame()).toContain(text), { timeout: 8000, interval: 20 });

  await app.press('/konsey işi yap', KEY.enter);
  await shows('ilk hedef');
  await shows('Enter onayla');
  await app.press('daha dar tut', KEY.enter);
  await shows('ikinci hedef');
  await wait(50);
  expect(kit.providers.claude.calls.some((c) => c.taskId === 'a')).toBe(false);
  await app.press(KEY.enter);
  await shows('y uygula');
  expect(app.frame()).toContain('Bağımsız denetimin bulguları:');
  expect(app.frame()).toContain('sınır eksik');
  await wait(50);
  await app.press('n');
  await shows('Değişiklik reddedildi');
  await app.press(KEY.tab);
  expect(app.frame()).toContain('ajan daha'); // son işler görünür, eski öneriler "+N" altında
  expect(kit.file('a.ts')).toBe('const a = 1;\n');
}, 15_000);
