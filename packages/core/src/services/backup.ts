import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { SqliteKeyValueBackend } from '../storage/sqlite-backend.js';

export interface BackupEntry {
  relativePath: string;
  sha256: string;
  encoding: 'base64';
  content: string;
}

export interface BackupArchivePayload {
  format: 'pkh-backup';
  version: 1;
  createdAt: string;
  includesCredentials: boolean;
  files: BackupEntry[];
}

export interface CreateBackupOptions {
  dataDir: string;
  outputPath?: string;
  includeCredentials?: boolean;
}

export interface CreateBackupResult {
  archivePath: string;
  fileCount: number;
  bytes: number;
  includesCredentials: boolean;
}

export interface RestoreBackupOptions {
  archivePath: string;
  dataDir: string;
  overwriteCredentials?: boolean;
}

export interface RestoreBackupResult {
  restoredFiles: string[];
  skippedCredentials: boolean;
  verifiedCount: number;
}

const DEFAULT_BACKUP_PATHS = ['settings.yaml', 'profiles', 'bot_settings', 'bot_data'];
const CREDENTIAL_FILES = new Set(['.credentials.yaml', 'bot_settings/config.json']);

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function collectFilesRecursive(rootDir: string, relDir: string, out: string[]): void {
  const abs = path.resolve(rootDir, relDir);
  if (!fs.existsSync(abs)) return;
  const stat = fs.statSync(abs);
  if (stat.isFile()) {
    out.push(relDir.split(path.sep).join('/'));
    return;
  }
  if (!stat.isDirectory()) return;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (entry.name.startsWith('.instance.lock') || entry.name.endsWith('.tmp')) continue;
    const childRel = path.posix.join(relDir.split(path.sep).join('/'), entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(rootDir, childRel, out);
    } else if (entry.isFile()) {
      out.push(childRel);
    }
  }
}

function isSafeRelativePath(relPath: string): boolean {
  if (!relPath || path.isAbsolute(relPath) || relPath.includes('\0')) return false;
  const normalized = path.posix.normalize(relPath);
  return !normalized.startsWith('..') && !normalized.includes('/../');
}

/**
 * Portable, cross-platform gzip + SHA-256 verified backup and restore service.
 *
 * Excludes `.credentials.yaml` by default so operator backups can be stored safely
 * without leaking Telegram tokens or PlayerOK cookies unless explicitly requested.
 */
