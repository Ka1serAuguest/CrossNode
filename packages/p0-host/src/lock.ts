import * as fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CrossnodeError, fail } from '../../contracts/src/index.ts';
import { windowsExecutorPath } from './windows-executor.ts';
export interface HostLock {
  close: () => Promise<void>;
  lost?: Promise<void>;
}
/** After an unclean window exit, the old Host can still be draining its
 * resources on stdin EOF. Retry only Windows sharing violations. Every attempt
 * must acquire the same exclusive OS handle. Never unlink a live owner's lock. */
export async function acquireDesktopLock(directory: string): Promise<HostLock> {
  if (process.platform !== 'win32') return acquireHostLock(directory);
  const deadline = performance.now() + 1800;
  let delay = 40;
  for (;;) {
    try {
      return await acquireHostLock(directory);
    } catch (error) {
      if (!(error instanceof CrossnodeError) || error.code !== 'BUSY' || performance.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(delay, deadline - performance.now())));
      delay = Math.min(delay * 2, 300);
    }
  }
}

export async function acquireHostLock(directory: string): Promise<HostLock> {
  const filename = path.join(directory, 'host.lock');
  if (process.platform !== 'win32') {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(filename, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        fail(
          'BUSY',
          'State directory is locked. Confirm the previous Host stopped before stale-lock recovery.',
        );
      throw error;
    }
    await handle.writeFile(
      JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }),
    );
    await handle.sync();
    return {
      close: async () => {
        await handle.close();
        await fs.unlink(filename);
      },
    };
  }
  const child = spawn(windowsExecutorPath, ['--lock', filename], {
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let diagnostic = '';
  child.stdin.on('error', () => {});
  child.stderr.on('data', (b: Buffer) => (diagnostic = (diagnostic + b.toString()).slice(0, 100)));
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    let text = '';
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('Native Host lock timed out.'));
    }, 5000);
    const finish = (error?: Error) => {
      clearTimeout(timeout);
      error ? reject(error) : resolve();
    };
    child.once('error', () =>
      finish(new Error('Build the native executor before opening the Windows Host.')),
    );
    child.stdout.on('data', (b: Buffer) => {
      text += b;
      if (text === 'LOCKED\r\n' || text === 'LOCKED\n') finish();
    });
    child.once('close', () => {
      if (!text.startsWith('LOCKED')) {
        try {
          fail(
            diagnostic.trim() === '32' ? 'BUSY' : 'INVALID_CONFIG',
            'Cannot acquire the exclusive Windows state handle. Another Host may own this directory.',
          );
        } catch (error) {
          finish(error as Error);
        }
      }
    });
  });
  let released = false;
  const lost = new Promise<void>((resolve) => {
    void closed.then(() => {
      if (!released) resolve();
    });
  });
  return {
    lost,
    close: async () => {
      if (released) return;
      released = true;
      child.stdin.end();
      await closed;
    },
  };
}
