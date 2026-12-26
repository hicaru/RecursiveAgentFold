# Changelog

## 0.1.15 — Real project repair benchmark

- Load pinned text files from a local Git clone. Apply known changes to a private copy.
- Check repairs with hidden behavior tests. Measure simultaneous worker requests and input size by role.

## 0.1.14 — Local and full code review in pi

- Test one file or a full generated project on the same source tree.
- Score missed defects and false positives separately from delegation.

## 0.1.13 — Compare model tiers in pi

- Run plain pi, single-model workers and mixed-model workers on the same inputs.
- Check nested one-shot calls and count each model at its own token rates.

## 0.1.12 — Bash subagents without Fold

- Add an alternate pi entry point. Keep the native root history and pi compaction. Resume workers with their original messages.
- Compare plain pi with Bash subagents on the same inputs. Check that neither root nor workers run Fold.

## 0.1.11 — Paired pi benchmark

- Run the same seeded tasks with native pi and pi with RAF. Alternate the order. Check files, scripts and read results.
- Count calls from all agents against one limit. Report usage, cache reads, estimated cost, repeat calls, task routing and recall.
- Check folded facts before the agent writes its answer. Keep the longer Deep Fold test separate.

## 0.1.10 — Task types and persistent tool status

- Distinguish new subagents, follow-ups by ID and one-shot text requests. Show a recovery command for invalid follow-ups. Put previous notes before a new request on resume.
- Keep recent tool outcomes and task status separate from model summaries. Preserve them across deep folds, compaction and session reloads.
- Limit the status text and show only the current agent's tasks. Distinguish long labels that share a prefix.

## 0.1.9 — Short command usage and smaller folds

- Send only the Bash synopsis to agents. Show full command help on demand with `subagents -h`.
- Keep short tool records exact without a reader call. Still merge them in deep folds. Reject summaries that expand the input.
- Summarize the work log without replaying the active task to the reader. Track each root tool call in a batch.

## 0.1.8 — Native pi tools and the subagents command

- Keep pi tool calls and final answers native. Remove the RAF tool aliases, XML protocol and workspace index from the pi extension.
- Add a local `subagents` command with background jobs, follow-ups, pipes and one-shot reader calls. Run child tools through pi permission checks.
- Move granular and deep folds to a separate reader request. Keep the latest exchange intact. Use local notes if the request fails.
- Share the scheduler, shell bridge and fold memory across host adapters. Keep the standalone benchmark and DSH paths unchanged.

## 0.1.7 — Keep the pi prefix across image results

- Keep images in the root window. Refer to identical images already in that window instead of attaching them again.
- Bound retained images and account for reported prompt growth. Allow more history when cache reads are inexpensive.

## 0.1.6 — Reuse recent pi root requests

- Keep a bounded sequence of root requests and responses for automatic prefix caches. Append only new observations, changed references, and the step instruction.
- Return to the folded prompt at the budget limit, on weak cache reuse, or after a retry. Keep the saved state compact.

## 0.1.5 — Lower pi prompt costs after indexing

- Group long lists of new or changed files by directory in pi. Keep small lists and file access unchanged.
- Tell agents to reuse verified facts and limit repeated reads. Local tool results use input tokens.
- Show the root cache hit rate next to the combined rate when workers also use tokens.

## 0.1.4 — Default activation and persistent pi status

- Enable RAF by default for new sessions. Keep explicit settings and session choices.
- Show the mode, branch model, and cache hit rate above the editor even when RAF is off.

## 0.1.3 — RAF settings shortcut

- Move RAF settings to `Ctrl+Shift+A`. This leaves `Ctrl+Shift+S` available for pi-web-access.

## 0.1.2 — pi harness integration and terminal dashboard

- Leave pi prompts, native tools, and the header alone when RAF is off. Use aliases for name collisions. Preserve native tool order when switching modes.
- Start RAF with the current pi instructions. Pass them to specialists. Support queued follow-ups, image results, and first-step recovery after an abort.
- Refresh changed and deleted files between turns. Restore explicit document prefixes. Validate saved state and scope cache markers to matching requests.
- Track concurrent tool calls separately. Show live activity, backoff, model fallbacks, and run outcomes in a responsive terminal dashboard. Add a session switch to settings.
- Serialize DSH checkpoint writes so a delayed write cannot replace the final run status.
- Add an offline RPC integration test with pi's CLI. Compare native requests before and after a RAF run and after session resume.

## 0.1.1 — 2026-11-15 — Fix fatal host crash on RAF session start (introduced in 0.1.0)

`session-713f288d-75b8-4e67-8359-2f57381428ea` (and two sibling sessions) died at turn 1:
`dsh: fatal load failure: LlmError: no adapter registered for provider "[object Object]"`,
host exit 1, desktop auto-restart. Root cause chain, verified against the installed
`@deepseek-ai/dsh 0.2.2-rc.3` sources and reproduced deterministically on a real host:

1. The B1–B36 fix session (pi, `google-antigravity/gemini-3.8-flash`, commit `fa3fd95`)
   implemented its advisor's plan line for B29 verbatim:
   `ctx.llm?.resolveModelInfo?.({ provider, model })?.contextWindow`.
