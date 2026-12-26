import { once } from 'node:events';
import { chmod, copyFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ShellCommand, ShellReply } from './subagents.js';

async function dispatch(req: IncomingMessage, command: ShellCommand): Promise<ShellReply> {
  try {
    const length = Number(req.headers['content-length']);
    if (req.method !== 'POST' || !(length > 0 && length <= 50 * 1024 * 1024)) throw new Error('Invalid request size.');
    const parts: string[] = [];
    req.setEncoding('utf8');
    for await (const part of req) parts.push(String(part));
    const value: unknown = JSON.parse(parts.join(''));
    if (typeof value !== 'object' || !value || !('args' in value) || !Array.isArray(value.args) ||
        !value.args.every((arg: unknown) => typeof arg === 'string') || !('input' in value) || typeof value.input !== 'string') {
      throw new Error('Invalid command.');
    }
    return await command(value.args, value.input);
  } catch (error) {
    return { ok: false, text: error instanceof Error ? error.message : String(error) };
  }
}

/** Give one shell a private command path. Keep the scheduler in the host process. */
export async function withSubagents<T>(command: ShellCommand, shell: (bin: string) => Promise<T>): Promise<T> {
  const bin = await mkdtemp(join(tmpdir(), 'raf-'));
  const server = createServer((req, res) => {
    void dispatch(req, command).then(({ ok, text }) => {
      res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(text.endsWith('\n') ? text : `${text}\n`);
    });
  });
  try {
    const executable = join(bin, 'subagents');
    await copyFile(new URL('../../bin/subagents.cjs', import.meta.url), executable);
    await chmod(executable, 0o700);
    server.listen(join(bin, 'socket'));
    await once(server, 'listening');
    return await shell(bin);
  } finally {
    server.close();
    server.closeAllConnections();
    await rm(bin, { recursive: true, force: true });
  }
}
