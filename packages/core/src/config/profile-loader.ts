import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { writeTextAtomic } from './credentials-store.js';

export const PROFILES_DIRNAME = 'profiles';
export const PROFILE_PATCH_FILENAME = 'pkh.patch.yaml';

/**
 * Plain deep merge for layered YAML configuration objects.
 * Arrays and primitives replace the base value; plain objects merge recursively.
 */
export function deepMergePlain<T>(base: T, patch: unknown): T {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return (patch === undefined ? structuredClone(base) : structuredClone(patch)) as T;
  }
  const result: Record<string, unknown> =
    base && typeof base === 'object' && !Array.isArray(base)
      ? structuredClone(base as Record<string, unknown>)
      : {};
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value === undefined) continue;
    const existing = result[key];
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      existing !== null &&
      typeof existing === 'object' &&
      !Array.isArray(existing)
    ) {
      result[key] = deepMergePlain(existing, value);
    } else {
      result[key] = structuredClone(value);
    }
  }
  return result as T;
}

/**
 * Manages named configuration profiles under `<dataDir>/profiles/<name>/pkh.patch.yaml`.
 * Mirrors the layered profile-overlay pattern from DeepSeek Harness (`cordis.patch.yml`).
 */
export class ProfilePatchLoader {
  public readonly profilesDir: string;

  constructor(baseDir: string) {
    this.profilesDir = path.resolve(baseDir, PROFILES_DIRNAME);
  }

  public sanitizeProfileName(name: string): string {
    const clean = name.trim().replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!clean) throw new Error(`Некорректное имя профиля: «${name}»`);
    return clean;
  }

  public getPatchPath(profileName: string): string {
    const safe = this.sanitizeProfileName(profileName);
    const resolved = path.resolve(this.profilesDir, safe, PROFILE_PATCH_FILENAME);
    if (!resolved.startsWith(`${this.profilesDir}${path.sep}`)) {
      throw new Error(`Имя профиля «${profileName}» выходит за пределы каталога профилей`);
    }
    return resolved;
  }

  public listProfiles(): string[] {
    if (!fs.existsSync(this.profilesDir)) return [];
    try {
      return fs
        .readdirSync(this.profilesDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && fs.existsSync(path.join(this.profilesDir, d.name, PROFILE_PATCH_FILENAME)))
        .map((d) => d.name)
        .sort();
    } catch {
      return [];
    }
  }

  public loadPatch(profileName: string): Record<string, unknown> {
    const patchPath = this.getPatchPath(profileName);
    if (!fs.existsSync(patchPath)) return {};
    const raw = fs.readFileSync(patchPath, 'utf8');
    const parsed = YAML.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, unknown>;
  }

  public savePatch(profileName: string, patch: Record<string, unknown>): string {
    const patchPath = this.getPatchPath(profileName);
    const header = [
      `# PlayerOK Harness — Профиль «${this.sanitizeProfileName(profileName)}»`,
      '# Параметры из этого файла накладываются поверх settings.yaml.',
      '',
    ].join('\n');
    writeTextAtomic(patchPath, `${header}${YAML.stringify(patch, { indent: 2 })}`, 0o600);
    return patchPath;
  }
}
