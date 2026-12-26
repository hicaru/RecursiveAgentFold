import { scoreItems } from '../util/score-items.js';
import { isDeepStrictEqual } from 'node:util';
import { costOf, type TokenPrice } from '../pricing.js';
import type { PiCase } from './tasks.js';

export const roles = Object.freeze(['root', 'branch', 'reader'] as const);

export interface Tier {
  readonly model: string;
  readonly price?: TokenPrice;
}

interface Delta {
  readonly index?: number;
  readonly function?: { readonly name?: string; readonly arguments?: string };
}
interface Chunk {
  readonly error?: unknown;
  readonly choices?: readonly { readonly delta?: { readonly tool_calls?: readonly Delta[] } }[];
  readonly usage?: {
    readonly prompt_tokens?: number;
    readonly completion_tokens?: number;
    readonly prompt_tokens_details?: { readonly cached_tokens?: number };
    readonly cache_read_input_tokens?: number;
  };
}

/** Keep tool arguments in memory only. Join streamed fragments before comparing calls. */
export class Completion {
  constructor(
    readonly role: typeof roles[number], readonly tier: Tier,
    readonly retained?: number, readonly inputFiles: readonly string[] = [],
  ) {}

  private readonly pending = new Map<number, { name: string; parts: string[] }>();
  private usage?: Chunk['usage'];

  accept(line: string): void {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    const chunk = JSON.parse(data) as Chunk;
    if (chunk.error) throw new Error('stream-error');
    if (chunk.usage) this.usage = chunk.usage;
    for (const delta of chunk.choices?.[0]?.delta?.tool_calls ?? []) {
      const index = delta.index ?? 0;
      const call = this.pending.get(index) ?? { name: '', parts: [] };
      if (delta.function?.name) call.name = delta.function.name;
      if (delta.function?.arguments) call.parts.push(delta.function.arguments);
      this.pending.set(index, call);
    }
  }

  result() {
    const usage = this.usage;
    const count = (n?: number) => n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
    const input = count(usage?.prompt_tokens);
    const cached = count(usage?.prompt_tokens_details?.cached_tokens ?? usage?.cache_read_input_tokens);
    const calls = Array.from(this.pending.values(), call => {
      const raw = call.parts.join('');
      let args: unknown;
      try { args = JSON.parse(raw); } catch { args = raw; }
      return { name: call.name, args };
    });
    return { role: this.role, tier: this.tier, inputFiles: this.inputFiles, retained: this.retained, calls, input, output: count(usage?.completion_tokens),
      cached: input !== undefined && cached !== undefined && cached <= input ? cached : undefined };
  }
}

export interface RunInfo {
  readonly done: boolean;
  readonly folds: number;
  readonly deepFolds: number;
  readonly summaries: number;
  readonly jobs: readonly { readonly id?: string; readonly parent?: string; readonly type: string; readonly status: string }[];
}

function routed(task: PiCase, info: RunInfo | undefined, calls: readonly Completion[]): boolean | null {
  const expected = task.delegation;
  if (!info || !expected) return null;
  const workers = info.jobs.filter(job => job.type === expected.type && job.status === 'done');
  if (workers.length !== expected.count) return false;
  if (!expected.readerFiles) return info.jobs.length === expected.count;
  const readers = calls.filter(call => call.role === 'reader');
  const files = new Set(readers.flatMap(call => call.inputFiles));
  return info.jobs.length === 2 * expected.count && readers.length === expected.count &&
    readers.every(call => call.inputFiles.length === 1) &&
    files.size === expected.count && expected.readerFiles.every(file => files.has(file)) &&
    calls.filter(call => call.role === 'branch').length >= expected.count &&
    workers.every(worker => worker.parent === 'root' && worker.id &&
      info.jobs.some(job => job.parent === worker.id && job.type === 'llm' && job.status === 'done'));
}

export function measure(requests: readonly Completion[], task: PiCase, actual: readonly string[], info?: RunInfo) {
  const results = requests.map(request => request.result());
  const calls = results.flatMap(result => result.calls);
  const repeats = calls.filter((call, i) => calls.findIndex(other => isDeepStrictEqual(call, other)) < i).length;
  const complete = results.length > 0 && results.every(r => r.input !== undefined && r.output !== undefined);
  const promptTokens = results.reduce((sum, r) => sum + (r.input ?? 0), 0);
  const completionTokens = results.reduce((sum, r) => sum + (r.output ?? 0), 0);
  const cachedTokens = results.reduce((sum, r) => sum + (r.cached ?? 0), 0);
  const cacheKnown = complete && results.every(r => r.cached !== undefined);
  const usage = results.map(({ role, input, output, cached, tier, inputFiles }) => {
    const rates = tier.price;
    const usd = rates && input !== undefined && output !== undefined && (cached !== undefined || rates.input === rates.cached)
      ? costOf(rates, { promptTokens: input, cachedTokens: cached ?? 0, completionTokens: output }) : null;
    return { role, model: tier.model, input, output, cached, usd, ...(inputFiles.length ? { inputFiles } : {}) };
  });
  const findings = task.unordered ? scoreItems(task.expected, actual) : undefined;
  const correct = task.expected.filter((value, i) => value === actual[i]).length;
  const readBatches = results.map(result => result.calls.filter(call => call.name === 'read')).filter(batch => batch.length);
  const protocol = !task.reads || (readBatches.length === task.reads.length && calls.length === task.reads.length + 1 && calls.at(-1)?.name === 'write' &&
    readBatches.every((batch, i) => {
      const args = batch[0]?.args;
      if (batch.length !== 1 || !args || typeof args !== 'object' || !('path' in args) || typeof args.path !== 'string') return false;
      return args.path.split('/').at(-1) === task.reads?.[i];
    }));
  const write = results.find(r => r.role === 'root' && r.calls.some(c => c.name === 'write'));
  return {
    usage,
    ...(findings ? { findings } : {}),
    match: findings ? findings.missed === 0 && findings.extra === 0 : correct === task.expected.length && actual.length === correct, protocol,
    requests: requests.length, tools: calls.map(call => call.name), repeats,
    promptTokens: complete ? promptTokens : null, completionTokens: complete ? completionTokens : null,
    cachedTokens: cacheKnown ? cachedTokens : null,
    usd: complete && usage.every(call => call.usd !== null) ? usage.reduce((sum, call) => sum + (call.usd ?? 0), 0) : null,
    folds: info?.folds ?? 0, deepFolds: info?.deepFolds ?? 0, summaries: info?.summaries ?? 0,
    jobs: info?.jobs ?? [], routed: routed(task, info, requests),
    recalled: task.reads ? correct : null, facts: task.reads?.length ?? null,
    retained: protocol && task.reads && info?.folds ? write?.retained ?? null : null,
  };
}

