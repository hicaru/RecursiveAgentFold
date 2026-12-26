import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { repoRoot } from '../src/config.js';
import { applyEdits, projectCase } from '../src/pi-ab/project.js';
import { runArm } from '../src/pi-ab/host.js';
import { aggregate, Completion, measure, type Row, type RunInfo } from '../src/pi-ab/metrics.js';
import { runPiComparison } from '../src/pi-ab/run.js';
import { cases, type PiCase } from '../src/pi-ab/tasks.js';

const task = (id: string): PiCase => {
  const item = cases(42, id).find(c => c.id === id);
  if (!item) throw new Error('Missing fixture');
  return item;
};
const price = Object.freeze({ input: 1, cached: 0.1, output: 5 });
const tier = Object.freeze({ model: 'test', price });
const usage = Object.freeze({ prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 50 } });
const info: RunInfo = Object.freeze({ done: true, folds: 8, deepFolds: 0, summaries: 7, jobs: [] });

function emit(c: Completion, index: number, name: string, args: string): void {
  const delta = { tool_calls: [{ index, function: { name, arguments: args } }] };
  c.accept(`data: ${JSON.stringify({ choices: [{ delta }] })}`);
}

function response(model: string, tool?: { readonly name: string; readonly args: object }, cancel?: () => void) {
  const call = tool && { id: 'call_1', index: 0, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.args) } };
  const delta = { role: 'assistant', ...(call ? { tool_calls: [call] } : { content: 'Done.' }) };
  const chunk = { model, id: 'test', object: 'chat.completion.chunk', created: 1, usage,
    choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }] };
  const data = new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(data.subarray(0, 25));
      controller.enqueue(data.subarray(25));
    },
    cancel,
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
}

