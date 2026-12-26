import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_DOCUMENT_TOOL_OPTIONS, DEFAULT_MAX_OBSERVATION_TOKENS } from '@raf/engine';
import { runPiComparison } from './pi-ab/run.js';
import { compareRuns } from './compare.js';
import { createModels, loadEnv, repoRoot } from './config.js';
import { buildCodeGraphTasks } from './codegraph/codegraph.js';
import { fetchLongBenchV2 } from './longbench/dataset.js';
import { buildLongBenchTasks } from './longbench/tasks.js';
import { buildNeedleTasks } from './needle/needle.js';
import { fetchOolong } from './oolong/dataset.js';
import { buildOolongTasks } from './oolong/tasks.js';
import { createMockModels } from './mock.js';
import { promptCheck } from './prompt-check.js';
import { priceFor } from './pricing.js';
import { runTasks, summarize, writeSummary, type BenchTask, type Method } from './runner.js';
import { buildMrcrTasks } from './mrcr/mrcr.js';
import { buildRulerTasks } from './ruler/ruler.js';
import { fetchLongBenchPro } from './longbench-pro/dataset.js';
import { buildLongBenchProTasks } from './longbench-pro/tasks.js';

const HELP = `Recursive AgentFold benchmarks

Usage: pnpm bench <command> [options]

Commands:
  pi-ab                          Compare native pi and pi + RAF (macOS, live calls)
  models                         List models exposed by the configured endpoint
  prompt-check                   Live check of the Chinese prompts: per-tool probes, folding, reader, e2e
  compare <oldDir> <newDir>      Compare two result dirs by task id (score, steps, format, tokens)
  fetch-oolong                   Download + cache OOLONG-synth rows (HTTP range reads)
  oolong                         Run OOLONG-synth (trec_coarse@131K etc.)
  needle                         Run the synthetic mega-context needle/count benchmark
  codegraph                      Run the multi-document codebase & diamond-dependency benchmark
  ruler                          Run RULER-style synthetic long-context suite (11 subtasks)
  mrcr                           Run MRCR-style multi-round co-reference benchmark (item F1)
  fetch-longbench-pro            Download + cache LongBench-Pro rows from HuggingFace
  longbench-pro                  Run LongBench-Pro real-world long-context QA
  longbench                      Run LongBench-v2 multi-document & codebase QA
Common options:
  --method raf|dsh|agentfold|direct  (default raf)  raf = AgentFold + llm_query + branch,
                                 dsh = RAF through @raf/dsh-plugin host & tool pipeline,
                                 agentfold = plain AgentFold with grep/read, direct = single call
  --root-model <id>              override RAF_ROOT_MODEL
  --branch-model <id>            override RAF_BRANCH_MODEL (default: root model)
  --query-model <id>             override RAF_QUERY_MODEL
  --query-base-url <url>         override RAF_QUERY_BASE_URL
  --max-chunk-tokens <n>         cap llm_query chunk size
  --query-concurrency <n>        parallel llm_query chunk calls
  --max-steps <n>                root step budget (default 30)
  --max-depth <n>                branch recursion depth (default 1)
  --concurrency <n>              parallel task groups (default 1)
  --limit <n> --offset <n>       task slice
  --out <dir>                    results directory (default results/<timestamp>-<bench>-<method>)
  --mock                         offline scripted models (harness dry-run, scores meaningless)
  --no-share-memo                do not share the llm_query memo across questions of one context
  --only <name>                  prompt-check only: a tool name, folding, reader or e2e
  --system-extra <text>          append text to the agent system prompt (static, for A/B)

pi-ab:
  --against raf|subagents|tiers             Full RAF (default), Bash workers or three arms
  --branch-model <id> --query-model <id>   Worker and one-shot model IDs for tiers
  --root-model <id> --root-base-url <url>   Use RAF_ROOT_API_KEY
  --only ledger|route|recall|repair          Run one pair per seed
  --only deep|delegate|pipeline              Run an optional diagnostic
  --fixture <name>                          Repair a pinned local project
  --only inspect|audit                       Review one file or the full project
  --seed 42 --repeats 1 --max-calls 24 --timeout-ms 180000

oolong / fetch-oolong:
  --dataset <name>               default trec_coarse
  --context-len <n>              default 131072
  --split test|validation        default: validation for trec_coarse/spam, else test
  --windows <n>                  only the first n context windows
  --no-hint                      do not prepend the dataset description

needle:
  --tools a,b,c                  override tool set (llm_query,branch,grep,tally,read,calculator);
                                 default: raf = all, agentfold (vanilla) = grep,read,calculator
  --resume                       with --out: skip tasks already in results.jsonl (re-runs errors)

needle:
  --tokens <n>                   haystack size (default 200000)
  --tasks <n>                    number of questions (default 4)
  --seed <n>

codegraph:
  --tokens <n>                   total codebase size across 8 modules (default 120000)
  --tasks <n>                    number of questions (default 6)
  --hops <n>                     dependency chain hops 1..3 (default 3)

ruler:
  --tokens <n>                   haystack size (default 131072)
  --tasks <n>                    tasks per subtask (default 1 → 11 tasks)
  --subtasks a,b,c               subset of the 11 RULER subtasks (default all)
mrcr:
  --tokens <n>                   context size (default 131072)
  --tasks <n>                    number of questions (default 6)
longbench-pro / fetch-longbench-pro:
  --domain <name>                domain filter (default: all)
  --length short|medium|long     optional length filter
longbench / fetch-longbench:
  --domain <name>                domain filter (default: Code Repository Understanding + Multi-Document QA)
  --difficulty easy|hard         optional difficulty filter
  --length short|medium|long     optional context length filter
compare:
  pnpm bench compare <oldDir> <newDir>   join by task id; report common non-filtered
`;

