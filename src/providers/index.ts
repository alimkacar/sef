import type { Provider } from '../contracts/index.js';
import { AgyProvider } from './agy.js';
import { ClaudeProvider } from './claude.js';
import { CodexProvider } from './codex.js';
import type { Access } from './shared/access.js';

export function createProviders(access: Access): Provider[] {
  return [new ClaudeProvider({ access }), new CodexProvider({ access }), new AgyProvider({ access })];
}
