import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { normalizePath, resolvePath } from './policy.js';

export const MAX_BYTES = 1024 * 1024;

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

export interface FileVersion {
  path: string;
  hash: string;
  bytes: Buffer;
  /** BOM'suz metin. */
  text: string;
  bom: string;
}

export async function readBytes(abs: string, rel: string): Promise<Buffer> {
  // O_NOFOLLOW: denetimden sonra araya giren symlink; O_NONBLOCK: FIFO'da takılmamak için.
  const file = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((e: NodeJS.ErrnoException) => {
    throw new Error(`Dosya açılamadı (${e.code}): ${rel}`);
  });
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error(`Normal bir dosya değil: ${rel}`);
    if (info.size > MAX_BYTES) throw new Error(`Dosya 1 MB sınırını aşıyor: ${rel}`);
    return await file.readFile();
  } finally {
    await file.close();
  }
}

function decode(path: string, bytes: Buffer): FileVersion {
  if (bytes.includes(0)) throw new Error(`İkili dosya okunamaz: ${path}`);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`Dosya geçerli UTF-8 değil: ${path}`);
  }
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  return { path, hash: sha256(bytes), bytes, text: text.slice(bom.length), bom };
}

/** Çalışma başına tek okuma: eşzamanlı istekler aynı promise'i paylaşır. */
export function createBroker(root: string) {
  let requested = new Map<string, Promise<FileVersion>>();
  let actual = new Map<string, Promise<FileVersion>>();

  function cached(map: Map<string, Promise<FileVersion>>, key: string, make: () => Promise<FileVersion>): Promise<FileVersion> {
    let hit = map.get(key);
    if (!hit) {
      hit = make();
      map.set(key, hit);
      hit.catch(() => map.delete(key));
    }
    return hit;
  }

  return {
    clear(): void {
      requested = new Map();
      actual = new Map();
    },
    /** Yazımdan sonra yalnız bu dosyalar yeniden okunur; takma adlar yeniden çözülür. */
    invalidate(paths: string[]): void {
      requested = new Map();
      for (const path of paths) actual.delete(path);
    },
    async load(path: string): Promise<FileVersion> {
      const key = normalizePath(path);
      const byPath = actual;
      return cached(requested, key, async () => {
        const { abs, rel } = await resolvePath(root, key);
        return cached(byPath, rel, async () => decode(rel, await readBytes(abs, rel)));
      });
    },
  };
}