2. The real Host API is `await llm.resolveModelInfo(provider, model, signal)` returning
   `info.context.contextWindow`. The object argument made the provider `[object Object]`;
   the missing `await` left a floating rejected promise; any unhandled rejection is a
   fatal load failure in `dsh-app-boot` (`installFailLoud`), which exits the host.
3. The commit's mock verification (`--method dsh`) could not catch it: the mock
   `resolveModelInfo` was synchronous, object-tolerant, and returned a flat
   `contextWindow` field — it mirrored the wrong contract.

### Fixes

- **`packages/dsh-plugin/index.js`**: `contextWindowOf` now awaits
  `llm.resolveModelInfo(provider, model, signal)` (string guards, nested
  `context.contextWindow`, `NO_ADAPTER`-safe fallback to `tokenMeter`, then `128000`).
- **Phantom Host APIs from the same advisor plan, replaced with real ones**:
  retry policy via guarded `llm.providerRetryPolicy(provider)` (was a nonexistent
  `llm.retryPolicy` property); fold events via `appendPluginRecord(session,
  'plugin:raf/fold', …)` (was a nonexistent `session.appendCustom`). Left guarded and
  harmless: `ctx.get('fs')` (no such service), `agent.meta?.isSeeded` (real field is
  `session.header.isSeeded`), engine-internal `cacheControl` wire blocks (adapters drop
  the key; breakpoints do not reach the provider through the DSH bridge — known gap).
- **Contract mocks now mirror the real Host** (`packages/benchmarks/test/dsh-plugin.test.ts`,
  `src/dsh-host.ts`): `resolveModelInfo` is async, positional-arg (rejects object calls),
  returns nested `context`; `providerRetryPolicy` per route; `appendPluginRecord` exercised
  through `vi.mock`. New regression guards: recorded-call signature assertions and a
  process-level `unhandledRejection` canary (the exact failure class that killed the host).
  The old code fails these tests; the fixed code passes.
- **New real-host smoke** `pnpm --filter @raf/benchmarks run e2e:host`
  (`scripts/e2e-dsh-host.sh`): builds an isolated `DSH_HOME` profile (dsh-base +
  dsh-headless + plugin link), seeds `defaultEngine: "raf"`, runs one headless turn on the
  installed app runtime, and fails on any `fatal load failure`. Old code: exit 1 with the
  production stack; fixed code: exit 0, answer `OK`.

Verified: `pnpm typecheck && pnpm test` (183 tests) and the real-host E2E above.

## 0.1.0 — 2026-11-14 — Session bug fixes (B1–B36, PI-*, P-B*)

Fixes for failures observed in production RAF sessions (`docs/RAF_SESSION_BUGS.md`, Pi sessions
`01a1d561`, `01a1d10c`). Verified with `pnpm typecheck && pnpm test && pnpm build` (183 tests) and
live Z.ai runs (`prompt-check` PASS; `needle --method dsh` 2/2; `codegraph --method raf` 1/1).

### Engine (`@raf/engine`)

- **Strict XML protocol parsing (B1, B2, B5, B6, PI-2)**: reject unclosed `<parameter>` /
  multiline-preserve tags with `FORMAT_REPAIR` errors instead of concatenating values; bound
  unclosed scalar parameters at the next parameter or `</tool_call>` boundary; reject unescaped
  protocol markup (require `<![CDATA[...]]>` or `&lt;/tag&gt;`), duplicate scalar parameters, and
  `<param_name>` placeholders; preserve single-tag external tool arguments (`TaskGet`, `google_search`)
  and custom key-value keys; restrict bare scalar shorthand to single-line values without trailing
  line ranges.
- **Pre-execution schema validation (B13)**: new `validateToolArguments` checks required keys,
  declared property types, and unknown keys before leaving `AgentFoldAgent.next()`; alias resolution
  maps snake_case ↔ camelCase keys onto the tool schema; rendered step history escapes XML.
- **Nested `<branch>`/`<tasks>` dispatch (P-B2, PI-1)**: depth-counting XML tag matching unpacks
  `<task><tasks><task .../></tasks></task>` and JSON/XML strings inside `task`; `cwd` per subtask
  (`CWD_KEYS`) with directory-scope fallback; canonical fallback scopes capped at 64 chars (P-B3).
- **Step budget ceiling (P-B5, BUG-PI-01)**: caller `max_steps` honored up to
  `DEFAULT_BRANCH_MAX_STEPS_CAP = 100` instead of clamping to the default 30.
- **Subagent `cwd` (P-B4, BUG-PI-02)**: `ToolContext.cwd`, `BranchRunnerOptions.cwd`, and
  `AgentFoldConfig.cwd` thread working directories through specialists.
- **Canonical `ContextStore` dedup (B4, B9, B17, B26, BUG-PI-07)**: dedup by canonical `realpath`
  `absPath`, prefer the shorter workspace-relative ID, drop `file_*`/`tool_*` ids; workspace-root
  and subdirectory ingestion reuse existing ids; `resolveIds('.', cwd)` resolves to manifest docs.
