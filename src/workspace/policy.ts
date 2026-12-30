import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

const SECRET_DIRS = new Set(['.git', '.ssh', '.aws', '.gnupg']);
const SECRET_FILE = /^(id_(rsa|dsa|ecdsa|ed25519)|credentials)|\.(pem|key|p12|pfx|keystore|jks)$|^(\.npmrc|\.netrc|\.pypirc|\.htpasswd|\.git-credentials|secrets\.(json|ya?ml|toml))$/;

/** Değer taşımayan örnek ayar dosyaları. */
const TEMPLATE = /^\.env(\.[\w-]+)*\.(example|sample|template|dist)$/;

/** Büyük/küçük harf duyarsız: macOS'ta `.ENV` ile `.env` aynı dosyadır. */
export function isSecret(path: string): boolean {
  const parts = path.toLowerCase().split('/');
  return parts.some((p) => SECRET_DIRS.has(p) || (p.startsWith('.env') && !TEMPLATE.test(p))) || SECRET_FILE.test(parts.at(-1) ?? '');
}

export const isHidden = (path: string): boolean => path.split('/').some((p) => p.startsWith('.'));

export const hasControlChar = (path: string): boolean => /[\x00-\x1f\x7f-\x9f]/.test(path);

export function parseRef(ref: string): { path: string; range?: [number, number] } {
  const m = /^(.+):(\d+)-(\d+)$/.exec(ref);
  return m ? { path: m[1]!, range: [Number(m[2]), Number(m[3])] } : { path: ref };
}

/** Disk erişimi olmadan sözdizimsel denetim; köke göreli '/' ayraçlı yol döner. */
export function normalizePath(path: string): string {
  if (hasControlChar(path)) throw new Error('Geçersiz yol: denetim karakteri içeriyor');
  if (isAbsolute(path)) throw new Error(`Mutlak yol kabul edilmez, köke göreli yol verin: ${path}`);
  const parts = path.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.includes('..')) throw new Error(`Yol kök dizinin dışına çıkamaz ('..'): ${path}`);
  if (!parts.length) throw new Error('Geçersiz yol: boş');
  const rel = parts.join('/');
  if (isSecret(rel)) throw new Error(`Gizli, anahtar veya kimlik dosyasına erişilemez: ${rel}`);
  return rel;
}

/** Var olan bir yolu diskteki harf biçimine indirger; yol üzerindeki her symlink reddedilir. */
export async function resolvePath(root: string, path: string): Promise<{ abs: string; rel: string }> {
  const rel = normalizePath(path);
  let abs = root;
  try {
    for (const part of rel.split('/')) {
      abs = join(abs, part);
      if ((await lstat(abs)).isSymbolicLink()) throw new Error(`Sembolik bağ izlenmez: ${rel}`);
    }
    abs = await realpath(abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new Error(`Dosya bulunamadı: ${rel}`);
    throw code ? new Error(`Dosyaya erişilemedi (${code}): ${rel}`) : e;
  }
  const real = relative(root, abs).split(sep).join('/');
  if (real === '..' || real.startsWith('../') || isAbsolute(real)) throw new Error(`Yol kök dizinin dışında: ${rel}`);
  return { abs, rel: normalizePath(real) };
}
