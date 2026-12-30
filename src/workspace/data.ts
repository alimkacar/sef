/**
 * Sürüme girmeyen ama ajanın kodu çalıştırmak için ihtiyaç duyduğu klasörler: veri, model, bağımlılık.
 * Masaya yer kaplamayan kopya (APFS clonefile) olarak gider; oradaki değişiklik projeye dönmez.
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { lstat, mkdir, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { promisify } from 'node:util';
import { isSecret } from './policy.js';

const exec = promisify(execFile);
/** Kod dışı dosyaların sürüme giren toplam sınırı. Aşılırsa en ağır klasörler veri sayılır. */
export const MAX_VERSIONED = 100 * 1024 * 1024;
/** Hiçbir zaman veri sayılmaz: ajanın bu dosyalardaki değişikliği projeye dönmelidir. */
const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|ipynb|java|kt|kts|swift|go|rs|c|h|cc|cpp|hpp|m|mm|cs|rb|php|scala|dart|lua|r|jl|sh|zsh|sql|abap|vue|svelte|astro|html|css|scss|less|md|toml|ya?ml|gradle|cmake)$/i;
const CLONE = process.platform === 'darwin' ? ['cp', '-cR'] : ['cp', '-R', '--reflink=always'];
const PACKAGES = /(^|\/)(node_modules|site-packages)(\/|$)/;
const parentOf = (path: string): string => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

interface Folder { name: string; size: number; files: string[]; kinds: Map<string, number> }
const kindOf = (folder: Folder): string => [...folder.kinds].sort((a, b) => b[1] - a[1])[0]![0];

/** Sınırı aşan projede sürüm dışı bırakılacak klasörler (sonu '/') ve dosyalar. */
export function heavyParts(files: readonly { path: string; size: number }[], limit = MAX_VERSIONED): string[] {
  const others = files.filter((f) => !CODE.test(f.path));
  let total = others.reduce((n, f) => n + f.size, 0);
  if (total <= limit) return [];
  const folders = new Map<string, Folder>();
  for (const { path, size } of others) {
    const name = parentOf(path);
    const folder: Folder = folders.get(name) ?? { name, size: 0, files: [], kinds: new Map() };
    folder.size += size;
    folder.files.push(path);
    folder.kinds.set(extname(path), (folder.kinds.get(extname(path)) ?? 0) + size);
    folders.set(name, folder);
  }
  const heavy = new Set<string>();
  const sorted: Folder[] = [...folders.values()].filter((f) => f.name).sort((a, b) => b.size - a.size);
  for (const folder of sorted) {
    const parent = parentOf(folder.name);
    // Sınır aşıldıysa ucu ucuna altına inilmez; aynı türden, benzer boydaki kardeş klasörler (data/0…99) bölünmez.
    const like: Folder | undefined = parent ? sorted.find((f) => heavy.has(f.name) && parentOf(f.name) === parent) : undefined;
    if (total > limit / 5 || (like && kindOf(like) === kindOf(folder) && folder.size >= like.size / 20)) {
      heavy.add(folder.name);
      total -= folder.size;
    }
  }
  // İçinde sürümde kalan dosya olmayan klasör bütün olarak taşınır ("data"); karışık olanın yalnız veri dosyaları.
  const mixed = new Set<string>();
  for (const { path } of files) {
    const name = parentOf(path);
    if (!heavy.has(name) || CODE.test(path)) for (let up = name; up && !mixed.has(up); up = parentOf(up)) mixed.add(up);
  }
  const parts = new Set<string>();
  for (const name of heavy) {
    if (mixed.has(name)) {
      folders.get(name)!.files.forEach((f) => parts.add(f));
      continue;
    }
    let top = name;
    while (parentOf(top) && !mixed.has(parentOf(top))) top = parentOf(top);
    parts.add(`${top}/`);
  }
  return [...parts].sort();
}

/** .gitignore biçiminde, kökten başlayan yol. */
export const ignoreLine = (path: string): string => `/${path.replace(/[\\*?[\]]/g, '\\$&').replace(/ $/, '\\ ')}`;

/** `mount` çıktısından yolun dosya sistemi: en uzun eşleşen bağlama noktası. */
export function fileSystemOf(path: string, mounts: string): string | undefined {
  const found = [...mounts.matchAll(/^.+? on (.+) \(([^,)]+)/gm)].filter(([, at]) => at === '/' || path === at || path.startsWith(`${at}/`));
  return found.sort((a, b) => b[1]!.length - a[1]!.length)[0]?.[2];
}