- **Unicode-safe ingestion & PDF fallback (BUG-PI-05, BUG-PI-03)**: Unicode-aware prompt path
  extraction (full Cyrillic paths), excluded home/system directories, `HostFileSystem` seam, and
  `convertPdfFallback` (`pdftotext`, macOS PDFKit via osascript, python3 `pypdf`/`fitz`).
- **Document tool hygiene (B7, B10–B12, B14, B18)**: `grep` supports `literal`, `glob`, and
  `context`; zero-count documents filtered and matches printed before the per-doc breakdown; line
  counts match `wc -l` (no trailing empty line, no long-line splitting); bounded `Unknown document`
  errors with closest-ID hints and `[+N chars]` truncation markers; Cyrillic token estimation at
  1.8 chars/token.
- **Cache stability & folding (B3, BUG-PI-01/02)**: `ChatAttachment` carrier on `ChatMessage`;
  4-zone prompt keeps `zone1`/`zone2` append-only, moves mutable deltas to `zone3b`, keeps
  `zone3a` for the static follow-up question only; bounded Zone 1 manifest (`maxManifestTokens`),
  epoch folding (`maxGranularBlocks`), live `tokenScale` calibration from provider usage, dropped
  batched-call notice in observations, `systemPromptAddendum` and `initialAttachments` in
  `RootBeginOptions`; `renderSince` no longer leaks stale in-progress board entries; failed
  specialists retain partial folded state.

### Pi extension (`@raf/pi-extension`)

- **Cache-block detection**: wire-capability check (`compat.cacheControlFormat === 'anthropic'`)
  replaces hardcoded model-name matching; 1-segment user messages keep block-array content;
  `ttl: '1h'` cache markers are preserved.
- **Retry usage (BUG-PI-02)**: `acceptResponse` reports the final attempt's token footprint while
  summing cost across retries, stopping false cache-miss and compaction triggers.
- **Idle `CacheWarmer`**: `SessionState.decorateCachedPayload` replays the 4-zone breakpoints after
  the turn settles.
- **Compact inline state (< 64 KB)**: frozen Zone 1 state (`initialManifest`, `initialDocIds`,
  `initialDocRevs`, `initialBoardSnapshot`, `initialBoardRev`, `sources`) persists in `raf-state`;
  disk-backed workspace/prompt files and `tool_*` outputs stay out of `.jsonl` (`persist: false`,
  caps 24 docs / 48,000 chars); deleted sources are skipped on resume.
- **RAF-native compaction**: `buildCompactionSummary` returns a 0-LLM-call summary for `threshold`,
  `overflow`, and `manual` compactions instead of canceling them.
- **Host pass-through**: `event.images` and `systemPromptOptions` sections (`project_context`,
  `skills`, `addendum`) flow into the root agent; shadowed `read` refreshes the `ContextStore` so
  follow-up tools find the file; snake_case ↔ camelCase argument fitting; subagent `cwd` rebasing
  for `write`/`edit`/`read`/`ls`/`find`/`glob`/`bash`.

### DSH plugin (`@raf/dsh-plugin`)

- **Parallel batches (B3)**: all `<tool_call>` blocks in one step are emitted and executed;
  `pendingCallIds`/`pendingActions` collect per-call observations.
- **Tool-result indexing (B8, B9, B15, B19, B26, B27)**: `read` results are no longer snapshotted as
  `file_read_*` documents; write/edit re-read via `ctx.get('fs')` and reuse the canonical absPath id;
  web results are transient and non-manifest; doc ids keep 96 leading chars plus a sha256 suffix;
  fold summaries appear in visible reasoning and `agent.session.appendCustom`; batch results include
  `additionalContexts`, `concluded`, and `meta`.
- **Host contract (B20–B25, B28–B36)**: `isAgentLoopRequest` probe from `@deepseek-ai/dsh-llm` gates
  `llm/stream` (heuristic fallback for mock hosts); `image`/`file` blocks reach the model via
  `ChatAttachment`; DSH system prompt plus `agent-instructions`/`skill-catalog` messages are passed
  as `systemPromptAddendum`; `ResolvedToolSet` is resolved per batch and disposed; private
  `selectExecutor`/`pipeline.constructor` patching removed (PTC lockout recovers via
  `PTC_LOCKOUT_RE` fallback); compaction wrapper restores the original descriptor from a `WeakMap`;
  `isSeeded` forks clone the parent session state; context window prefers `llm.resolveModelInfo`;
  aborts yield `{ kind: 'aborted' }`; retries honor `llm.retryPolicy.maxAttempts` and are logged;
  `admissionRejection` fails closed with 403; session state persistence is async and atomic with
  `persist: false` for disk files; `"engines": { "dsh": ">=0.2.2-rc.0" }` declared.

### Benchmarks (`@raf/benchmarks`)

- Mock host marks `_isRafMockHost`, executes multi-tool batches per step, and lets the plugin's PTC
  fallback recover lockout results; new `packages/benchmarks/test/dsh-plugin.test.ts` covers batched
  reads, `file_read_*` absence, image/instruction/cacheControl pass-through, toolSet dispose,
  `isSeeded` clone, abort stream, and 403 admission.
