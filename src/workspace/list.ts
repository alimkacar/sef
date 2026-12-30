import { execFile } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { hasControlChar, isHidden, isSecret } from './policy.js';

const MAX_FILES = 5000;
const MAX_DIRS = 20_000;
/** Git deposu olmayan projede taranmayan ve kopyalanmayan üretim klasörleri. */
export const HEAVY_DIRS = ['dist', 'build', 'out', 'coverage', 'target', 'vendor'];
const SKIP = new Set(['node_modules', 'venv', '__pycache__', ...HEAVY_DIRS]);

const visible = (path: string): boolean => !isHidden(path) && !isSecret(path) && !hasControlChar(path);

async function gitFiles(root: string): Promise<string[] | null> {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  try {
    // fsmonitor kapalı: depo ayarı komut çalıştırmasın.
    const { stdout } = await promisify(execFile)('git', ['-c', 'core.fsmonitor=false', 'ls-files', '-co', '--exclude-standard', '-z'],
      { cwd: root, env, maxBuffer: 64 * 1024 * 1024 });
    // Üst dizindeki bir depo kökü tümden yok sayıyorsa liste boş gelir; o durumda yürü.
    if (!stdout && !(await lstat(join(root, '.git')).catch(() => null))) return null;
    return [...new Set(stdout.split('\0'))].filter((p) => p && visible(p)).sort();
  } catch {
    return null;
  }
}

async function walk(root: string): Promise<string[]> {
  const found: string[] = [];
  const queue = [''];
  for (let i = 0; i < queue.length && i < MAX_DIRS && found.length < MAX_FILES; i++) {
    const dir = queue[i]!;
    const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (!visible(path)) continue;
      if (entry.isDirectory() && !SKIP.has(entry.name)) queue.push(path);
      else if (entry.isFile()) found.push(path);
    }
  }
  return found.slice(0, MAX_FILES).sort();
}

export async function listFiles(root: string): Promise<string[]> {
  const tracked = await gitFiles(root);
  if (!tracked) return walk(root);
  const found: string[] = [];
  for (const path of tracked) {
    if (found.length === MAX_FILES) break;
    // Silinmiş, symlink ve alt modül girdileri elenir.
    if ((await lstat(join(root, path)).catch(() => null))?.isFile()) found.push(path);
  }
  return found;
}
