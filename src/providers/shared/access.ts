/** Ajanın dokunabileceği yerler: masasında her şey, dışında yalnız burada yazanlar. Sınırı CLI'ların kendi sandbox'ı uygular. */
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { stateDir, workDir } from '../../workspace/desks.js';

/**
 * Skill klasörlerinde kapalı kalan dosyalar. Masada ayrıca kural yoktur: projenin gizli dosyaları oraya hiç kopyalanmaz (`workspace/policy.ts`);
 * genel bir kural ise paketlerin sertifikalarını, `credentials.js` gibi kodunu ve `.env.example` yazmayı da engeller.
 */
export const SECRET_GLOBS = ['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/credentials*'];
/** Skill'lerin yardımcı dosyaları proje dışında durur. */
export const SKILL_DIRS = ['~/.claude/skills', '~/.agents/skills', '~/.codex/skills'];
/** Komutların erişebildiği tek ağ: paket kurulumu. */
export const REGISTRIES = ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org', 'index.crates.io', 'static.crates.io'];
/** Ev dizinindeki derleyici ve paket yöneticileri. */
const TOOLCHAINS = [
  '.nvm', '.volta', '.fnm', '.local/share/fnm', '.asdf', '.local/share/mise', '.pyenv', '.local/share/uv', '.local/bin', '.cargo/bin', '.cargo/registry', '.rustup',
  '.bun', '.deno', 'go', '.sdkman', 'Library/pnpm', 'Library/Python', 'miniconda3', 'anaconda3', 'miniforge3',
];
const pathDirs = (): string[] => (process.env['PATH'] ?? '').split(delimiter).filter((d) => d.startsWith('/') && existsSync(d));
/**
 * macOS'un PATH'indeki /System/Cryptexes/App/usr/bin bir kısayoldur; Codex hedefini açar, kısayolun kendisi kapalı kalır.
 * PATH'te var olan ama kapalı bir klasör "yasak" (EPERM) döner, Node komut aramayı orada keser ve npm 255 ile düşer.
 */
const SYSTEM_LINKS = ['/System/Cryptexes', '/System/Volumes/Preboot/Cryptexes'];
/** PATH'teki programların kurulum kökleri ("…/node22/bin" → "…/node22"); ortak klasörlerin yalnız kendisi. */
const installed = (home: string): string[] => pathDirs().map((dir) => {
  const parent = dirname(dir);
  return basename(dir) === 'bin' && ![home, '/', '/usr', join(home, '.local')].includes(parent) ? parent : dir;
});

export interface Access {
  /** Kullanıcının projesi; ajan görmez, yalnız CLI güven kaydı için. */ root: string;
  read: string[];
  write: string[];
  env: Record<string, string>;
}

export function accessFor(root: string): Access {
  const home = homedir();
  const cache = join(stateDir(), 'cache');
  const work = workDir(root);
  for (const dir of [cache, work]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tools = [
    ...installed(home), ...TOOLCHAINS.map((d) => join(home, d)), ...SYSTEM_LINKS, '/opt/homebrew', '/usr/local', '/Library/Developer', '/Applications/Xcode.app',
    join(root, '.venv'), join(root, 'venv'),
  ];
  return {
    root,
    read: [...new Set([work, ...tools.filter((d) => existsSync(d))])],
    write: [cache],
    env: { npm_config_cache: join(cache, 'npm'), PIP_CACHE_DIR: join(cache, 'pip'), UV_CACHE_DIR: join(cache, 'uv') },
  };
}

/** Komutun kurulu olduğu klasör; Codex kendi ikilisini sandbox'ın içinden yeniden çağırır. */
export function installDir(command: string): string | undefined {
  for (const dir of pathDirs()) {
    const file = join(dir, command);
    if (!existsSync(file)) continue;
    const real = realpathSync(file);
    const packages = real.lastIndexOf('/node_modules/');
    return packages < 0 ? dirname(real) : real.slice(0, packages + '/node_modules'.length);
  }
  return undefined;
}