export interface Row extends ReturnType<typeof measure> {
  readonly outcomes: readonly { readonly name: string; readonly ok: boolean }[];
  readonly peakWorkers?: number;
  readonly changed?: readonly string[];
  readonly passed?: readonly string[];
  readonly arm: 'pi' | 'raf' | 'subagents' | 'tiers';
  readonly seed: number;
  readonly task: string;
  readonly elapsedMs: number;
  readonly error?: string;
  readonly solved: boolean;
}

export function aggregate(rows: readonly Row[]) {
  const solved = rows.filter(row => row.solved).length;
  const sum = (fn: (row: Row) => number) => rows.reduce((total, row) => total + fn(row), 0);
  const prompts = sum(r => r.promptTokens ?? 0);
  const tokens = rows.every(r => r.promptTokens !== null && r.completionTokens !== null)
    ? prompts + sum(r => r.completionTokens ?? 0) : null;
  const toolCalls = sum(r => r.tools.length);
  const repeats = sum(r => r.repeats);
  const usd = rows.every(r => r.usd !== null) ? sum(r => r.usd ?? 0) : null;
  const routed = rows.filter(r => r.routed !== null);
  const retained = rows.filter(r => r.retained !== null && r.facts && r.facts > 1);
  const retainedFacts = retained.reduce((n, r) => n + (r.retained ?? 0), 0);
  const earlierFacts = retained.reduce((n, r) => n + (r.facts ?? 1) - 1, 0);
  const facts = sum(r => r.facts ?? 0);
  const calls = rows.flatMap(r => r.usage);
  const byRole = (role: typeof roles[number]) => {
    const subset = calls.filter(call => call.role === role);
    const peak = subset.length && subset.every(call => call.input !== undefined)
      ? subset.reduce((max, call) => Math.max(max, call.input ?? 0), 0) : null;
    return { peak, requests: subset.length, usd: subset.every(call => call.usd !== null)
      ? subset.reduce((total, call) => total + (call.usd ?? 0), 0) : null };
  };
  const root = byRole('root');
  const branch = byRole('branch');
  const reader = byRole('reader');
  return {
    total: rows.length, solved, successRate: rows.length ? solved / rows.length : null, errors: rows.filter(r => r.error).length,
    ...(rows.some(r => r.findings) ? { hits: sum(r => r.findings?.hits ?? 0), missed: sum(r => r.findings?.missed ?? 0),
      falsePositives: sum(r => r.findings?.extra ?? 0) } : {}),
    matches: rows.filter(r => r.match).length, timeouts: rows.filter(r => r.error === 'timeout').length,
    requests: sum(r => r.requests),
    rootRequests: root.requests, branchRequests: branch.requests, readerRequests: reader.requests,
    peakWorkers: rows.reduce((peak, row) => Math.max(peak, row.peakWorkers ?? 0), 0),
    peakRootInput: root.peak, peakBranchInput: branch.peak,
    rootUsd: root.usd, branchUsd: branch.usd, readerUsd: reader.usd,
    rootResults: sum(r => r.outcomes.length), rootToolErrors: sum(r => r.outcomes.filter(tool => !tool.ok).length),
    toolCalls, repeats, repeatRate: toolCalls ? repeats / toolCalls : null,
    tokens, tokensPerSolved: tokens !== null && solved ? tokens / solved : null,
    usd, usdPerSolved: usd !== null && solved ? usd / solved : null,
    cacheHit: prompts && rows.every(r => r.cachedTokens !== null) ? sum(r => r.cachedTokens ?? 0) / prompts : null,
    seconds: sum(r => r.elapsedMs) / 1000, folds: sum(r => r.folds), deepFolds: sum(r => r.deepFolds),
    solvedAndRouted: routed.length ? routed.filter(r => r.routed && r.solved).length : null,
    routing: routed.length ? routed.filter(r => r.routed).length / routed.length : null,
    retention: earlierFacts ? retainedFacts / earlierFacts : null, retentionSamples: retained.length,
    recall: facts ? sum(r => r.recalled ?? 0) / facts : null,
  };
}
