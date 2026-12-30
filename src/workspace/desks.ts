/**
 * Çalışma masaları: her ajan, projenin kendine ait bir kopyasında tam yetkiyle çalışır.
 * Kopyalar sef'in kendi git deposunun worktree'leridir; kullanıcının klasörüne ve git geçmişine dokunulmaz.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, readFile, rm, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type { Review } from '../contracts/index.js';
import { createCloner, heavyParts, ignoreLine, MAX_VERSIONED } from './data.js';
import { HEAVY_DIRS } from './list.js';
import { claimLock } from './lock.js';
import { isSecret } from './policy.js';

const exec = promisify(execFile);
/** Daha büyük dosya (model, veri) sürüme girmez: masaya kopyası gider, masadan projeye yazılmaz. */
const MAX_FILE = 10 * 1024 * 1024;
const CACHES = ['__pycache__', '*.pyc', '.DS_Store', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.next', '.turbo'];
/** Mutlak yol taşır; kopyalanmaz, asıl yerinden salt okunur kullanılır. */
const VENVS = ['.venv', 'venv'];
const JUNK = ['node_modules', ...VENVS, ...CACHES];
/** Kopyalar çoğunlukla bundan önce biter; bitmezse ajan başlar, kalanı arkadan gelir. */
const CLONE_WAIT_MS = 3_000;
export const APPLIED = 'refs/sef/uygulanan';
const MAX_UNDO = 20;

export const stateDir = (): string => join(homedir(), '.local', 'state', 'sef');
/** Projenin masaları ve deposu; sandbox yalnız bu klasörü okunur tutar. */
export const workDir = (root: string, state = stateDir()): string =>
  join(state, 'work', `${basename(root).replace(/[^\w.-]+/g, '-')}-${createHash('sha256').update(root).digest('hex').slice(0, 8)}`);

/** `git diff --raw` satırı. */
export interface Entry { path: string; oldMode: string; newMode: string; oldBlob: string; newBlob: string }
const parseRaw = (raw: string): Entry[] => {
  const parts = raw.split('\0');
  const entries: Entry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [oldMode, newMode, oldBlob, newBlob] = parts[i]!.slice(1).split(' ') as [string, string, string, string];
    entries.push({ path: parts[i + 1]!, oldMode, newMode, oldBlob, newBlob });
  }
  return entries;
};
export const isAbsent = (mode: string): boolean => mode === '000000';