describe('pi A/B benchmark', () => {
  it('requires one exact match for each fixture edit and rejects paths as fixture names', () => {
    expect(() => projectCase('../other')).toThrow('fixture name');
    const files = { file: 'first second second' };
    expect(() => applyEdits(files, [['other', 'first', 'new']])).toThrow('original span');
    expect(() => applyEdits(files, [['file', 'second', 'new']])).toThrow('original span');
    applyEdits(files, [['file', 'first', '$&']]);
    expect(files.file).toBe('$& second second');
  });

  it.runIf(process.platform === 'darwin' && existsSync(join(repoRoot(), '.cache/three-r170/.git')))(
    'validates the clean project and its mutations with the hidden checks', async () => {
      const config = { model: 'test', endpoint: 'https://example.invalid/v1/chat/completions', timeoutMs: 15000, maxCalls: 1 };
      vi.stubGlobal('fetch', async () => response(config.model));
      try {
        const clean = projectCase('three-r170', true);
        const broken = projectCase('three-r170');
        expect(Object.keys(clean.files)).toHaveLength(908);
        const verify = async (input: PiCase, failed: readonly string[]) => {
          const result = await runArm('pi', 42, input, config, 'test-key');
          expect(result.error).toBeUndefined();
          expect(result.changed).toEqual([]);
          expect(result.passed).toEqual(input.expected.filter(id => !failed.includes(id)));
          expect(result.solved).toBe(failed.length === 0);
        };
        await verify(clean, []);
        await verify(broken, broken.expected);
        const failures: Readonly<Record<string, readonly string[]>> = Object.freeze({
          'src/cameras/OrthographicCamera.js': ['orthographic'],
          'src/cameras/PerspectiveCamera.js': ['perspective', 'tiled-bounds'],
          'src/extras/core/Curve.js': ['spacing'],
          'src/extras/core/CurvePath.js': ['refresh'],
          'src/loaders/ObjectLoader.js': ['wrap', 'loaded-uv'],
          'src/math/Matrix3.js': ['pivot', 'loaded-uv'],
          'src/math/Box3.js': ['world', 'tiled-bounds'],
          'src/math/Matrix4.js': ['radius'],
        });
        const edits = Object.entries(broken.files).filter(([path, text]) => clean.files[path] !== text);
        expect(edits).toHaveLength(8);
        for (const [path, text] of edits) {
          const failed = failures[path];
          if (!failed) throw new Error(`Unexpected mutation in ${path}`);
          await verify({ ...clean, files: { ...clean.files, [path]: text } }, failed);
        }
      } finally {
        vi.unstubAllGlobals();
      }
    }, 45000,
  );

  it('generates identical inputs per pair and different data for the next pair', () => {
    expect(cases(42)).toEqual(cases(42));
    expect(cases(42)).not.toEqual(cases(43));
    expect(task('delegate').files).toEqual(task('ledger').files);
    expect(task('delegate').expected).toEqual(task('ledger').expected);
    expect(task('delegate').prompt).toContain('subagents');
    for (const id of ['recall', 'deep']) {
      const t = task(id);
      expect(t.reads).toHaveLength(id === 'deep' ? 18 : 8);
      t.reads?.forEach((file, i) => expect(t.files[file]).toContain(`reference ${t.expected[i]}`));
    }
    for (const check of task('repair').checks ?? []) {
      const rows = JSON.parse(check.input) as { readonly status: string; readonly value: number }[];
      expect(rows.filter(row => row.status === 'paid').reduce((sum, row) => sum + row.value, 0)).toBe(Number(check.expected));
    }
  });

  it('joins interleaved calls and compares parsed arguments, not JSON property order', () => {
    const request = new Completion('root', tier);
    emit(request, 0, 'read', '{"path":');
    emit(request, 1, 'read', '{"limit":2,"path":"x"}');
    emit(request, 0, '', '"x","limit":2}');
    request.accept('data: [DONE]');
    const metrics = measure([request], task('route'), [], info);
    expect(metrics).toMatchObject({ tools: ['read', 'read'], repeats: 1, usd: null, promptTokens: null, cachedTokens: null });
  });

  it('charges all roles and failed attempts to the solved tasks', () => {
    const calls = [new Completion('root', tier), new Completion('branch', tier), new Completion('reader', tier)];
    for (const call of calls) call.accept(`data: ${JSON.stringify({ usage })}`);
    const t = task('route');
    const row: Row = { outcomes: [], ...measure(calls, t, t.expected, info), arm: 'raf', seed: 1, task: t.id, elapsedMs: 500, solved: true };
    expect(row).toMatchObject({ match: true, routed: false });
    const stats = aggregate([row, { ...row, seed: 2, solved: false, error: 'timeout' }]);
    expect(stats).toMatchObject({ successRate: 0.5, cacheHit: 0.5, seconds: 1, errors: 1, tokensPerSolved: 660,
      peakRootInput: 100, peakBranchInput: 100, rootRequests: 2, branchRequests: 2, readerRequests: 2, requests: 6 });
    expect(stats.usdPerSolved).toBeCloseTo(0.00063, 8);
    expect(aggregate([{ ...row, solved: false }]).usdPerSolved).toBeNull();
    const missing = new Completion('reader', tier);
    missing.accept('data: {"usage":{"prompt_tokens":10,"completion_tokens":2}}');
    expect(measure([missing], t, [], info)).toMatchObject({ cachedTokens: null, usd: null, promptTokens: 10 });
    expect(aggregate([row, { ...row, ...measure([new Completion('root', tier)], t, []) }])).toMatchObject({ tokens: null, cacheHit: null, usd: null });
  });

  it('prices each request separately and leaves unknown costs unavailable', () => {
    const calls = [new Completion('root', tier),
      new Completion('branch', { model: 'worker', price: { input: 0.5, output: 1, cached: 0.1 } }),
      new Completion('reader', { model: 'small', price: { input: 0.2, output: 0.4, cached: 0.02 } })];
    const unknown = new Completion('reader', { model: 'unpriced' });
    for (const c of [...calls, unknown]) c.accept(`data: ${JSON.stringify({ usage })}`);
    const t = task('pipeline');
    const metrics = measure(calls, t, t.expected, info);
    expect(metrics.usage.map(c => c.model)).toEqual(['test', 'worker', 'small']);
    expect(metrics.usd).toBeCloseTo((105 + 40 + 15) / 1e6, 10);
    expect(measure([...calls, unknown], t, [], info).usd).toBeNull();
  });

  it('requires one full reader input per worker and checks the parent IDs', () => {
    const t = task('pipeline');
    const jobs = ['a1', 'a2'].flatMap((id, i) => [
      { id, parent: 'root', type: 'subagent', status: 'done' },
      { id: `a${i + 3}`, parent: id, type: 'llm', status: 'done' },
    ]);
    const reader = (file: string) => new Completion('reader', tier, undefined, [file]);
    const calls = [new Completion('root', tier), new Completion('branch', tier), new Completion('branch', tier),
      reader('left.txt'), reader('right.txt')];
    expect(measure(calls, t, [], { ...info, jobs })).toMatchObject({ match: false, routed: true });
    const wrongParent = jobs.map(job => job.type === 'llm' ? { ...job, parent: 'root' } : job);
    expect(measure(calls, t, t.expected, { ...info, jobs: wrongParent }).routed).toBe(false);
    calls[4] = reader('left.txt');
    expect(measure(calls, t, t.expected, { ...info, jobs }).routed).toBe(false);
  });

  it('scores routing by completed tasks and not by the answer', () => {
    const t = task('ledger');
    const job = { type: 'subagent', status: 'done' };
    expect(measure([], t, [], { ...info, jobs: [job, job] })).toMatchObject({ match: false, routed: true });
    expect(measure([], t, t.expected, { ...info, jobs: [job, { ...job, status: 'failed' }] })).toMatchObject({ match: true, routed: false });
    expect(measure([], t, t.expected).routed).toBeNull();
  });

  it('separates the read procedure, pre-write retention and recall', () => {
    const t = task('recall');
    const reads = (t.reads ?? []).map(path => {
      const call = new Completion('root', tier);
      emit(call, 0, 'read', JSON.stringify({ path }));
      return call;
    });
    const write = new Completion('root', tier, 6);
    emit(write, 0, 'write', '{"path":"result.txt"}');
    const metrics = measure([...reads, write], t, t.expected, info);
    expect(metrics).toMatchObject({ protocol: true, match: true, recalled: 8, retained: 6 });
    const row: Row = { outcomes: [], ...metrics, task: t.id, arm: 'raf', seed: 42, elapsedMs: 100, solved: true };
    expect(aggregate([row])).toMatchObject({ recall: 1, retention: 6 / 7 });
    expect(measure([...reads.reverse(), write], t, t.expected, info)).toMatchObject({ protocol: false, retained: null, match: true });
  });

  it.runIf(process.platform === 'darwin')('counts overlapping worker requests, not the number of jobs', async () => {
    const t = task('ledger');
    const config = Object.freeze({ model: 'root', branch: tier, endpoint: 'https://example.invalid/v1/chat/completions', timeoutMs: 10000, maxCalls: 4 });
    let started = false;
    let workers = 0;
    let release = () => {};
    const both = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const { model } = JSON.parse(String(init.body)) as { readonly model: string };
      if (model === tier.model) {
        if (++workers === 2) release();
        await both;
      } else if (!started) {
        started = true;
        const command = `subagents -p left; subagents -p right; subagents -w; echo '${t.expected.join(' ')}' > result.txt`;
        return response(model, { name: 'bash', args: { command } });
      }
      return response(model);
    });
    try {
      const row = await runArm('subagents', 42, t, config, 'test-key');
      expect(row).toMatchObject({ solved: true, routed: true, peakWorkers: 2 });
      expect(aggregate([row]).peakWorkers).toBe(2);
    } finally {
      release();
      vi.unstubAllGlobals();
    }
  }, 15000);

  it.runIf(process.platform === 'darwin')('routes real pi worker and reader calls to the configured model IDs', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'pi-tiers-test-'));
    const t = task('pipeline');
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const { model, messages } = JSON.parse(String(init.body)) as {
        readonly model: string; readonly messages: readonly { readonly role: string; readonly content: string | readonly { readonly text: string }[] }[];
      };
      const input = messages.find(m => m.role === 'user')?.content;
      const user = typeof input === 'string' ? input : input?.[0]?.text;
      if (!user || messages.some(m => m.role === 'tool')) return response(model);
      if (user.startsWith('handle ')) {
        const side = user.split(' ')[1];
        return response(model, { name: 'bash', args: { command: `cat ${side}.txt | subagents -t llm -p extract -w` } });
      }
      if (!user.includes('five space-separated')) return response(model);
      const run = JSON.stringify(messages[0]?.content).includes('subagents')
        ? "subagents -p 'handle left' -w; subagents -p 'handle right' -w; " : '';
      return response(model, { name: 'bash', args: { command: `${run}echo '${t.expected.join(' ')}' > result.txt` } });
    });
    vi.stubEnv('RAF_ROOT_API_KEY', 'test-key');
    for (const [prefix, rate] of [['RAF_PRICE', '3'], ['RAF_BRANCH_PRICE', '2'], ['RAF_QUERY_PRICE', '1']] as const) {
      for (const kind of ['INPUT', 'CACHED', 'OUTPUT']) vi.stubEnv(`${prefix}_${kind}`, rate);
    }
    try {
      await runPiComparison({ outDir, against: 'tiers', model: 'large', branch: 'medium', reader: 'small',
        seed: 42, repeats: 1, maxCalls: 10, timeoutMs: 15000, only: 'pipeline', baseUrl: 'https://example.invalid/v1' });
      const rows = readFileSync(join(outDir, 'results.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Row);
      expect(rows.map(r => r.arm)).toEqual(['pi', 'subagents', 'tiers']);
      expect(rows.map(r => r.routed)).toEqual([null, true, true]);
      expect(rows.map(r => r.peakWorkers)).toEqual([0, 1, 1]);
      expect(rows.every(row => row.solved)).toBe(true);
      expect(rows[1]?.usage.every(call => call.model === 'large')).toBe(true);
      expect(rows[2]?.usage.map(call => call.model)).toEqual(['large', 'medium', 'small', 'medium', 'medium', 'small', 'medium', 'large']);
      expect(rows[2]?.usd).toBeCloseTo(110 * (2 * 3 + 4 * 2 + 2) / 1e6, 10);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 50000);

  it.runIf(process.platform === 'darwin').each(['raf', 'subagents'])('compares real pi with %s without a provider key', async against => {
    const outDir = mkdtempSync(join(tmpdir(), 'pi-ab-test-'));
    const canceled = vi.fn();
    const config = { model: 'test', endpoint: 'https://example.invalid/v1/chat/completions', timeoutMs: 15000, maxCalls: 2, price };
    const fake = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { readonly messages: readonly { readonly role: string }[] };
      const done = body.messages.some(m => m.role === 'tool');
      const args = { path: 'result.txt', content: task('route').expected.join(' ') };
      return response(config.model, done ? undefined : { name: 'write', args }, canceled);
    });
    vi.stubGlobal('fetch', fake);
    vi.stubEnv('RAF_ROOT_API_KEY', 'test-key');
    try {
      await runPiComparison({ ...config, against, baseUrl: 'https://example.invalid/v1', seed: 42, repeats: 2, only: 'route', outDir });
      const raw = readFileSync(join(outDir, 'results.jsonl'), 'utf8');
      const rows = raw.trim().split('\n').map(line => JSON.parse(line) as Row);
      expect(rows.map(r => r.arm)).toEqual(['pi', against, against, 'pi']);
      for (const row of rows) {
        expect(row).toMatchObject({ solved: row.seed === 42, requests: 2, outcomes: [{ name: 'write', ok: true }],
          promptTokens: 200, routed: row.arm === against ? false : null });
      }
      expect(raw).not.toContain('test-key');
      expect(readFileSync(join(outDir, 'config.json'), 'utf8')).not.toContain('test-key');
      expect(JSON.parse(readFileSync(join(outDir, 'summary.json'), 'utf8'))).toMatchObject({
        paired: { both: 1, piOnly: 0, [`${against}Only`]: 0, neither: 1 },
      });
      const limited = await runArm('pi', 42, task('route'), { ...config, maxCalls: 1 }, 'test-key');
      expect(limited).toMatchObject({ error: 'call-limit', solved: false, requests: 1, match: true });
      expect(fake).toHaveBeenCalledTimes(9);
      expect(canceled).toHaveBeenCalledTimes(9);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 50000);
});
