/** Kiplerin ortak çalışma tipleri. */
import type { AppState, ProviderId, ProviderRequest } from '../contracts/index.js';
import type { Outcome } from './call.js';
import type { Command, RunKind } from './commands.js';
import type { SessionKey } from './history.js';

/** model yoksa CLI'ın kendi ayarı. */
export interface Chief { id: ProviderId; model: string | undefined }
/** Çalışmanın ayarları başta sabitlenir; sonradan yapılan seçim sonraki çalışmayı etkiler. */
export interface Run {
  kind: RunKind; signal: AbortSignal; efforts: AppState['efforts']; models: AppState['models']; council: AppState['council']; chief: Chief;
  /** Bu çalışmada kotası biten veya girişi düşenler; yeniden denenmez. */
  spent: Set<ProviderId>;
}
export type RunCommand = Extract<Command, { type: 'run' }>;
/** Ajanın sabit ayarları. */
export type Profile = Pick<ProviderRequest, 'model' | 'effort' | 'system'>;
/** Çağrının bağlanacağı oturum; boşsa yeni oturum. */
export type Link = Pick<ProviderRequest, 'sessionId'>;
export interface Ask { profile: Profile; desk: string; link: Link; prompt: string; /** Yanıt aynı anda özete de yazılır. */ toSummary?: boolean }
export const linkTo = (outcome: Outcome): Link => (outcome.type === 'done' && outcome.sessionId ? { sessionId: outcome.sessionId } : {});
/** Süren bir oturumda tur: kimin oturumu, hangi görev adına, klasörün hangi haliyle. */
export interface Talk { key: SessionKey; provider: ProviderId; taskId: string; model: string | undefined; base: string }
/** Onaya sunulan sonuç ve sahibi: düzeltme istenirse aynı oturum ve masada sürer. */
export interface Result { key: SessionKey; provider: ProviderId; desk: string; profile: Profile; base: string; version: string }
