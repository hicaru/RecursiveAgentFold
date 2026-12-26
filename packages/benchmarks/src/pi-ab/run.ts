import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { envPrice } from '../pricing.js';
import { aggregate, type Row } from './metrics.js';
import { hostInfo, runArm, type Settings } from './host.js';
import { projectCase } from './project.js';
import { cases } from './tasks.js';

interface Options {
  readonly fixture?: string;
  readonly against?: string;
  readonly model?: string;
  readonly branch?: string;
  readonly reader?: string;
  readonly baseUrl?: string;
  readonly outDir: string;
  readonly seed: number;
  readonly repeats: number;
  readonly maxCalls: number;
  readonly timeoutMs: number;
  readonly only?: string;
}

type Arm = Row['arm'];

function report(rows: readonly Row[], dir: string, arms: readonly Arm[]): void {
  const groups = arms.map(arm => rows.filter(row => row.arm === arm));
  const summaries = groups.map(aggregate);
  const stats: Record<string, unknown> = Object.fromEntries(arms.map((arm, i) => [arm, summaries[i]]));
  const text = [`# ${arms.join(' vs ')}`, '', `| Metric | ${arms.join(' | ')} |`, `|---|${'---:|'.repeat(arms.length)}`];
  const display = (n: number | null) => n === null ? 'n/a' : Number(n.toFixed(6));
  for (const key of Object.keys(summaries[0] ?? {}) as (keyof ReturnType<typeof aggregate>)[]) {
    text.push(`| ${key} | ${summaries.map(summary => display(summary[key] ?? null)).join(' | ')} |`);
  }
  for (const [index, arm] of arms.entries()) {
    if (index === 0) continue;
    const candidate = groups[index] ?? [];
    const counts = { both: 0, piOnly: 0, otherOnly: 0, neither: 0 };
    for (const [i, row] of candidate.entries()) {
      const pi = groups[0]?.[i];
      if (!pi || pi.seed !== row.seed || pi.task !== row.task) throw new Error('Mismatched comparison group.');
      if (pi.solved === row.solved) counts[pi.solved ? 'both' : 'neither']++;
      else counts[pi.solved ? 'piOnly' : 'otherOnly']++;
    }
    const result = { both: counts.both, piOnly: counts.piOnly, [`${arm}Only`]: counts.otherOnly, neither: counts.neither };
    stats[arms.length === 2 ? 'paired' : `${arm}VsPi`] = result;
    text.push('', `pi vs ${arm}: both ${counts.both}. Only pi: ${counts.piOnly}. Only ${arm}: ${counts.otherOnly}. Neither: ${counts.neither}.`);
  }
  text.push('', '| Seed | Task | Arm | Result | Requests | Input | Cached | Output | Seconds |', '|---|---|---|---|---:|---:|---:|---:|---:|');
  for (const r of rows) {
    const status = r.error ?? (r.solved ? 'pass' : r.protocol ? 'wrong result' : 'wrong protocol');
    text.push(`| ${r.seed} | ${r.task} | ${r.arm} | ${status} | ${r.requests} | ${display(r.promptTokens)} | ${display(r.cachedTokens)} | ${display(r.completionTokens)} | ${r.elapsedMs / 1000} |`);
  }
  writeFileSync(join(dir, 'summary.md'), text.join('\n') + '\n');
  writeFileSync(join(dir, 'summary.json'), JSON.stringify(stats, null, 2));
}

export async function runPiComparison(opts: Options): Promise<void> {
  if (process.platform !== 'darwin') throw new Error('The pi benchmark requires macOS sandbox-exec.');
  const against = opts.against ?? 'raf';
  if (against !== 'raf' && against !== 'subagents' && against !== 'tiers') throw new Error('Use --against raf, subagents or tiers.');
  const arms: readonly Arm[] = against === 'tiers' ? ['pi', 'subagents', 'tiers'] : ['pi', against];
  if (against !== 'tiers' && (opts.branch || opts.reader)) throw new Error('Use --against tiers to set worker models.');
  const key = process.env.RAF_ROOT_API_KEY;
  const model = opts.model ?? process.env.RAF_ROOT_MODEL;
  const base = opts.baseUrl ?? process.env.RAF_ROOT_BASE_URL;
  if (!key || !base || !model) throw new Error('Set RAF_ROOT_API_KEY, RAF_ROOT_BASE_URL and RAF_ROOT_MODEL.');
  const url = URL.parse(`${base.replace(/\/$/, '')}/chat/completions`);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Use an HTTPS provider URL without credentials or query parameters.');
  for (const value of [opts.maxCalls, opts.timeoutMs, opts.repeats]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error('Use positive integer limits.');
  }
  if (opts.timeoutMs > 2_147_483_647) throw new Error('Timeout exceeds the Node timer range.');
  if (!Number.isSafeInteger(opts.seed + opts.repeats - 1) || !Number.isSafeInteger(opts.seed)) throw new Error('Use an integer seed.');
  const price = envPrice();
  const config: Settings = Object.freeze({ model, endpoint: url.href, price, maxCalls: opts.maxCalls, timeoutMs: opts.timeoutMs });
  let tiers: Settings = config;
  if (against === 'tiers') {
    const branch = opts.branch ?? process.env.RAF_BRANCH_MODEL;
    const reader = opts.reader ?? process.env.RAF_QUERY_MODEL;
    if (!branch || !reader) throw new Error('Set --branch-model and --query-model for tiers.');
    const workerPrice = branch === model ? price : envPrice('RAF_BRANCH_PRICE');
    const readerPrice = reader === model ? price : reader === branch ? workerPrice : envPrice('RAF_QUERY_PRICE');
    tiers = Object.freeze({ ...config, branch: { model: branch, price: workerPrice }, reader: { model: reader, price: readerPrice } });
  }
  for (const rate of [price, tiers.branch?.price, tiers.reader?.price]) {
    if (rate && Object.values(rate).some(n => !Number.isFinite(n) || n < 0)) throw new Error('Invalid token prices.');
  }
  if (opts.fixture && opts.only) throw new Error('Select a fixture or a generated task, not both.');
  const project = opts.fixture ? projectCase(opts.fixture) : undefined;
  const tasks = (seed: number) => project ? [project] : cases(seed, opts.only).filter(task => !opts.only || task.id === opts.only);
  const selected = tasks(opts.seed).map(task => task.id);
  if (!selected.length) throw new Error('Unknown pi task.');
  const dir = opts.outDir;
  mkdirSync(dir, { recursive: true });
  if (readdirSync(dir).length) throw new Error('Choose an empty output directory.');
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...tiers, against, arms, commit: project?.project?.commit, host: hostInfo(), seed: opts.seed, repeats: opts.repeats, selected }, null, 2), { flag: 'wx' });
  const rows: Row[] = [];
  console.log(`Output: ${dir}`);
  for (let i = 0; i < opts.repeats; i++) {
    const seed = opts.seed + i;
    for (const [index, task] of tasks(seed).entries()) {
      const first = (i + index) % arms.length;
      const order = [...arms.slice(first), ...arms.slice(0, first)];
      for (const arm of order) {
        const result = await runArm(arm, seed, task, arm === 'tiers' ? tiers : config, key);
        appendFileSync(join(dir, 'results.jsonl'), `${JSON.stringify(result)}\n`);
        rows.push(result);
        console.log(seed, task.id, arm, result.error ?? (result.solved ? 'pass' : 'fail'), result.requests, 'requests');
      }
      report(rows, dir, arms);
    }
  }
}
