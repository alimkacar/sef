import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Skill } from '../contracts/index.js';

const MAX_BYTES = 200_000;

function parse(dir: string, folder: string): Skill | undefined {
  const path = join(dir, folder, 'SKILL.md');
  try {
    if (statSync(path).size > MAX_BYTES) return undefined;
    const text = readFileSync(path, 'utf8');
    const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
    const field = (key: string) => new RegExp(`^${key}:[ \\t]*(.+)$`, 'm').exec(head)?.[1]?.trim().replace(/^(['"])(.*)\1$/, '$2');
    const name = field('name') ?? folder;
    if (!/^[\w:-]+$/.test(name)) return undefined;
    const description = field('description') ?? '';
    return { name, description: /^[>|][+-]?$/.test(description) ? '' : description, dir: join(dir, folder), text };
  } catch {
    return undefined;
  }
}

/** Projedeki ve kullanıcının skill klasörleri; aynı adda önce gelen kazanır. */
export function listSkills(root: string, home = homedir()): Skill[] {
  const found = new Map<string, Skill>();
  for (const base of [root, home]) {
    for (const cli of ['.claude', '.agents', '.codex']) {
      const dir = join(base, cli, 'skills');
      let folders: string[] = [];
      try {
        folders = readdirSync(dir);
      } catch {
        continue;
      }
      for (const folder of folders) {
        const skill = folder.startsWith('.') ? undefined : parse(dir, folder);
        if (skill && !found.has(skill.name)) found.set(skill.name, skill);
      }
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}
