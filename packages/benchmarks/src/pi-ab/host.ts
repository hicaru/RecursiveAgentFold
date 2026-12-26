import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { repoRoot } from '../config.js';
import { Completion, measure, roles, type Row, type RunInfo, type Tier } from './metrics.js';
import type { PiCase } from './tasks.js';

export interface Settings extends Tier {
  readonly branch?: Tier;
  readonly reader?: Tier;
  readonly endpoint: string;
  readonly maxCalls: number;
  readonly timeoutMs: number;
}

function tier(config: Settings, role: typeof roles[number]): Tier {
  return role === 'root' ? config : config[role] ?? config;
}

const root = repoRoot();
const extension = join(root, 'packages/pi-extension');
const piDir = join(extension, 'node_modules/@earendil-works/pi-coding-agent');
const cli = join(piDir, 'dist/bundle/cli.js');
const sandbox = '/usr/bin/sandbox-exec';
const limits = Object.freeze({ contextWindow: 64000, maxTokens: 2048, reasoning: false });
const raf = Object.freeze({ depth: 2, concurrency: 3 });

export function hostInfo() {
  const version = (dir: string) => (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { readonly version: string }).version;
  return { pi: version(piDir), extension: version(extension), node: process.version, limits, raf };
}

/** Keep the provider key in the parent. Count requests from all agents against one limit. */
class Relay {
  readonly token = randomUUID();
  readonly requests: Completion[] = [];
  readonly stop = new AbortController();
  error?: string;
  peakWorkers = 0;
  private activeWorkers = 0;

  constructor(private readonly config: Settings, private readonly key: string, private readonly task: PiCase) {}

  async forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let worker = false;
    try {
      const role = roles.find(name => req.url === `/${name}/v1/chat/completions`);
      if (req.method !== 'POST' || !role || req.headers.authorization !== `Bearer ${this.token}`) {
        res.writeHead(403).end();
        return;
      }
      const parts: string[] = [];
      req.setEncoding('utf8');
      let length = 0;
      for await (const chunk of req) {
        const part = String(chunk);
        length += part.length;
        if (length > 1_000_000) {
          res.writeHead(413).end();
          return;
        }
        parts.push(part);
      }
      const body = parts.join('');
      const payload = JSON.parse(body) as Record<string, unknown>;
      const target = tier(this.config, role);
      if (payload.model !== target.model || payload.stream !== true) {
        this.error = 'invalid-route';
        res.writeHead(400).end();
        return;
      }
      if (this.requests.length >= this.config.maxCalls) {
        this.error = 'call-limit';
        res.writeHead(400).end('Call limit');
        return;
      }
      // Count earlier facts in the notes before the write. Exclude the latest tool result.
      const messages = payload.messages;
      const notes = role === 'root' && this.task.reads && Array.isArray(messages)
        ? JSON.stringify(messages.filter(message => message?.role === 'user')) : undefined;
      const retained = notes ? this.task.expected.slice(0, -1).filter(value => notes.includes(value)).length : undefined;
      const inputFiles = role === 'reader' ? this.task.delegation?.readerFiles?.filter(name => {
        const text = this.task.files[name];
        return text && body.includes(JSON.stringify(text).slice(1, -1));
      }) : undefined;
      const request = new Completion(role, target, retained, inputFiles);
      this.requests.push(request);
      worker = role === 'branch';
      if (worker) this.peakWorkers = Math.max(this.peakWorkers, ++this.activeWorkers);
      const response = await fetch(this.config.endpoint, {
        method: 'POST', signal: this.stop.signal, redirect: 'error', body,
        headers: { authorization: `Bearer ${this.key}`, 'content-type': 'application/json' },
      });
      if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
        this.error = `provider-${response.status}`;
        await response.body?.cancel();
        res.writeHead(400).end('Provider request failed');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let partial = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            if (partial) {
              request.accept(partial);
              res.write(`${partial}\n\n`);
            }
            break;
          }
          const lines = `${partial}${value}`.split('\n');
          partial = lines.pop() ?? '';
          for (const line of lines) {
            request.accept(line);
            res.write(`${line}\n`);
            if (line.trim() === 'data: [DONE]') {
              res.end('\n');
              return;
            }
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      res.end();
    } catch {
      if (this.stop.signal.aborted) return;
      this.error ??= 'stream-error';
      if (!res.headersSent) res.writeHead(400);
      res.end();
    } finally {
      if (worker) this.activeWorkers--;
    }
  }
}

