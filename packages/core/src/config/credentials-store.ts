import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import YAML from 'yaml';
import { z } from 'zod';

/** File name for separated secrets inside `<dataDir>` (DeepSeek-Harness style). */
export const CREDENTIALS_FILENAME = '.credentials.yaml';

export const CredentialsSchema = z.object({
  version: z.literal(1).default(1),
  telegram: z
    .object({
      token: z.string().default(''),
      password: z.string().default(''),
      proxy: z.string().default(''),
    })
    .default({ token: '', password: '', proxy: '' }),
  playerok: z
    .object({
      cookies: z.string().default(''),
      proxy: z.string().default(''),
      user_agent: z.string().default(''),
    })
    .default({ cookies: '', proxy: '', user_agent: '' }),
  web: z
    .object({
      token: z.string().default(''),
    })
    .default({ token: '' }),
});

export type CredentialsConfig = z.infer<typeof CredentialsSchema>;

export function emptyCredentials(): CredentialsConfig {
  return {
    version: 1,
    telegram: { token: '', password: '', proxy: '' },
    playerok: { cookies: '', proxy: '', user_agent: '' },
    web: { token: '' },
  };
}

/**
 * Atomic file writer with strict 0o600 permissions + fsync.
 * Shared across YAML config and credentials persistence.
 */
export function writeTextAtomic(filePath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const fd = fs.openSync(tmpPath, 'w', mode);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

/**
 * Manages `<dataDir>/.credentials.yaml` with `0o600` permissions.
 * Secrets live strictly outside structural YAML settings and are never included in exports.
 */
export class CredentialsStore {
  public readonly filePath: string;

  constructor(baseDir: string) {
    this.filePath = path.resolve(baseDir, CREDENTIALS_FILENAME);
  }

  public exists(): boolean {
    return fs.existsSync(this.filePath);
  }

  public load(): CredentialsConfig {
    if (!fs.existsSync(this.filePath)) {
      return emptyCredentials();
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = YAML.parse(raw);
      if (!parsed || typeof parsed !== 'object') {
        return emptyCredentials();
      }
      const checked = CredentialsSchema.safeParse(parsed);
      return checked.success ? checked.data : emptyCredentials();
    } catch {
      return emptyCredentials();
    }
  }

  public save(credentials: CredentialsConfig): CredentialsConfig {
    const validated = CredentialsSchema.parse(credentials);
    const header = [
      '# PlayerOK Harness (pkh) — Хранилище секретов (chmod 0600)',
      '# Этот файл НИКОГДА не коммитится в Git и не попадает в экспорт настроек.',
      '',
    ].join('\n');
    const serialized = `${header}${YAML.stringify(validated, { indent: 2 })}`;
    writeTextAtomic(this.filePath, serialized, 0o600);
    return validated;
  }

  public hasAnySecret(creds: CredentialsConfig = this.load()): boolean {
    return Boolean(
      creds.telegram.token ||
        creds.telegram.password ||
        creds.telegram.proxy ||
        creds.playerok.cookies ||
        creds.playerok.proxy ||
        creds.playerok.user_agent ||
        creds.web.token,
    );
  }
}
