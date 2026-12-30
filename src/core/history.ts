import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { alive } from '../workspace/lock.js';
import type { AppState, Council, Effort, Mode, ModelSlot, ProviderId, Turn } from '../contracts/index.js';

/** Ajanın ana oturumu ve şefin oturumu. İkisi de konuşma boyunca sürer: proje her işte baştan okunmaz. */
export type SessionKey = ProviderId | `sef-${ProviderId}`;
export const chiefKey = (id: ProviderId): SessionKey => `sef-${id}`;
/**
 * seen: oturumun gördüğü tur sayısı; sonrakiler bir dahaki istekte bağlam olarak eklenir. turns[seen-1], katıldığı son turdur.
 * at: son yanıt zamanı; context: son isteğin toplam girdisi; version: masanın gördüğü son hali.
 */
export interface Session { id: string; seen: number; at?: number; context?: number; model?: string | null; version?: string }
export interface Conversation {
  version: 1; id: string; root: string; updatedAt: number; mode: Mode; target: ProviderId;
  efforts?: Partial<Record<ModelSlot, Effort>>;
  models?: Partial<Record<ModelSlot, string>>;
  council?: Council;
  sessions: Partial<Record<SessionKey, Session>>; turns: Turn[];
}

/** Ekrandaki son çalışmayı geçmiş kaydına çevirir. */
export function liveTurn(state: AppState): Turn | undefined {
  if (state.prompt === undefined || state.runStartedAt === undefined) return undefined;
  const ends = state.tasks.flatMap((t) => (t.endedAt === undefined ? [] : [t.endedAt]));
  return {
    at: state.runStartedAt,
    ...(ends.length ? { endedAt: Math.max(...ends) } : {}),
    prompt: state.prompt,
    mode: state.activeMode ?? state.mode,
    summary: state.summary,
    ...(state.synthesized ? { synthesized: true } : {}),
    ...(state.decision ? { decision: state.decision } : {}),
    ...(state.plan ? { plan: state.plan.text } : {}),
    tasks: state.tasks.map((t) => ({
      provider: t.provider, title: t.title, status: t.status, text: t.text,
      ...(t.error !== undefined ? { error: t.error } : {}),
      ...(t.log?.length ? { tools: t.log.length } : {}),
      ...(t.model ? { model: t.model } : {}),
      ...(t.usage ? { usage: t.usage } : {}),
    })),
  };
}

/** Oturumun görmediği turlar; katıldığı son turdan yalnız diğer ajanların yanıtları ve önerinin sonucu alınır. */
export function unseen(turns: readonly Turn[], session: Session | undefined, key: SessionKey): Turn[] {
  if (!session) return [...turns];
  const rest = turns.slice(session.seen);
  const last = turns[session.seen - 1];
  if (!last) return rest;
  const { at, mode, decision } = last;
  // Şef planı ve özeti kendisi yazdı; yalnız kullanıcının kararını bilmez.
  if (key.startsWith('sef-')) return decision ? [{ at, mode, decision, prompt: '', summary: '', tasks: [] }, ...rest] : rest;
  // Kendi görevini plandan almıştı: planın tamamı yeniden gönderilmez, birleşik sonuç gönderilir.
  const { plan: _, ...seen } = last;
  const others = last.tasks.filter((t) => t.provider !== key);
  return others.length || decision ? [{ ...seen, prompt: '', tasks: others }, ...rest] : rest;
}

/** Klasör başına konuşma dosyaları. dir yoksa hiçbir şey saklanmaz. */
export function createHistory(dir: string | undefined, root: string) {
  const folder = dir && join(dir, createHash('sha256').update(root).digest('hex').slice(0, 16));
  const owner = `${process.pid} ${randomUUID()}`;
  let held: string | undefined;

  const load = (file: string): Conversation | undefined => {
    try {
      const value = JSON.parse(readFileSync(join(folder!, file), 'utf8')) as Conversation;
      return value.version === 1 && value.root === root && Array.isArray(value.turns) ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const lockPath = (id: string): string => join(folder!, `${id}.lock`);
  const holder = (id: string): string | undefined => {
    try {
      return readFileSync(lockPath(id), 'utf8');
    } catch {
      return undefined;
    }
  };

  const release = (): void => {
    if (held !== undefined && holder(held) === owner) rmSync(lockPath(held), { force: true });
    held = undefined;
  };
  /**
   * Konuşmayı bu pencereye ayırır; başka pencerede açıksa false. İki pencere aynı CLI oturumuna
   * ve aynı dosyaya yazmasın diye oturum sürdürülmeden önce alınır.
   */
  const claim = (id: string): boolean => {
    if (!folder || held === id) return true;
    release();
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(lockPath(id), owner, { mode: 0o600, flag: 'wx' });
        held = id;
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const current = holder(id);
        if (current !== undefined && alive(Number.parseInt(current, 10))) return false;
        rmSync(lockPath(id), { force: true }); // sahibi çökmüş
      }
    }
    return false;
  };

  return {
    newId: (): string => randomUUID(),
    claim,
    release,
    /** En yeniden eskiye. */
    list(): Conversation[] {
      if (!folder) return [];
      let files: string[] = [];
      try {
        files = readdirSync(folder).filter((f) => f.endsWith('.json'));
      } catch {
        // henüz kayıt yok
      }
      return files.flatMap((f) => load(f) ?? []).sort((a, b) => b.updatedAt - a.updatedAt);
    },
    /** Kullanılan kimliği döndürür: konuşma başka penceredeyse kopyası kaydedilir. */
    save(conversation: Omit<Conversation, 'version' | 'root' | 'updatedAt'>): string {
      if (!folder) return conversation.id;
      let { id } = conversation;
      if (!claim(id)) claim((id = randomUUID()));
      const path = join(folder, `${id}.json`);
      const value: Conversation = { ...conversation, version: 1, id, root, updatedAt: Date.now() };
      writeFileSync(`${path}.tmp`, JSON.stringify(value), { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
      return id;
    },
  };
}