function profile(home: string, port: number): string {
  const path = JSON.stringify;
  return `(version 1)(allow default)
    (deny file-write*)(deny file-read* (subpath ${path(root)})(subpath "/Users")(subpath "/private/tmp")(subpath "/private/var/folders"))
    (allow file-read* (subpath ${path(home)})(subpath ${path(join(root, 'node_modules'))})
      (literal ${path(realpathSync(process.execPath))})(subpath ${path(extension)})(subpath ${path(join(root, 'packages/engine'))})
      (literal ${path(join(root, 'package.json'))})(literal ${path(join(root, 'tsconfig.base.json'))}))
    (allow file-read-metadata)
    (allow file-write* (subpath ${path(home)})(literal "/dev/null")(literal "/dev/tty"))
    (deny network-outbound)(allow network-outbound (remote ip "localhost:${port}")
      (remote unix-socket (subpath ${path(join(home, 'tmp'))})))`;
}

async function execute(home: string, port: number, args: readonly string[], timeoutMs: number): Promise<string> {
  const child = spawn(sandbox, ['-p', profile(home, port), process.execPath, ...args], {
    cwd: join(home, 'work'), timeout: timeoutMs, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'],
    env: { HOME: home, PI_CODING_AGENT_DIR: home, PI_OFFLINE: '1', TMPDIR: join(home, 'tmp'),
      PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' },
  });
  const parts: string[] = [];
  let length = 0;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (s: string) => {
    length += s.length;
    if (length <= 65536) parts.push(s);
  });
  const [code, signal] = await once(child, 'close');
  if (code !== 0) throw new Error(signal ? 'timeout' : 'child-error');
  if (length > 65536) throw new Error('output-limit');
  return parts.join('').trim();
}

function readLocal(home: string, path: string, limit: number): string {
  const file = realpathSync(path);
  const stat = lstatSync(file);
  if (!file.startsWith(`${home}/`) || !stat.isFile() || stat.size > limit) throw new Error('invalid-file');
  return readFileSync(file, 'utf8');
}

interface SessionInfo {
  readonly outcomes: Row['outcomes'];
  readonly run?: RunInfo;
}

function sessionInfo(home: string, arm: Row['arm']): SessionInfo {
  const dir = join(home, 'sessions');
  const file = readdirSync(dir, { recursive: true, encoding: 'utf8' }).find(path => path.endsWith('.jsonl'));
  if (!file) throw new Error('missing-session');
  type Entry = {
    readonly message?: { readonly role: string; readonly toolName?: string; readonly isError?: boolean };
    readonly customType?: string;
    readonly data?: {
      readonly status?: string; readonly folds?: number; readonly deepFolds?: number; readonly summaryCalls?: number;
      readonly tasks?: RunInfo['jobs'];
    };
  };
  const entries = readLocal(home, join(dir, file), 16_000_000).trim().split('\n').map(line => JSON.parse(line) as Entry);
  const prefix = arm === 'subagents' ? 'subagents' : 'raf';
  const run = entries.findLast(e => e.customType === `${prefix}-run`)?.data;
  const state = entries.findLast(e => e.customType === `${prefix}-state`)?.data;
  const outcomes = entries.flatMap(({ message }) => message?.role === 'toolResult' && message.toolName
    ? [{ name: message.toolName, ok: !message.isError }] : []);
  if (!run || (!state && arm !== 'subagents')) return { outcomes };
  return { outcomes, run: {
    done: run.status === 'done', folds: run.folds ?? 0, deepFolds: run.deepFolds ?? 0, summaries: run.summaryCalls ?? 0,
    jobs: (state?.tasks ?? []).map(({ id, parent, type, status }) => ({ id, parent, type, status })),
  } };
}

