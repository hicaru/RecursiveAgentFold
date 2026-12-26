# Native pi vs Bash subagents or full RAF

## Run a pair

Use macOS with `/usr/bin/sandbox-exec`, Node 22 or later, and the workspace installation of pi. Use a disposable account or VM. The model can run Bash and change test code. The runner uses a fresh directory and pi profile for each arm. It restricts writes and outbound connections. This is not a general sandbox for untrusted code. There is no fallback without `sandbox-exec`.

Set `RAF_ROOT_API_KEY` in the parent environment. Use a streaming OpenAI-compatible endpoint. These commands make **paid API calls**. The key stays in the parent. Each child gets a temporary token for the local relay. Do not put credentials in the URL.

```sh
export RAF_ROOT_BASE_URL=https://api.b.ai/v1
export RAF_ROOT_MODEL=gpt-5.4-mini
export RAF_PRICE_INPUT=0.75 RAF_PRICE_CACHED=0.075 RAF_PRICE_OUTPUT=4.50
pnpm --filter @raf/benchmarks run cli pi-ab --only repair --out .cache/pi-repair
pnpm --filter @raf/benchmarks run cli pi-ab --seed 43 --repeats 2 --max-calls 32 --out .cache/pi-pairs
pnpm --filter @raf/benchmarks run cli pi-ab --seed 43 --only deep --max-calls 32 --out .cache/pi-deep
```