/** slot: masaların klasörü. copy yalnız testte verilir. */
export function createCloner(root: string, slot: string, copy?: readonly string[]) {
  const [command, ...flags] = copy ?? CLONE;
  const run = (from: readonly string[], to: string) => exec(command!, [...flags, ...from, to]);
  // Yarıda kapanan pencereden kalan kopyalar.
  for (const left of readdirSync(slot)) if (left.startsWith('klon-')) rmSync(join(slot, left), { recursive: true, force: true });
  const stamps = join(slot, 'klonlar');
  mkdirSync(stamps, { recursive: true });

  /** Klon yalnız aynı diskte ve destekleyen dosya sisteminde olur; değilse gigabaytlar kopyalanmaz. */
  const possible = (async () => {
    if (copy) return true;
    if (statSync(root).dev !== statSync(slot).dev) return false;
    // macOS `cp -c` desteklenmeyen diskte sessizce gerçek kopyaya döner; bu yüzden denemek yetmez, dosya sistemine bakılır.
    if (process.platform === 'darwin') return fileSystemOf(slot, (await exec('/sbin/mount', [])).stdout) === 'apfs';
    const probe = join(slot, `klon-${randomUUID()}`);
    try {
      await writeFile(probe, 'x');
      await run([probe], `${probe}-2`);
      return true;
    } finally {
      for (const file of [probe, `${probe}-2`]) rmSync(file, { force: true });
    }
  })().catch(() => false);

  const stampOf = (name: string, part: string): string => join(stamps, createHash('sha256').update(`${name}\0${part}`).digest('hex').slice(0, 24));
  const mark = async (stamp: string, at: Date): Promise<void> => {
    await writeFile(stamp, '');
    await utimes(stamp, at, at);
  };

  async function folder(desk: string, name: string, path: string): Promise<void> {
    const [from, to, stamp] = [join(root, path), join(desk, path), stampOf(name, path)];
    // Damgadan yeni bir şey yoksa kopya günceldir.
    if (existsSync(to) && existsSync(stamp) && !(await exec('find', [from, '-newer', stamp, '-print', '-quit'])).stdout) return;
    const started = new Date();
    const temp = join(slot, `klon-${randomUUID()}`);
    try {
      await run([from], temp);
      if (!PACKAGES.test(`${path}/`)) {
        for (const inner of await readdir(temp, { recursive: true })) {
          if (isSecret(inner) && !PACKAGES.test(inner)) await rm(join(temp, inner), { recursive: true, force: true });
        }
      }
      await mkdir(dirname(to), { recursive: true });
      await rm(to, { recursive: true, force: true });
      await rename(temp, to);
      await mark(stamp, started);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  async function singles(desk: string, name: string, paths: readonly string[]): Promise<void> {
    const stamp = stampOf(name, '');
    const started = new Date();
    const last = existsSync(stamp) ? statSync(stamp).mtimeMs : 0;
    for (const path of paths) {
      const [from, to] = [join(root, path), join(desk, path)];
      const source = await lstat(from).catch(() => undefined);
      if (!source?.isFile() || (existsSync(to) && Math.max(source.mtimeMs, source.ctimeMs) < last)) continue;
      await mkdir(dirname(to), { recursive: true });
      await rm(to, { force: true });
      await run([from], to);
    }
    await mark(stamp, started);
  }

  /** Aynı masanın kopyaları sırayla: önceki istekten kalan sürüyor olabilir. */
  const queue = new Map<string, Promise<void>>();
  return {
    possible,
    /** Eksik veya eskimiş kopyaları tamamlar; biri olmazsa diğerleri sürer. */
    fill(desk: string, name: string, parts: readonly string[]): Promise<void> {
      const next = (queue.get(name) ?? Promise.resolve()).then(async () => {
        if (!parts.length || !(await possible)) return;
        await singles(desk, name, parts.filter((p) => !p.endsWith('/'))).catch(() => {});
        for (const part of parts) if (part.endsWith('/')) await folder(desk, name, part.slice(0, -1)).catch(() => {});
      });
      queue.set(name, next);
      return next;
    },
  };
}
