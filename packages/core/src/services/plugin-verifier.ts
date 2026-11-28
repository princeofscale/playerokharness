import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PluginCheckResult } from '../types/models.js';

export function safePluginId(filename: string): string {
  const base = path.basename(filename).replace(/\.(mjs|js|zip)$/i, '');
  const clean = base.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  if (!clean) return `plugin_${Date.now().toString(36)}`;
  return /^\d/.test(clean) ? `plugin_${clean}` : clean;
}

/**
 * Validates external `.mjs`/`.js` plugin files inside an isolated Node subprocess
 * with a stripped environment and hard kill timeout before the main process imports them.
 */
export function assertNoSymlinks(targetPath: string, depth = 0): void {
  if (depth > 16) {
    throw new Error(`Plugin path nesting exceeds limit: ${targetPath}`);
  }
  const st = fs.lstatSync(targetPath);
  if (st.isSymbolicLink()) {
    throw new Error(`Symlinks are forbidden in plugin directory: ${targetPath}`);
  }
  if (st.isDirectory()) {
    for (const entry of fs.readdirSync(targetPath)) {
      assertNoSymlinks(path.join(targetPath, entry), depth + 1);
    }
  }
}

export class PluginSubprocessVerifier {
  constructor(private readonly backupDir: string) {}

  public async verify(filePath: string, timeoutMs = 15_000): Promise<PluginCheckResult> {
    const resolvedFile = path.resolve(filePath);
    const resolvedDir = path.dirname(resolvedFile);
    assertNoSymlinks(resolvedFile);
    assertNoSymlinks(resolvedDir);
    const realFile = fs.realpathSync(resolvedFile);
    const realDir = fs.realpathSync(resolvedDir);

    const id = safePluginId(filePath);
    const hasBackup = fs.existsSync(path.join(this.backupDir, `${id}.mjs`));
    const fileUrl = pathToFileURL(realFile).href;

    const script = `
      const mod = await import(${JSON.stringify(fileUrl)});
      const ok = Boolean(mod.default || typeof mod.apply === 'function');
      if (!ok) {
        console.error('Plugin must export default component/class or apply(ctx) function');
        process.exit(1);
      }
      process.exit(0);
    `;

    return new Promise((resolve) => {
      // Minimal scrubbed environment: zero host secrets passed to untrusted plugin verifier
      const cleanEnv: NodeJS.ProcessEnv = { NODE_ENV: 'production' };
      const nodeArgs: string[] = ['--max-old-space-size=64'];
      const hasPermFlag =
        typeof process.allowedNodeEnvironmentFlags?.has === 'function' &&
        process.allowedNodeEnvironmentFlags.has('--permission');
      if (hasPermFlag) {
        nodeArgs.push('--permission', `--allow-fs-read=${realDir}/`);
      }
      nodeArgs.push('--input-type=module', '-e', script);

      const child = spawn(process.execPath, nodeArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: cleanEnv,
      });

      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGKILL');
        resolve({
          id,
          status: 'timeout',
          trace: `Проверка превысила таймаут ${timeoutMs}мс`,
          hasBackup,
        });
      }, timeoutMs);

      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ id, status: 'error', trace: err.message, hasBackup });
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 0) {
          resolve({ id, status: 'ok', hasBackup });
        } else {
          resolve({ id, status: 'error', trace: stderr.trim().slice(-2000), hasBackup });
        }
      });
    });
  }
}