Use `--against subagents` to load only Bash subagents. Use [the three-arm test](#model-tiers--0113) to compare model tiers. The default is `--against raf`. Use a new output directory. `config.json` records the settings. `results.jsonl` contains one row per arm, with usage by request and tool names, not arguments or transcripts. `summary.json` and `summary.md` update after each pair. Without `--out`, see `results/`. The default is one set of four pairs, seed 42, 24 upstream calls and 180000 ms **per arm**. Set `--timeout-ms` to change the deadline. `--mock` is not supported.

## Protocol

Both arms start the same pi CLI without automatic extensions, skills, prompts or context files. The candidate loads `raf.ts` or `subagents.ts`. The latter keeps native history and pi compaction. A nonzero Fold counter fails that arm. Each pair uses the same files, prompt, model, thinking setting (`off`), context setting (64000), output setting (2048), call cap and deadline. RAF uses depth 2 and concurrency 3. Three local provider routes send the same model ID upstream unless the arm is `tiers`. The cap includes root calls, workers, one-shot requests and Fold calls. The relay does not bill rejected requests against the count. The clock includes pi startup and excludes the independent grader.

The seed controls the files, not model sampling. Each repeat increments the seed. The runner alternates the first arm by task and repeat. Provider caches and network conditions can vary. The test does not reset a provider cache.

| Task | Primary check | Separate diagnostic |
|---|---|---|
| `ledger` | Two signed paid totals and their sum in `result.txt` | Two completed subagents |
| `route` | Approved code in `result.txt` | One completed tool-free LLM job |
| `recall` | Eight ordered codes after eight single-file reads, then one write | Fraction of codes in the correct positions and presence in folded notes |
| `repair` | Run the edited Node script on three hidden inputs. Check stdout. | Tool results from the pi session |
| `delegate` (opt-in) | Same signed totals as `ledger` | Both prompts name the Bash command `subagents` |
| `deep` (opt-in) | Same procedure as `recall`, with 18 shorter files | Check `deepFolds` before attributing a result to Deep Fold |

`ledger` and `route` ask for delegation **if available**. Both allow a local solution. They measure behavior under that instruction, not the frequency of spontaneous delegation. The prompt can also cause plain pi to search for helpers. `routing` checks completed job counts and types in `raf-state`. It does not prove parallel execution, correct work allocation or use of the response.

`matches` counts correct outputs. `solved` also requires a clean run and the required read procedure. For the read tasks the runner checks the order, one call per response, and successful `toolResult` entries in the pi session. `recall` scores output positions even if the procedure failed. Missing output earns zero. `retention` counts earlier codes visible in the root notes **before** the write, excluding the latest native tool result. It needs an ordered read sequence and a write. `retentionSamples` gives its sample size. Missing evidence is not evidence of lost facts.

`repeatRate` counts model tool calls with the same name and parsed arguments as an earlier call in that arm, across agents. This includes useful retries and does not catch different commands with the same effect. `rootResults` and `rootToolErrors` count actual root results separately. `readerRequests` includes both Fold and one-shot calls. Each row has the Fold counters from `raf-run`.

`cacheHit` is cached input divided by all input, not the share of requests with hits. Per-solution metrics divide **all** usage, including failures, by the number solved. Prices are USD per million tokens. Estimated cost is `(fresh input × input rate + cached input × cached rate + output × output rate) / 1e6`. It is not a bill. There is no separate cache-write premium, discount or tool surcharge. Missing usage, missing prices, or zero successes can make a metric unavailable (`null` / `n/a`).

## Live results — 0.1.11

The final GPT-5.4 Mini series used B.ai, pi 1.5.2, Node 24.15.0 and the second command above. Seeds 43 and 44 gave eight pairs, 16 pi processes and 101 upstream calls. No timeouts or transport errors occurred. The local directory is `.cache/pi-ab-mini-final/`. Only this series used all the final checks. Rates: [B.ai GPT-5.4 Mini](https://docs.b.ai/llmservice/models/gpt-5-4-mini/).

| Metric | pi | pi + RAF |
|---|---:|---:|
| Solved | 7/8 | 5/8 |
| Requests: root / branch / reader | 41 / 0 / 0 | 43 / 0 / 17 |
| Input / cached part / output | 133622 / 99456 / 1336 | 99607 / 42240 / 2675 |
| Input plus output | 134958 | 102282 |
| Cache hit rate | 74.4% | 42.4% |
| Tokens per solution | 19280 | 20456 |
| Estimated total USD | 0.03910 | 0.05823 |
| Estimated USD per solution | 0.00559 | 0.01165 |
| Elapsed seconds, sum | 91.84 | 99.78 |
| Repeated tool calls | 0/35 | 0/39 |

Five pairs passed in both arms. Only pi passed `ledger` and `route` at seed 44. Both failed `ledger` at seed 43. Both passed both repairs. RAF completed the requested job type and count in one of four delegation cases. That job was a one-shot request at seed 44. The output was incorrect. No worker ran. Reader calls used 15483 tokens in total. The other 86799 RAF tokens went to root calls.

The two `recall` pairs show why fewer tokens need not cost less. Both arms returned 16/16 correct codes. RAF retained all 14 earlier codes in the two pre-write requests. Total tokens fell from 103648 to 65893, but cached input fell from 82176 to 22656. Estimated cost rose from $0.02390 to $0.04026. The main series had 35 folds and **no deep fold**.

### Diagnostics, not part of the final series

- An earlier relay sometimes counted stream shutdown as an error after a correct file check. It also measured retention after the write, so the answer itself could inflate retention. Do not use those retention fields. The runner now stops on `[DONE]` and samples notes before the write. A separate interrupted Deep Fold pair was discarded.
- Before that fix, on the same seeds, GPT Mini produced correct outputs in 7/8 vs 4/8 cases. Claude Haiku 4.5 produced correct outputs in 7/8 vs 7/8 cases. These are output matches, **not** clean runs. Haiku with RAF broke the read procedure twice. It completed the requested job types in 4/4 cases. Its 122 calls included 8 branch and 44 reader calls, versus 54 calls for plain pi. See `.cache/pi-ab-{mini,haiku}-main/`. The [Haiku rate card](https://docs.b.ai/llmservice/models/claude-haiku-4-5/) lists a cache-write premium that the estimate does not include.
- Separate `--only deep` pairs: plain pi wrote all 18 codes with GPT Mini (seeds 43 and 44) and Haiku (seed 43). GPT Mini with RAF stopped after one and two reads, respectively. Haiku with RAF read all 18 files and recorded one deep fold but never wrote the file. There is no pre-write retention sample for these failures. They do not show how many facts the fold lost. See `.cache/pi-ab-mini-deep/`, `.cache/pi-ab-mini-deep44/` and `.cache/pi-ab-haiku-deep-r/`.

These small synthetic tasks do not establish a general advantage for either arm. The comparison changes both memory and delegation. It cannot isolate the effect of tool status memory. A separate ablation would be needed for that question.

## Bash subagents without Fold — 0.1.12

Use the GPT Mini settings above. For the Haiku pair, set `RAF_ROOT_MODEL=claude-haiku-4.5` and rates `1`, `0.10` and `5` for input, cached input and output.

```sh
pnpm --filter @raf/benchmarks run cli pi-ab --against subagents --seed 43 --repeats 2 --max-calls 32 --out .cache/sub-pairs
pnpm --filter @raf/benchmarks run cli pi-ab --against subagents --seed 43 --only deep --max-calls 32 --out .cache/sub-deep
pnpm --filter @raf/benchmarks run cli pi-ab --against subagents --seed 43 --only delegate --repeats 2 --max-calls 32 --out .cache/sub-delegate
# Use the Haiku settings for this command.
pnpm --filter @raf/benchmarks run cli pi-ab --against subagents --seed 43 --only ledger --repeats 2 --max-calls 32 --out .cache/sub-ledger
```

### GPT-5.4 Mini: four tasks, two seeds

| Metric | pi | pi + Bash subagents |
|---|---:|---:|
| Solved | 7/8 | 6/8 |
| Root / branch / reader calls | 40 / 0 / 0 | 42 / 0 / 0 |
| Prompt plus output tokens | 133426 | 141373 |
| Cache hit rate | 73.52% | 73.45% |
| Tokens per solution | 19061 | 23562 |
| Estimated total USD | 0.03932 | 0.04354 |
| Estimated USD per solution | 0.00562 | 0.00726 |
| Total seconds | 95.60 | 106.64 |
| Repeated tool calls | 0/34 | 1/37 |

Both arms passed both `route`, `recall` and `repair` pairs. Only pi passed `ledger` at seed 44. Neither passed it at seed 43. The candidate made no worker or reader calls in the main series. This measures the effect of making delegation available, not the benefit of using it. The cache hit rates were close to each other. The 42.4% rate for full RAF above came from a different series, not a third arm in the same run.

The final rows are in `.cache/pi-subagents-final/`. In `.cache/pi-subagents-mini/`, an older collector required a task checkpoint even if no task ran. This marked the last repair as a missing run despite correct output. After the fix we repeated **both** arms of that pair with seed 44, in the same order (`.cache/pi-subagents-repair44/`). The table uses the replacement pair, not both attempts.

### Separate diagnostics

- `deep`, GPT Mini, seed 43: both arms read 18 files in order and wrote 18/18 correct codes in 20 requests each. No Fold occurred. This tests native history, not Fold retention.
- `delegate`, GPT Mini, seeds 43 and 44: naming `subagents` led to zero jobs on seed 43 and three completed workers on seed 44 instead of two. Both arms returned incorrect totals on both seeds.
- `ledger`, Claude Haiku 4.5, seeds 43 and 44: both arms passed 2/2. The candidate completed exactly two workers in each case. It used 13 root and 10 worker requests, versus 7 plain pi requests. Total time was 59.29 vs 25.82 seconds. Total estimated cost was $0.06837 vs $0.01922, excluding cache-write premiums. The job records show execution, not concurrent timing.

The three diagnostic directories are `.cache/pi-subagents-deep/`, `.cache/pi-subagents-delegate/` and `.cache/pi-subagents-haiku/`. The final series and diagnostics used 177 upstream requests across 13 pairs, excluding the replaced pair. No Fold or Deep Fold ran. The small CSV files do not test whether delegation helps on larger, independent tasks.

## Model tiers — 0.1.13

Use the same macOS setup and `RAF_ROOT_API_KEY` as above. `--against tiers` runs three arms per seed. It rotates their order. `pi` has no extension. `subagents` uses the root model for all roles. `tiers` uses the same Bash extension with `--branch-model` for workers and `--query-model` for `-t llm`. Neither extension arm uses Fold. Use `RAF_BRANCH_MODEL` and `RAF_QUERY_MODEL` instead of the two model flags if necessary. All routes share the endpoint and key. The relay checks the requested model ID for each role. It cannot verify the provider's internal routing.

```sh
export RAF_ROOT_BASE_URL=https://api.b.ai/v1 RAF_ROOT_MODEL=gpt-5.4
export RAF_PRICE_INPUT=2.50 RAF_PRICE_CACHED=0.25 RAF_PRICE_OUTPUT=15
export RAF_BRANCH_PRICE_INPUT=0.75 RAF_BRANCH_PRICE_CACHED=0.075 RAF_BRANCH_PRICE_OUTPUT=4.50
export RAF_QUERY_PRICE_INPUT=0.20 RAF_QUERY_PRICE_CACHED=0.02 RAF_QUERY_PRICE_OUTPUT=1.25
pnpm --filter @raf/benchmarks run cli pi-ab --against tiers --only pipeline \
  --branch-model gpt-5.4-mini --query-model gpt-5.4-nano \
  --seed 43 --repeats 3 --max-calls 22 --out .cache/pi-tiers-repeat
```

The `pipeline` task gives each side one 100-line text file and one CSV. Find the approved code, sum signed paid rows and combine the two sums. The grader checks five values in order. If `subagents` is available, the prompt asks for two workers. Each worker must pipe a full text file to one `-t llm` call. Plain pi can solve the task locally. The routing check uses completed job IDs and parent IDs, worker calls and the two distinct file contents on the reader route. It does not prove that the parent used a response. `results.jsonl` records file names, not contents. The output check is independent of the routing check.

### Live results

B.ai, pi 1.5.2, Node 24.15.0, seeds 43–45. Nine processes made 109 upstream requests. The local run is `.cache/pi-tiers-primary/`. Cost estimates use the reference rates for [GPT-5.4](https://docs.b.ai/llmservice/models/gpt-5-4/), [Mini](https://docs.b.ai/llmservice/models/gpt-5-4-mini/) and [Nano](https://docs.b.ai/llmservice/models/gpt-5-4-nano/). A missing rate for a model used in a run makes the estimate unavailable.

| Metric | Plain GPT-5.4 | GPT-5.4 for all roles | GPT-5.4 / Mini / Nano |
|---|---:|---:|---:|
| Correct outputs | 3/3 | 1/3 | 2/3 |
| Correct route | n/a | 1/3 | 1/3 |
| Correct output and route | n/a | 0/3 | 1/3 |
| Calls: root / worker / one-shot | 16 / 0 / 0 | 22 / 18 / 6 | 18 / 26 / 3 |
| Tokens | 39378 | 96380 | 94725 |
| Cache hit | 68.6% | 76.4% | 72.0% |
| Total seconds | 37.21 | 95.76 | 82.46 |
| Total USD | 0.05337 | 0.16839 | 0.06806 |
| USD per correct output | 0.01779 | 0.16839 | 0.03403 |

- Seed 43: the single-model extension hit the 22-call cap. The mixed arm completed both nested calls with the correct inputs and produced the correct file.
- Seed 44: the single-model extension used the required route but gave a wrong result. The mixed arm got the right answer with only one Nano call.
- Seed 45: the single-model extension solved the task without delegation. The mixed arm launched two workers but made no Nano call and gave a wrong result.

In the mixed arm the root cost $0.048361, workers $0.019188 and one-shot calls $0.000516. Repricing the same measured tokens at GPT-5.4 rates gives $0.118753 instead of $0.068065. This isolates the price difference, not how GPT-5.4 would behave. The measured difference between the two extension arms also includes retries and different actions. Three variants of one small task cannot establish general quality or cost savings.

## Code review scope — 0.1.14

Does a large source tree change the comparison? The `inspect` and `audit` tasks use the same generated project for a given seed. Only the scope and delegation request change. Use the [model tier settings](#model-tiers--0113) above. Both commands use live calls.

```sh
for task in inspect audit; do
  pnpm --filter @raf/benchmarks run cli pi-ab --against tiers --only "$task" \
    --branch-model gpt-5.4-mini --query-model gpt-5.4-nano \
    --seed 43 --max-calls 36 --out ".cache/pi-review-$task"
done
```

The seed 43 tree has 160 CommonJS files, four JSON catalogs and one policy file. It has 620236 ASCII characters and 28654 lines, including catalogs. All 1920 price functions implement the same business rule with different parameters. The generator inserts four defects per directory. The test checks the expected list independently by running the functions on all 1000 valid quantities. No private repository code is part of the fixture.

`inspect` asks for a review of one file with 12 exports. `audit` asks for a review of all four directories. If workers are available, the prompt requests one per directory. Each agent can search, run local checks and write scripts. The grader checks that the original files are unchanged and compares the set of reported export names against the expected set. `findings` records hits, misses, false positives, precision, recall and F1. Finding all defects does not prove that the model read every file. `peakRootInput` is the largest reported input for one root request. It is not a sum or a measurement of RAM.

### Live results

One run per task and arm, six processes, 83 upstream requests, no Fold. B.ai, pi 1.5.2, context setting 64000, per-arm cap 36 requests. The two task series ran concurrently. Each series ran the three arms in order. Treat timings as observations, not a latency benchmark. See `.cache/pi-review-inspect/` and `.cache/pi-review-audit/`.

For `inspect`, each arm found the one defect with no false positives. Each used four root calls and no worker calls. Times ranged from 13.05 to 13.85 seconds. Estimated cost ranged from $0.0583 to $0.0625.

| Full review (`audit`) | Plain pi | GPT-5.4 workers | Mini workers |
|---|---:|---:|---:|
| Correct findings | 16/16 | 16/16 | 14/16 |
| False positives | 0 | 0 | 0 |
| Completed workers | n/a | 4/4 | 3/4 |
| Root / worker requests | 10 / 0 | 8 / 18 | 9 / 26 |
| Peak root input | 63677 | 4032 | 4448 |
| Peak worker input | n/a | 36029 | 57148 |
| All input and output tokens | 91000 | 326645 | 743277 |
| Estimated USD | 0.21188 | 0.37308 | 0.26744 |
| Seconds | 31.05 | 38.93 | 59.04 |

All arms used GPT-5.4 at the root. No agent called `-t llm`, so this run says nothing about Nano quality. One Mini job failed. The recorded job status does not identify the cause. The mixed arm still produced an answer before the cap.

Workers reduced peak root input by over 93%, but they did not reduce total work here. A single local check can cover many functions that obey one rule. This task tests a large, regular codebase. It does not cover heterogeneous systems where each subsystem requires different reasoning. To test that benefit, use independent review criteria per subsystem and a final cross-module check. Repeat with several seeds and rotate the order.

## Three.js repair — 0.1.15

Can workers fix independent regressions in a real project under the same request cap? This test uses [Three.js r170](https://github.com/mrdoob/three.js/tree/beab9e845f9e5ae11d648f55b24a0e910b56a85a). The regressions are **injected**, not upstream bug reports. The snapshot has 908 files: `src` (107041 lines of JS), `test/unit/src` (34917 lines of JS), `package.json`, `LICENSE` and `README.md`. It excludes Git history, build outputs, examples and installed dependencies.

Use a fresh clone in `.cache`. The runner reads the pinned Git objects, not the working tree. The local test uses pi with a simulated provider. It makes no model API calls.

```sh
git clone --no-checkout --depth 1 --single-branch --filter=blob:none --branch r170 \
  https://github.com/mrdoob/three.js.git .cache/three-r170
git -C .cache/three-r170 sparse-checkout init --cone
git -C .cache/three-r170 sparse-checkout set src test/unit/src
git -C .cache/three-r170 checkout --quiet
pnpm --filter @raf/benchmarks exec vitest run test/pi-ab.test.ts -t 'clean project'
```

The [manifest](../packages/benchmarks/fixtures/three-r170/case.json) defines the same symptom descriptions and eight edits for each arm. The prompt asks for one worker per group if available. The groups cover camera tiles, curve sampling and length caches, texture loading and UV transforms, and world bounds and scaling. The [probe](../packages/benchmarks/fixtures/three-r170/check.mjs) runs after pi exits. It is not in the agent workspace. It checks eight individual behaviors and two combinations: loading a texture before transforming UVs, and projecting nested bounds through a tiled camera. The original passes 10/10 and the modified snapshot passes 0/10. The local test also checks the exact failures for each edit in isolation. These checks do not replace the upstream suite.

For the **paid** run, use the [tier settings](#model-tiers--0113) and a provider key in the environment. Use a new output directory. Only use trusted fixtures. The probe imports code that the agent can change. Use a disposable VM.

```sh
pnpm --filter @raf/benchmarks run cli pi-ab --fixture three-r170 --against tiers \
  --branch-model gpt-5.4-mini --query-model gpt-5.4-nano \
  --seed 42 --max-calls 44 --timeout-ms 240000 --out .cache/pi-real-primary
```

`--fixture` and `--only` are mutually exclusive. A repeat rotates the arm order but does not change the fixture. The seed labels a repeat, not the model sampling process. `changed` lists modified original files. Changes to originals outside the editable prefix fail the run. This comparison does not inventory added files. `passed` lists successful checks even when the run stops early. `peakWorkers` counts concurrent upstream worker requests at the relay, not active jobs or simultaneous GPU execution.

### Live results

One trial per arm, 115 upstream requests, pi 1.5.2, GPT-5.4 root, thinking off, 64000-token context setting, concurrency 3. No Fold or reader calls. Each arm had 44 requests **shared by all roles** and 240 seconds. The arms ran sequentially in table order. Artifacts: `.cache/pi-real-primary/`.

| Metric | Plain pi | GPT-5.4 workers | Mini workers |
|---|---:|---:|---:|
| Stop | Success | Call limit | Call limit |
| Individual checks | 8/8 | 2/8 | 2/8 |
| Combined checks | 2/2 | 0/2 | 0/2 |
| Completed / started jobs | — | 0/5 | 1/5 |
| Root / worker requests | 27 / 0 | 8 / 36 | 8 / 36 |
| Peak concurrent worker requests | 0 | 3 | 3 |
| Peak root input | 46889 | 9762 | 9710 |
| Peak worker input | — | 46798 | 20894 |
| All tokens | 549018 | 631498 | 408677 |
| Cached input share | 87.36% | 69.31% | 85.15% |
| Estimated USD to stop | 0.39102 | 0.65793 | 0.11983 |
| Seconds to stop | 122.24 | 56.55 | 49.09 |

Plain pi changed all eight affected files and passed all checks. With GPT-5.4 workers only the two camera checks passed. With Mini workers only perspective and spacing passed. Both roots started five jobs for four groups. The data do not identify the reason for the extra job or the cause of each worker failure.

Both worker arms had about 79% lower peak root input, but both stopped early. This is not a comparison at equal quality or a speedup. It shows that parallel requests consumed the shared budget before the repairs were complete. It does not show whether a larger budget would change the ranking. A separate test should raise the cap for **all** arms and rotate their order with `--repeats 3`. Keep the original capped trial separate.