export function createDesks(root: string, state?: string, options: { /** Test için. */ copy?: string[]; limit?: number } = {}) {
  const home = workDir(root, state);
  let opened: Promise<{ slot: string; repo: string; junk: string; cloner: ReturnType<typeof createCloner> }> | undefined;
  /** Son anlık görüntüde sürüme girmeyip masalara kopyası giden klasör (sonu '/') ve dosyalar. */
  let extras: string[] = [];
  /** Bu pencerede veri olduğu anlaşılanlar; her istekte yeniden taranmaz ve karar değişmez. */
  let known: string[] = [];
  let lock: string | undefined;
  /** Aynı depoda sırayla yapılması gereken işler (anlık görüntü, masa açma). */
  let queue: Promise<unknown> = Promise.resolve();
  const inOrder = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => {});
    return next;
  };
  const desks = new Map<string, Promise<unknown>>();
  /** Aynı masadaki işler çağrıldıkları sırayla yapılır. */
  const alone = <T>(name: string, work: () => Promise<T>): Promise<T> => {
    const next = (desks.get(name) ?? Promise.resolve()).then(work, work);
    desks.set(name, next.catch(() => {}));
    return next;
  };
  let last: { tree: string; version: string } | undefined;

  async function git(env: Record<string, string>, args: string[], input?: string): Promise<string> {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    const running = exec('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
      cwd: env['GIT_WORK_TREE'] ?? home, maxBuffer: 512 * 1024 * 1024,
      env: {
        ...clean, ...env, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'sef', GIT_AUTHOR_EMAIL: 'sef@localhost', GIT_COMMITTER_NAME: 'sef', GIT_COMMITTER_EMAIL: 'sef@localhost',
      },
    });
    running.child.stdin?.on('error', () => {});
    running.child.stdin?.end(input ?? '');
    return (await running).stdout;
  }

  /** Pencere başına ayrı masa takımı: iki sef aynı masaya yazmasın. */
  const open = () => (opened ??= (async () => {
    for (let n = 1; ; n++) {
      const slot = join(home, String(n));
      mkdirSync(slot, { recursive: true, mode: 0o700 });
      if (!claimLock(join(slot, 'lock'))) continue;
      lock = join(slot, 'lock');
      const repo = join(slot, 'repo.git');
      if (!existsSync(join(repo, 'HEAD'))) {
        await git({}, ['init', '-q', '--bare', repo]);
        for (const [key, value] of [['core.bare', 'false'], ['core.quotepath', 'false'], ['core.autocrlf', 'false'], ['gc.pruneExpire', '1.day.ago']]) {
          await git({ GIT_DIR: repo }, ['config', key!, value!]);
        }
      }
      const ignored = existsSync(join(root, '.git')) ? JUNK : [...JUNK, ...HEAVY_DIRS];
      const junk = join(repo, 'junk');
      writeFileSync(junk, `${ignored.join('\n')}\n`);
      return { slot, repo, junk, cloner: createCloner(root, slot, options.copy) };
    }
  })().catch((error) => {
    opened = undefined;
    throw (error as NodeJS.ErrnoException).code === 'ENOENT' ? new Error('git bulunamadı; ajanların çalışma kopyaları için gerekli') : error;
  }));

  const deskEnv = async (name: string) => {
    const { slot, repo } = await open();
    return { path: join(slot, name), env: { GIT_DIR: join(repo, 'worktrees', name), GIT_WORK_TREE: join(slot, name) } };
  };
  const paths = (list: readonly string[]): string => list.map((p) => `${p}\0`).join('');
  async function applied(): Promise<number[]> {
    const { repo } = await open();
    const refs = await git({ GIT_DIR: repo }, ['for-each-ref', '--format=%(refname)', APPLIED]);
    return [...new Set([...refs.matchAll(/\/(\d+)\/sonra$/gm)].map((m) => Number(m[1])))].sort((a, b) => a - b);
  }
  async function forget(at: number): Promise<void> {
    const { repo } = await open();
    for (const end of ['sonra', 'once']) await git({ GIT_DIR: repo }, ['update-ref', '-d', `${APPLIED}/${at}/${end}`]);
  }

  return {
    /**
     * Projenin şu anki hali (kaydedilmemiş değişiklikler dahil). data: yalnız kopya olarak verilen, .gitignore'da olmayan veri;
     * skipped: hiç verilemeyenler (ayrı depo, klonlanamayan veri).
     */
    snapshot: (): Promise<{ version: string; data: string[]; skipped: string[] }> => inOrder(async () => {
      const { repo, junk, cloner } = await open();
      const lines = (parts: readonly string[]) => parts.map((p) => `${ignoreLine(p)}\n`).join('');
      writeFileSync(join(repo, 'veri'), lines(known));
      const env = { GIT_DIR: repo, GIT_WORK_TREE: root, GIT_INDEX_FILE: join(repo, 'project.index') };
      const rules = ['--exclude-per-directory=.gitignore', `--exclude-from=${junk}`, '-z'];
      const list = async (args: string[]) => [...new Set((await git(env, ['ls-files', ...args, ...rules])).split('\0'))].filter(Boolean);
      const [listed, ignored, clonable] = await Promise.all([list(['-co', `--exclude-from=${join(repo, 'veri')}`]), list(['-oi', '--directory']), cloner.possible]);
      const sizeOf = async (path: string) => (await lstat(join(root, path)).catch(() => undefined))?.size ?? 0;
      const files = await Promise.all(listed.filter((p) => !p.endsWith('/') && !isSecret(p)).map(async (path) => ({ path, size: await sizeOf(path) })));
      const large = files.filter((f) => f.size > MAX_FILE).map((f) => f.path);
      const heavy = [...known, ...heavyParts(files.filter((f) => f.size <= MAX_FILE), options.limit ?? MAX_VERSIONED)];
      const [folders, single] = [heavy.filter((p) => p.endsWith('/')), new Set([...large, ...heavy])];
      const keep = files.map((f) => f.path).filter((p) => !single.has(p) && !folders.some((d) => p.startsWith(d)));

      known = heavy;
      // Sürümde olmayan her şey dizinden de düşer (silinen, gizli, sonradan büyüyen).
      const kept = new Set(keep);
      const drop = (await git(env, ['ls-files', '-z'])).split('\0').filter((p) => p && !kept.has(p));
      if (drop.length) await git(env, ['update-index', '--force-remove', '-z', '--stdin'], paths(drop));
      await git(env, ['update-index', '--add', '--remove', '--replace', '-z', '--stdin'], paths(keep));
      const tree = (await git(env, ['write-tree'])).trim();
      if (last?.tree !== tree) {
        last = { tree, version: (await git(env, ['commit-tree', tree, '-m', 'proje'])).trim() };
        await git(env, ['update-ref', 'refs/sef/project', last.version]);
      }

      // Yok sayılan klasörler (veri, bağımlılık) kopyalanır; yok sayılan tek dosya gizli ayar olabilir, yalnız büyükse alınır.
      const wanted = ignored.filter((p) => !isSecret(p.replace(/\/$/, '')) && ![...VENVS, ...CACHES].includes(basename(p)));
      const mine = await Promise.all(wanted.map(async (p) => (p.endsWith('/') || (await sizeOf(p)) > MAX_FILE ? p : '')));
      const data = [...heavy, ...large];
      extras = [...data, ...mine.filter(Boolean)];
      // Masalarda ve ajanın git'inde görünmesin.
      mkdirSync(join(repo, 'info'), { recursive: true });
      writeFileSync(join(repo, 'info', 'exclude'), `${await readFile(junk, 'utf8')}${lines(data)}`);
      const repos = listed.filter((p) => p.endsWith('/'));
      return { version: last.version, data: clonable ? data : [], skipped: [...repos, ...(clonable ? [] : data)] };
    }),

    /** Masayı verilen sürüme getirir; sürüm yoksa masa kaldığı yerden sürer. Klasörü döndürür. */
    open: (name: string, version?: string): Promise<string> => alone(name, async () => {
      const { repo } = await open();
      const { path, env } = await deskEnv(name);
      const ready = existsSync(env.GIT_DIR) && existsSync(path);
      if (ready && !version) return path;
      if (ready) {
        await git(env, ['reset', '-q', '--hard', version!]);
        await git(env, ['clean', '-ffdq']);
      } else {
        await inOrder(async () => {
          await rm(path, { recursive: true, force: true });
          await git({ GIT_DIR: repo }, ['worktree', 'prune']);
          await git({ GIT_DIR: repo }, ['worktree', 'add', '-q', '--detach', '--force', path, version ?? 'refs/sef/project']);
        });
      }
      const { cloner } = await open();
      for (const venv of VENVS) {
        if (existsSync(join(root, venv)) && !existsSync(join(path, venv))) await symlink(join(root, venv), join(path, venv)).catch(() => {});
      }
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([cloner.fill(path, name, extras).catch(() => {}), new Promise((done) => { timer = setTimeout(done, CLONE_WAIT_MS).unref(); })]);
      clearTimeout(timer);
      return path;
    }),

    /** Başka masaların sürümlerini bu masaya birleştirir; çakışan dosyalar işaretli kalır ve döndürülür. */
    async merge(name: string, versions: readonly string[]): Promise<string[]> {
      const { env } = await deskEnv(name);
      const conflicts = new Set<string>();
      for (const version of versions) {
        try {
          await git(env, ['merge', '-q', '--no-edit', '--no-verify', version]);
        } catch (error) {
          const files = (await git(env, ['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
          if (!files.length) throw error;
          files.forEach((f) => conflicts.add(f));
          await git(env, ['add', '-A']);
          await git(env, ['commit', '-q', '--no-verify', '-m', 'çakışmalı birleştirme']);
        }
      }
      return [...conflicts];
    },
    /** Çakışma işareti kalan dosyalar. */
    async unresolved(name: string, files: readonly string[]): Promise<string[]> {
      const { path } = await deskEnv(name);
      const texts = await Promise.all(files.map((f) => readFile(join(path, f), 'utf8').catch(() => '')));
      return files.filter((_, i) => /^(<{7}|>{7}) /m.test(texts[i]!));
    },

    /** Masadaki değişiklikleri sürüm yapar. left: kurallar gereği alınmayanlar (gizli, büyük, sembolik bağ). */
    async save(name: string, title: string): Promise<{ version: string; files: string[]; left: string[] }> {
      const { path, env } = await deskEnv(name);
      await git(env, ['add', '-A']);
      const staged = parseRaw(await git(env, ['diff', '--cached', '--raw', '--no-renames', '--abbrev=40', '-z', 'HEAD']));
      const left: string[] = [];
      for (const { path: file, newMode } of staged) {
        const size = isAbsent(newMode) ? 0 : (await lstat(join(path, file)).catch(() => null))?.size ?? 0;
        if (isSecret(file) || newMode === '120000' || newMode === '160000' || size > MAX_FILE) left.push(file);
      }
      if (left.length) await git(env, ['reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul', 'HEAD'], paths(left));
      if (staged.length > left.length) await git(env, ['commit', '-q', '--no-verify', '-m', title || 'değişiklik']);
      return { version: (await git(env, ['rev-parse', 'HEAD'])).trim(), files: staged.map((e) => e.path).filter((f) => !left.includes(f)), left };
    },

    /** İki sürüm arasında değişen dosyalar; sürüm artık yoksa boş. */
    async changed(from: string, to: string): Promise<string[]> {
      if (from === to) return [];
      const { repo } = await open();
      return git({ GIT_DIR: repo }, ['diff', '--name-only', '--no-renames', '-z', from, to]).then((out) => out.split('\0').filter(Boolean), () => []);
    },

    /** İki sürüm arasındaki fark; onaydan önce kullanıcıya gösterilen ve sonra yazılan aynı kayıttır. */
    async compare(base: string, version: string): Promise<{ entries: Entry[]; diff: string; files: Review['files'] }> {
      const { repo } = await open();
      const env = { GIT_DIR: repo };
      const args = ['--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', base, version];
      const [raw, stat, diff] = await Promise.all([
        git(env, ['diff', '--raw', '--abbrev=40', '-z', ...args]), git(env, ['diff', '--numstat', '-z', ...args]), git(env, ['diff', ...args]),
      ]);
      const counts = new Map(stat.split('\0').filter(Boolean).map((line) => {
        const [added, removed, path] = line.split('\t') as [string, string, string];
        return [path, { added: Number(added) || 0, removed: Number(removed) || 0 }];
      }));
      const entries = parseRaw(raw);
      return {
        entries, diff,
        files: entries.map((e) => ({
          path: e.path, kind: isAbsent(e.oldMode) ? 'new' as const : isAbsent(e.newMode) ? 'deleted' as const : 'changed' as const, ...counts.get(e.path) ?? { added: 0, removed: 0 },
        })),
      };
    },
    /** Uygulanan sürüm çifti geri alma için saklanır (depo temizliği silmesin diye ref ile), en çok MAX_UNDO. */
    async remember(at: number, base: string, version: string): Promise<void> {
      const { repo } = await open();
      const env = { GIT_DIR: repo };
      await git(env, ['update-ref', `${APPLIED}/${at}/once`, base]);
      await git(env, ['update-ref', `${APPLIED}/${at}/sonra`, version]);
      for (const old of (await applied()).slice(0, -MAX_UNDO)) await forget(old);
    },
    /** Uygulananlar, eskiden yeniye. */
    applied: () => applied(),
    forget: (at: number) => forget(at),
    async blob(id: string): Promise<Buffer> {
      const { repo } = await open();
      const { stdout } = await exec('git', ['cat-file', 'blob', id], { env: { ...process.env, GIT_DIR: repo }, encoding: 'buffer', maxBuffer: MAX_FILE * 2 });
      return stdout;
    },

    /** Masalar durur, başka pencereye açılır. */
    async dispose(): Promise<void> {
      await opened?.catch(() => {});
      await queue;
      if (lock) rmSync(lock, { force: true });
      opened = lock = undefined;
    },
  };
}