export async function runArm(arm: Row['arm'], seed: number, task: PiCase, config: Settings, key: string): Promise<Row> {
  const mode = arm === 'tiers' ? 'subagents' : arm;
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'raf-ab-')));
  const relay = new Relay(config, key, task);
  const server = createServer((req, res) => { void relay.forward(req, res); });
  function close(): void {
    if (!server.listening) return;
    relay.stop.abort();
    server.close();
    server.closeAllConnections();
  }
  let session: SessionInfo | undefined;
  let error: string | undefined;
  let actual: string[] = [];
  const changed: string[] = [];
  let started = Date.now();
  let elapsedMs: number | undefined;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('listen');
    const { port } = address;
    const work = join(home, 'work');
    mkdirSync(work);
    mkdirSync(join(home, 'tmp'));
    for (const [name, content] of Object.entries(task.files)) {
      const path = join(work, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
    const providers = Object.fromEntries(roles.map(role => [role, {
      baseUrl: `http://127.0.0.1:${port}/${role}/v1`, api: 'openai-completions', apiKey: relay.token,
      models: [{ id: tier(config, role).model, ...limits }],
    }]));
    writeFileSync(join(home, 'models.json'), JSON.stringify({ providers }));
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ retry: { enabled: false } }));
    writeFileSync(join(home, 'raf.json'), JSON.stringify({ ...raf,
      branchModel: `branch/${tier(config, 'branch').model}`, readerModel: `reader/${tier(config, 'reader').model}` }));
    started = Date.now();
    try {
      await execute(home, port, [cli, '-ne', '-ns', '-np', '-nc', ...(arm === 'pi' ? [] : ['-e', join(extension, `${mode}.ts`)]),
        '--model', `root/${config.model}`, '--thinking', 'off', '-p', task.prompt], config.timeoutMs);
    } catch (cause) {
      error = cause instanceof Error && cause.message === 'timeout' ? 'timeout' : 'pi-error';
    }
    elapsedMs = Date.now() - started;
    close();
    try {
      session = sessionInfo(home, mode);
      if (arm !== 'pi' && !session.run?.done) error ??= `missing-${arm}-run`;
      if (mode === 'subagents' && session.run && (session.run.folds || session.run.deepFolds || session.run.summaries)) {
        error ??= 'unexpected-fold';
      }
      if (arm === 'pi' && session.run) error ??= 'unexpected-raf-run';
    } catch {
      error ??= 'session-error';
    }
    if (task.unordered) {
      for (const [name, content] of Object.entries(task.files)) {
        if (readLocal(home, join(work, name), 1_000_000) === content) continue;
        changed.push(name);
        if (!task.project || !name.startsWith(task.project.editable)) error ??= 'source-changed';
      }
    }
    if (task.project) {
      const output = await execute(home, port, ['--input-type=module', '--eval', task.project.probe], 10000);
      actual = output.split(/\s+/).filter(Boolean);
    } else if (task.checks) {
      for (const check of task.checks) actual.push(await execute(home, port, ['sum.cjs', check.input], 3000));
    } else {
      actual = readLocal(home, join(work, 'result.txt'), 65536).trim().split(/\s+/).filter(Boolean);
    }
  } catch (cause) {
    error ??= cause instanceof Error && cause.message === 'timeout' ? 'check-timeout' : elapsedMs === undefined ? 'setup-error' : 'check-error';
  } finally {
    close();
    rmSync(home, { recursive: true, force: true });
  }
  error = relay.error ?? error;
  const metrics = measure(relay.requests, task, actual, session?.run);
  const outcomes = session?.outcomes ?? [];
  if (task.reads && metrics.protocol && (outcomes.length !== metrics.tools.length ||
    outcomes.some((tool, i) => !tool.ok || tool.name !== metrics.tools[i]))) error ??= 'read-procedure';
  return { arm, task: task.id, seed, elapsedMs: elapsedMs ?? Date.now() - started, error, ...metrics, outcomes,
    peakWorkers: relay.peakWorkers,
    ...(task.project ? { changed, passed: task.expected.filter(id => actual.includes(id)) } : {}),
    solved: !error && metrics.match && metrics.protocol };
}
