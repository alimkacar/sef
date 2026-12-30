import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStore } from './store.js';

const make = () => createStore({
  root: '/', history: [], skills: [], files: [], mode: 'direct', chief: 'c', target: 'claude', efforts: {}, models: {}, council: {}, catalog: {}, phase: 'idle', sentRefs: [], tasks: [], summary: '', quotas: {}, health: {},
});

afterEach(() => { vi.useRealTimers(); });

describe('store', () => {
  it('delta bildirimlerini 66 ms içinde birleştirir', () => {
    vi.useFakeTimers();
    const store = make();
    store.set({ tasks: [{ id: 't', provider: 'claude', title: 't', status: 'running', text: '' }] }, true);
    let count = 0;
    store.subscribe(() => count++);
    const before = store.get();
    for (let i = 0; i < 100; i++) { store.append('t', 'x'); store.append(null, 'y'); }
    expect(count).toBe(0);
    expect(store.get()).toBe(before);
    vi.advanceTimersByTime(66);
    expect(count).toBe(1);
    expect(store.get().tasks[0]!.text).toHaveLength(100);
    expect(store.get().summary).toHaveLength(100);
    expect(before.tasks[0]!.text).toBe('');
  });
  it('terminal durumu hemen bildirir ve snapshot değişmez', () => {
    const store = make();
    store.set({ tasks: [{ id: 't', provider: 'claude', title: 't', status: 'running', text: '' }] }, true);
    const before = store.get();
    let count = 0;
    store.subscribe(() => count++);
    store.append('t', 'son');
    store.task('t', { status: 'done' }, true);
    expect(count).toBe(1);
    expect(store.get().tasks[0]).toMatchObject({ status: 'done', text: 'son' });
    expect(before.tasks[0]!.status).toBe('running');
    expect(Object.isFrozen(store.get())).toBe(true);
    expect(Object.isFrozen(store.get().tasks)).toBe(true);
    expect(Object.isFrozen(store.get().tasks[0])).toBe(true);
  });
});