export class BackupService {
  public static createBackup(options: CreateBackupOptions): CreateBackupResult {
    const baseDir = path.resolve(options.dataDir);
    const includeCredentials = Boolean(options.includeCredentials);

    const relFiles: string[] = [];
    for (const target of DEFAULT_BACKUP_PATHS) {
      collectFilesRecursive(baseDir, target, relFiles);
    }
    if (includeCredentials && fs.existsSync(path.join(baseDir, '.credentials.yaml'))) {
      relFiles.push('.credentials.yaml');
    }

    const files: BackupEntry[] = [];
    for (const relPath of [...new Set(relFiles)].sort()) {
      if (!includeCredentials && CREDENTIAL_FILES.has(relPath)) continue;
      // Skip volatile SQLite WAL/SHM sidecars; snapshot the live DB cleanly via VACUUM INTO + integrity_check.
      if (relPath.endsWith('-wal') || relPath.endsWith('-shm')) continue;
      const absPath = path.resolve(baseDir, relPath);
      if (!fs.existsSync(absPath)) continue;

      let raw: Buffer;
      if (relPath.endsWith('.sqlite')) {
        const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkh-sqlite-snap-'));
        try {
          const snapPath = path.join(snapDir, 'snapshot.sqlite');
          SqliteKeyValueBackend.createVerifiedSnapshot(absPath, snapPath);
          raw = fs.readFileSync(snapPath);
        } finally {
          fs.rmSync(snapDir, { recursive: true, force: true });
        }
      } else {
        raw = fs.readFileSync(absPath);
      }

      files.push({
        relativePath: relPath,
        sha256: sha256Buffer(raw),
        encoding: 'base64',
        content: raw.toString('base64'),
      });
    }

    const payload: BackupArchivePayload = {
      format: 'pkh-backup',
      version: 1,
      createdAt: new Date().toISOString(),
      includesCredentials: includeCredentials,
      files,
    };

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outputPath = path.resolve(
      options.outputPath ?? path.join(baseDir, 'backups', `pkh-backup-${stamp}.pkhbackup.gz`),
    );
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });

    const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 });
    fs.writeFileSync(outputPath, compressed, { mode: 0o600 });

    return {
      archivePath: outputPath,
      fileCount: files.length,
      bytes: compressed.byteLength,
      includesCredentials: includeCredentials,
    };
  }

  public static restoreBackup(options: RestoreBackupOptions): RestoreBackupResult {
    const archivePath = path.resolve(options.archivePath);
    const baseDir = path.resolve(options.dataDir);
    const overwriteCredentials = Boolean(options.overwriteCredentials);

    if (!fs.existsSync(archivePath)) {
      throw new Error(`Файл резервной копии не найден: ${archivePath}`);
    }

    const raw = zlib.gunzipSync(fs.readFileSync(archivePath));
    const payload = JSON.parse(raw.toString('utf8')) as Partial<BackupArchivePayload>;
    if (payload.format !== 'pkh-backup' || payload.version !== 1 || !Array.isArray(payload.files)) {
      throw new Error('Неподдерживаемый или повреждённый формат архива pkh-backup');
    }

    // Verify all entries and checksums before writing anything to disk
    const decoded: Array<{ relativePath: string; absPath: string; buf: Buffer }> = [];
    for (const entry of payload.files) {
      if (!isSafeRelativePath(entry.relativePath)) {
        throw new Error(`Небезопасный путь в архиве: ${entry.relativePath}`);
      }
      const absPath = path.resolve(baseDir, entry.relativePath);
      if (absPath !== baseDir && !absPath.startsWith(`${baseDir}${path.sep}`)) {
        throw new Error(`Попытка выхода за пределы dataDir: ${entry.relativePath}`);
      }
      const buf = Buffer.from(entry.content, 'base64');
      const actualHash = sha256Buffer(buf);
      if (actualHash !== entry.sha256) {
        throw new Error(
          `Нарушена контрольная сумма файла ${entry.relativePath} (ожидалось ${entry.sha256.slice(0, 12)}, получено ${actualHash.slice(0, 12)})`,
        );
      }
      decoded.push({ relativePath: entry.relativePath, absPath, buf });
    }

    const restoredFiles: string[] = [];
    let skippedCredentials = false;

    for (const item of decoded) {
      if (CREDENTIAL_FILES.has(item.relativePath) && !overwriteCredentials) {
        skippedCredentials = true;
        continue;
      }
      fs.mkdirSync(path.dirname(item.absPath), { recursive: true });
      fs.writeFileSync(item.absPath, item.buf, {
        mode: CREDENTIAL_FILES.has(item.relativePath) ? 0o600 : 0o644,
      });
      restoredFiles.push(item.relativePath);
    }

    return {
      restoredFiles,
      skippedCredentials,
      verifiedCount: decoded.length,
    };
  }

  /**
   * Verifies archive integrity and every entry's SHA-256 without writing to disk.
   */
  public static verifyBackupArchive(archivePath: string): {
    ok: boolean;
    fileCount: number;
    includesCredentials: boolean;
  } {
    const resolved = path.resolve(archivePath);
    const raw = zlib.gunzipSync(fs.readFileSync(resolved));
    const payload = JSON.parse(raw.toString('utf8')) as Partial<BackupArchivePayload>;
    if (payload.format !== 'pkh-backup' || payload.version !== 1 || !Array.isArray(payload.files)) {
      throw new Error('Неподдерживаемый или повреждённый формат архива pkh-backup');
    }
    for (const entry of payload.files) {
      if (!isSafeRelativePath(entry.relativePath)) {
        throw new Error(`Небезопасный путь в архиве: ${entry.relativePath}`);
      }
      const buf = Buffer.from(entry.content, 'base64');
      if (sha256Buffer(buf) !== entry.sha256) {
        throw new Error(`Нарушена контрольная сумма файла ${entry.relativePath}`);
      }
    }
    return {
      ok: true,
      fileCount: payload.files.length,
      includesCredentials: Boolean(payload.includesCredentials),
    };
  }
}