function opt<T>(v: unknown, f: (s: string) => T): T | undefined {
  return v === undefined ? undefined : f(String(v));
}

async function main() {
  loadEnv();
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      method: { type: 'string', default: 'raf' },
      against: { type: 'string' },
      fixture: { type: 'string' },
      repeats: { type: 'string', default: '1' },
      'max-calls': { type: 'string', default: '24' },
      'timeout-ms': { type: 'string', default: '180000' },
      'root-model': { type: 'string' },
      'root-base-url': { type: 'string' },
      'branch-model': { type: 'string' },
      'branch-base-url': { type: 'string' },
      'query-model': { type: 'string' },
      'query-base-url': { type: 'string' },
      'reserve-ratio': { type: 'string' },
      'max-chunk-tokens': { type: 'string' },
      'query-concurrency': { type: 'string' },
      'max-steps': { type: 'string' },
      'max-depth': { type: 'string' },
      concurrency: { type: 'string' },
      limit: { type: 'string' },
      offset: { type: 'string' },
      out: { type: 'string' },
      dataset: { type: 'string', default: 'trec_coarse' },
      'context-len': { type: 'string', default: '131072' },
      split: { type: 'string' },
      windows: { type: 'string' },
      'no-hint': { type: 'boolean', default: false },
      'no-share-memo': { type: 'boolean', default: false },
      subtasks: { type: 'string' },
      only: { type: 'string' },
      'system-extra': { type: 'string' },
      mock: { type: 'boolean', default: false },
      tools: { type: 'string' },
      resume: { type: 'boolean', default: false },
      'max-read-lines': { type: 'string' },
      'max-read-tokens': { type: 'string' },
      'max-grep-matches': { type: 'string' },
      'max-obs-tokens': { type: 'string' },
      tokens: { type: 'string' },
      tasks: { type: 'string' },
      hops: { type: 'string', default: '3' },
      domain: { type: 'string' },
      difficulty: { type: 'string' },
      length: { type: 'string' },
      seed: { type: 'string', default: '42' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const cmd = positionals[0];
  if (!cmd || values.help) {
    console.log(HELP);
    return;
  }
  if (cmd === 'compare') {
    const [oldDir, newDir] = positionals.slice(1);
    if (!oldDir || !newDir) throw new Error('usage: pnpm bench compare <oldDir> <newDir>');
    const resolvePath = (p: string) => resolve(process.env.INIT_CWD ?? process.cwd(), p);
    console.log(compareRuns(resolvePath(oldDir), resolvePath(newDir)));
    return;
  }
  const root = repoRoot();
  const cacheDir = join(root, '.cache');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const method = values.method as Method;
  if (!['raf', 'dsh', 'agentfold', 'direct'].includes(method)) throw new Error(`unknown --method ${method}`);
  // --out is relative to where the user invoked pnpm (INIT_CWD), not the package dir
  const outDir = values.out ? resolve(process.env.INIT_CWD ?? process.cwd(), values.out) : join(root, 'results', `${stamp}-${cmd}-${method}`);
  if (cmd === 'pi-ab') {
    if (values.mock) throw new Error('pi-ab uses live requests. Omit --mock to continue.');
    return runPiComparison({ fixture: values.fixture, against: values.against, branch: values['branch-model'], reader: values['query-model'], model: values['root-model'], baseUrl: values['root-base-url'], outDir,
      seed: Number(values.seed), repeats: Number(values.repeats), maxCalls: Number(values['max-calls']),
      timeoutMs: Number(values['timeout-ms']), only: values.only });
  }
  const modelOverrides = {
    rootModel: values['root-model'],
    rootBaseUrl: values['root-base-url'],
    branchModel: values['branch-model'],
    branchBaseUrl: values['branch-base-url'],
    queryModel: values['query-model'],
    queryBaseUrl: values['query-base-url'],
    reserveRatio: opt(values['reserve-ratio'], Number),
    maxChunkTokens: opt(values['max-chunk-tokens'], Number),
    queryConcurrency: opt(values['query-concurrency'], Number),
  };

  if (cmd === 'models') {
    const base = process.env.ZAI_BASE_URL ?? 'https://api.z.ai/api/coding/paas/v4';
    const res = await fetch(`${base}/models`, { headers: { authorization: `Bearer ${process.env.ZAI_API_KEY}` } });
    console.log(await res.text());
    return;
  }

  if (cmd === 'prompt-check') {
    mkdirSync(outDir, { recursive: true });
    const ok = await promptCheck(createModels(modelOverrides), outDir, console.log, values.only);
    process.exitCode = ok ? 0 : 1;
    return;
  }

  const oolongOpts = {
    // trec_coarse and spam only exist in the validation split (as used by RLM).
    split: (values.split ?? (values.dataset !== undefined && ['trec_coarse', 'spam'].includes(values.dataset) ? 'validation' : 'test')) as 'test' | 'validation',
    dataset: values.dataset,
    contextLen: Number(values['context-len']),
    cacheDir,
    hfToken: process.env.HF_TOKEN || undefined,
    log: (s: string) => console.log(s),
  };

  if (cmd === 'fetch-oolong') {
    const rows = await fetchOolong(oolongOpts);
    console.log(`${rows.length} rows, ${new Set(rows.map((r) => r.context_window_id)).size} context windows`);
    return;
  }

  // `--offset` slices after the dataset fetch, so the fetch must cover offset + limit.
  const offset = Number(values.offset ?? 0);
  const fetchLimit = values.limit === undefined ? undefined : offset + Number(values.limit);
  const longBenchOpts = {
    domain: values.domain,
    difficulty: values.difficulty,
    length: values.length,
    limit: fetchLimit,
    cacheDir,
    hfToken: process.env.HF_TOKEN || undefined,
    log: (s: string) => console.log(s),
  };

  const longBenchProOpts = {
    domain: values.domain,
    length: values.length,
    limit: fetchLimit,
    cacheDir,
    hfToken: process.env.HF_TOKEN || undefined,
    log: (s: string) => console.log(s),
  };

  if (cmd === 'fetch-longbench-pro') {
    const rows = await fetchLongBenchPro(longBenchProOpts);
    console.log(`${rows.length} LongBench-Pro rows cached`);
    return;
  }

  if (cmd === 'fetch-longbench') {
    const rows = await fetchLongBenchV2(longBenchOpts);
    console.log(`${rows.length} LongBench-v2 rows cached`);
    return;
  }

  let tasks: BenchTask[];
  if (cmd === 'oolong') {
    let rows = await fetchOolong(oolongOpts);
    if (values.windows) {
      const keep = new Set([...new Set(rows.map((r) => r.context_window_id))].slice(0, Number(values.windows)));
      rows = rows.filter((r) => keep.has(r.context_window_id));
    }
    tasks = buildOolongTasks(rows, { hint: !values['no-hint'] });
  } else if (cmd === 'needle') {
    tasks = buildNeedleTasks({
      tokens: Number(values.tokens ?? 200000),
      tasks: Number(values.tasks ?? 4),
      seed: Number(values.seed),
    });
  } else if (cmd === 'codegraph') {
    tasks = buildCodeGraphTasks({
      tokens: Number(values.tokens ?? 120000),
      tasks: Number(values.tasks ?? 6),
      hops: Number(values.hops ?? 3),
      seed: Number(values.seed),
    });
  } else if (cmd === 'ruler') {
    tasks = buildRulerTasks({
      tokens: Number(values.tokens ?? 131072),
      tasks: Number(values.tasks ?? 1),
      seed: Number(values.seed),
      ...(values.subtasks ? { subtasks: values.subtasks.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
    });
  } else if (cmd === 'mrcr') {
    tasks = buildMrcrTasks({
      tokens: Number(values.tokens ?? 131072),
      tasks: Number(values.tasks ?? 6),
      seed: Number(values.seed),
    });
  } else if (cmd === 'longbench-pro') {
    const rows = await fetchLongBenchPro(longBenchProOpts);
    tasks = buildLongBenchProTasks(rows);
  } else if (cmd === 'longbench') {
    const rows = await fetchLongBenchV2(longBenchOpts);
    tasks = buildLongBenchTasks(rows);
  } else {
    console.log(HELP);
    throw new Error(`unknown command ${cmd}`);
  }
  tasks = tasks.slice(offset, values.limit ? offset + Number(values.limit) : undefined);

  const models = values.mock
    ? createMockModels({ reserveRatio: modelOverrides.reserveRatio ?? 0.3, maxChunkTokens: modelOverrides.maxChunkTokens })
    : createModels(modelOverrides);
  mkdirSync(outDir, { recursive: true });
  const config = {
    bench: cmd,
    method,
    startedAt: new Date().toISOString(),
    tasks: tasks.length,
    taskIds: tasks.map((t) => t.id),
    argv: process.argv.slice(2),
    tools: values.tools ?? (method === 'raf' || method === 'dsh' ? 'all' : method === 'agentfold' ? 'grep,read,calculator' : 'none'),
    systemPromptExtra: values['system-extra'],
    models: models.describe(),
  };
  writeFileSync(join(outDir, 'config.json'), JSON.stringify(config, null, 2));
  console.log(`running ${tasks.length} task(s) → ${outDir}`);
  const results = await runTasks(tasks, {
    method,
    root: models.root,
    branch: models.branch,
    query: models.query,
    llmQuery: models.llmQuery,
    maxDepth: opt(values['max-depth'], Number),
    rootMaxSteps: opt(values['max-steps'], Number),
    concurrency: opt(values.concurrency, Number),
    shareQueryMemo: !values['no-share-memo'],
    tools: values.tools?.split(',').map((t) => t.trim()).filter(Boolean),
    resume: values.resume,
    documentTools: {
      maxReadLines: opt(values['max-read-lines'], Number) ?? DEFAULT_DOCUMENT_TOOL_OPTIONS.maxReadLines,
      maxReadTokens: opt(values['max-read-tokens'], Number) ?? DEFAULT_DOCUMENT_TOOL_OPTIONS.maxReadTokens,
      maxGrepMatches: opt(values['max-grep-matches'], Number) ?? DEFAULT_DOCUMENT_TOOL_OPTIONS.maxGrepMatches,
    },
    maxObservationTokens: opt(values['max-obs-tokens'], Number) ?? DEFAULT_MAX_OBSERVATION_TOKENS,
    systemPromptExtra: values['system-extra'],
    outDir,
  });
  const prices = {
    root: priceFor(models.root.profile.name),
    branch: priceFor(models.branch.profile.name),
    query: priceFor(models.query.profile.name),
  };
  const md = writeSummary(outDir, summarize(results, { bench: cmd, method }, prices));
  console.log(`\n${md}`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
