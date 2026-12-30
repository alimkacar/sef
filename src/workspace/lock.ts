import { readFileSync, rmSync, writeFileSync } from 'node:fs';

/** Süreç hâlâ çalışıyor mu? */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Kilit dosyasını bu süreç adına alır; sahibi yaşıyorsa false. */
export function claimLock(path: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, String(process.pid), { mode: 0o600, flag: 'wx' });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (alive(Number.parseInt(readFileSync(path, 'utf8'), 10))) return false;
      rmSync(path, { force: true }); // sahibi çökmüş
    }
  }
  return false;
}
