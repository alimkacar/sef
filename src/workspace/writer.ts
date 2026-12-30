import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ApplyResult } from '../contracts/index.js';

/** original null: dosya yeni; next null: dosya silinecek. */
export interface FileChange { path: string; abs: string; original: Buffer | null; next: Buffer | null; executable: boolean }

/** Hedefle aynı dizinde geçici dosya: rename atomik olsun. */
async function stage(abs: string, data: Buffer, mode: number): Promise<string> {
  const temp = join(dirname(abs), `.sef-${randomBytes(8).toString('hex')}.tmp`);
  const file = await open(temp, 'wx', 0o600);
  try {
    await file.writeFile(data);
    await file.sync();
    await file.close();
    await chmod(temp, mode);
    return temp;
  } catch (e) {
    await file.close().catch(() => {});
    await unlink(temp).catch(() => {});
    throw e;
  }
}

/** Dosya beklenen halde mi? null: yok olmalı. */
export async function holds(abs: string, data: Buffer | null): Promise<boolean> {
  const info = await lstat(abs).catch(() => null);
  if (!info || data === null) return !info && data === null;
  return info.isFile() && data.equals(await readFile(abs));
}

/** Ya hepsi yazılır ya hiçbiri; dışarıdan değiştirilen dosya geri alınırken de ezilmez. */
export async function writeAll(changes: readonly FileChange[], move: typeof rename = rename): Promise<ApplyResult> {
  const temps: string[] = [];
  const written: { change: FileChange; mode: number }[] = [];
  try {
    const staged: { change: FileChange; mode: number; temp: string | undefined }[] = [];
    for (const change of changes) {
      const { abs, original, next, executable } = change;
      const old = original ? (await stat(abs)).mode & 0o7777 : 0o644;
      const mode = executable ? old | 0o111 : old & ~0o111;
      if (!next) staged.push({ change, mode: old, temp: undefined });
      else {
        await mkdir(dirname(abs), { recursive: true });
        const temp = await stage(abs, next, mode);
        temps.push(temp);
        staged.push({ change, mode: original ? old : mode, temp });
      }
    }
    for (const { change, mode, temp } of staged) {
      if (!(await holds(change.abs, change.original))) throw new Error(`Dosya yazım sırasında dışarıdan değişti: ${change.path}`);
      if (temp) await move(temp, change.abs);
      else await unlink(change.abs);
      written.push({ change, mode });
    }
    return { ok: true, files: changes.map((c) => c.path) };
  } catch (e) {
    const stuck: string[] = [];
    for (const { change, mode } of written.reverse()) {
      try {
        if (!(await holds(change.abs, change.next))) throw new Error('değişmiş');
        if (!change.original) await unlink(change.abs);
        else await rename(await stage(change.abs, change.original, mode), change.abs);
      } catch {
        stuck.push(change.path);
      }
    }
    return {
      ok: false,
      reason: `Yazma başarısız: ${e instanceof Error ? e.message : String(e)}${stuck.length ? `. Geri alınamayan dosyalar: ${stuck.join(', ')}` : ''}`,
      rolledBack: written.length > 0 && !stuck.length,
    };
  } finally {
    // Taşınmış olanlar artık yoktur; hata yok sayılır.
    await Promise.all(temps.map((t) => unlink(t).catch(() => {})));
  }
}
