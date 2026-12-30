import { describe, expect, it } from 'vitest';
import type { ProviderId } from '../contracts/index.js';
import { runDag } from './scheduler.js';

const t = (id: string, dependsOn: string[] = [], provider: ProviderId = 'claude') => ({ id, dependsOn, provider });

describe('runDag', () => {
  it('hazır görevleri paralel, sağlayıcı başına en çok 2 başlatır', async () => {
    const started: string[] = [];
    const release = new Map<string, () => void>();
    const done = runDag([t('a'), t('b'), t('c'), t('d', [], 'codex')], (task) => {
      started.push(task.id);
      return new Promise<boolean>((resolve) => release.set(task.id, () => resolve(true)));
    }, () => {});
    expect(started).toEqual(['a', 'b', 'd']);
    release.get('a')!();
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toEqual(['a', 'b', 'd', 'c']);
    for (const id of ['b', 'c', 'd']) release.get(id)!();
    await done;
  });
  it('başarısızlığı zincirleme skipped yapar', async () => {
    const dropped: string[] = [];
    const ran: string[] = [];
    await runDag([t('c', ['b']), t('a'), t('b', ['a']), t('x')], async (task) => { ran.push(task.id); return task.id !== 'a'; },
      (task, why) => dropped.push(`${task.id}:${why}`));
    expect(ran.sort()).toEqual(['a', 'x']);
    expect(dropped.sort()).toEqual(['b:skipped', 'c:skipped']);
  });
  it('iptalde bekleyenleri cancelled yapar', async () => {
    const abort = new AbortController();
    const dropped: string[] = [];
    await runDag([t('a'), t('b', ['a'])], async () => { abort.abort(); return true; },
      (task, why) => dropped.push(`${task.id}:${why}`), abort.signal);
    expect(dropped).toEqual(['b:cancelled']);
  });
});
