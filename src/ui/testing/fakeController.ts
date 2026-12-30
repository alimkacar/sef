import type { AppState, Controller, TaskView } from '../../contracts/index.js';

export function initialState(patch: Partial<AppState> = {}): AppState {
  return {
    root: '/kok', history: [], skills: [], files: [],
    mode: 'direct', chief: 'haiku', target: 'claude', efforts: {}, models: {}, council: {}, catalog: {}, phase: 'idle',
    sentRefs: [], tasks: [], summary: '', quotas: {}, health: {}, ...patch,
  };
}

export function task(patch: Partial<TaskView> = {}): TaskView {
  return { id: 't1', provider: 'claude', title: 'Görev', status: 'running', text: '', ...patch };
}

export class FakeController implements Controller {
  state: AppState;
  submitted: string[] = [];
  planAnswers: string[] = [];
  approved: string[] = [];
  rejected = 0;
  cancelled = 0;
  private listeners = new Set<() => void>();

  constructor(patch: Partial<AppState> = {}) {
    this.state = initialState(patch);
  }
  set(patch: Partial<AppState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }
  getSnapshot = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
  submit(input: string) { this.submitted.push(input); }
  cancel() { this.cancelled++; }
  answerPlan(note: string) { this.planAnswers.push(note); }
  approve(diffHash: string) { this.approved.push(diffHash); }
  reject() { this.rejected++; }
  revisions: string[] = [];
  revise(note: string) { this.revisions.push(note); }
  async dispose() {}
}
