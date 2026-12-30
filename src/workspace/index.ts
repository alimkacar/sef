import { realpathSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ApplyResult, Workspace } from '../contracts/index.js';
import { createBroker, sha256 } from './broker.js';
import { APPLIED, createDesks, isAbsent, type Entry } from './desks.js';
import { listFiles } from './list.js';
import { normalizePath, parseRef } from './policy.js';
import { holds, writeAll, type FileChange } from './writer.js';

const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const refused = (reason: string): ApplyResult => ({ ok: false, reason, rolledBack: false });

export function createWorkspace(rootDir: string, state?: string, options?: Parameters<typeof createDesks>[2]): Workspace {
  const root = realpathSync(rootDir);
  const broker = createBroker(root);
  const desks = createDesks(root, state, options);
  /** Onaylanacak içerik yalnız buradan yazılır; dışarıdaki Review nesnesine güvenilmez. */
  const records = new Map<string, { entries: Entry[]; base: string; version: string }>();
  let queue: Promise<unknown> = Promise.resolve();

  /** Projedeki hedef; yol üzerindeki sembolik bağ izlenmez. */
  async function target(path: string): Promise<string> {
    const rel = normalizePath(path);
    let abs = root;
    for (const part of rel.split('/')) {
      abs = join(abs, part);
      if ((await lstat(abs).catch(() => null))?.isSymbolicLink()) throw new Error(`Sembolik bağ üzerinden yazılmaz: ${rel}`);
    }
    return abs;
  }

  /** Ya hepsi yazılır ya hiçbiri; projedeki dosyalar entries'in eski halinde değilse hiçbiri. */
  async function write(entries: readonly Entry[], stale: string): Promise<ApplyResult> {
    try {
      const changes = await Promise.all(entries.map(async (e): Promise<FileChange> => ({
        path: e.path, abs: await target(e.path), executable: e.newMode === '100755',
        original: isAbsent(e.oldMode) ? null : await desks.blob(e.oldBlob),
        next: isAbsent(e.newMode) ? null : await desks.blob(e.newBlob),
      })));
      for (const c of changes) if (!(await holds(c.abs, c.original))) return refused(`${stale}: ${c.path}. Hiçbir dosya yazılmadı`);
      const result = await writeAll(changes);
      broker.invalidate(entries.map((e) => e.path));
      return result;
    } catch (e) {
      return refused(reasonOf(e));
    }
  }
  /** Eşzamanlı onay ve geri almalar sıraya girer. */
  function inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  }

  return {
    root,
    listFiles: () => listFiles(root),
    async read(ref) {
      const { path, range } = parseRef(ref);
      const version = await broker.load(path);
      let { text } = version;
      if (range) {
        const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
        const start = Math.max(range[0], 1);
        const end = Math.min(range[1], lines.length);
        if (start > end) throw new Error(`Satır aralığı dosyanın dışında veya ters: ${ref} (dosya ${lines.length} satır)`);
        text = lines.slice(start - 1, end).join('');
      }
      return { ref, path: version.path, text };
    },
    beginRun: () => broker.clear(),
    snapshot: desks.snapshot,
    changed: desks.changed,
    openDesk: desks.open,
    merge: desks.merge,
    unresolved: desks.unresolved,
    save: desks.save,
    async review(base, version) {
      const { entries, diff, files } = await desks.compare(base, version);
      const diffHash = sha256(JSON.stringify(entries));
      records.set(diffHash, { entries, base, version });
      return { diff, diffHash, files, conflicts: [] };
    },
    async apply(review, approvedDiffHash, at = Date.now()) {
      if (review.conflicts.length) return refused('Çakışma içeren inceleme uygulanamaz');
      if (review.diffHash !== approvedDiffHash) return refused('Onay, incelenen diff ile uyuşmuyor');
      return inTurn(async () => {
        const record = records.get(approvedDiffHash);
        if (!record) return refused('Bilinmeyen veya daha önce uygulanmış inceleme');
        const result = await write(record.entries, 'Ajanlar başladıktan sonra değişti');
        if (result.ok) {
          records.delete(approvedDiffHash);
          await desks.remember(at, record.base, record.version).catch(() => {}); // yalnız /geri bundan yararlanır
        }
        return result;
      });
    },
    undo: () => inTurn(async () => {
      const at = (await desks.applied()).at(-1);
      if (at === undefined) return undefined;
      const { entries } = await desks.compare(`${APPLIED}/${at}/sonra`, `${APPLIED}/${at}/once`);
      const result = await write(entries, 'Uygulandıktan sonra değişti');
      if (result.ok) await desks.forget(at);
      return { ...result, at };
    }),
    dispose: desks.dispose,
  };
}
