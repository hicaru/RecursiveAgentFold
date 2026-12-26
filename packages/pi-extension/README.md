# @raf/pi-extension

RAF keeps pi's native tools and adds one command to local Bash: `subagents`. The model calls tools normally and writes a plain final answer. RAF does not register document tools, replace `read` or `grep`, or index the workspace.

## Install

Use Node.js 22 or later, pnpm and pi. From the workspace root:

```sh
pnpm install --frozen-lockfile
pi install ./packages/pi-extension
```

RAF starts on. `/raf` opens settings. `/raf status` shows usage. `/raf off` stops the current run and returns control to pi. `/raf on` enables folding again. Use `ctrl+shift+r` to toggle and `ctrl+shift+a` for settings.

## Bash subagents without Fold

From the workspace root, start a session with the alternate entry:

```sh
pi -ne -e ./packages/pi-extension/subagents.ts
```

`-ne` disables automatic extension loading for this example. To keep other extensions, load `subagents.ts` alongside them instead of `raf.ts`. Do not load both entries. The package default remains full RAF.

The alternate entry adds only the short `subagents` help to the model prompt when local Bash is active. It leaves root messages and compaction to pi. It does not register `/raf`, the widget or RAF shortcuts. It uses the same depth, concurrency and model settings in `raf.json`. It ignores `enabledByDefault` and `deepStudy`.

Workers retain native messages, tool calls and results. They do not use Fold. If the history exceeds the input budget, start a new task. Session checkpoints can contain the full worker transcript. Only an explicit `-t llm` request uses the reader model. See the [paired tests](../../docs/PI-AB.md#bash-subagents-without-fold--0112).

### Use different models for each role

Select the root with `/model`. Set the other two routes in `~/.pi/agent/raf.json`. For example, if pi has a provider named `bai` with all three models, select `bai/gpt-5.4` and set:

```json
{
  "branchModel": "bai/gpt-5.4-mini",
  "readerModel": "bai/gpt-5.4-nano"
}
```

Use the provider IDs from your pi registry. Restart pi after changing the file. Missing routes fall back to the root model. In the Bash-only entry, `branchModel` runs workers and `readerModel` handles `-t llm`. This does not force an agent to delegate. See the [three-arm test](../../docs/PI-AB.md#model-tiers--0113).

## Delegate in Bash

```bash
subagents -h
subagents -p 'Inspect the implementation'   # Started a1
subagents -p 'Find missing tests'           # Started a2
subagents -l
subagents -w a1
subagents -w
subagents a1 -p 'Check the fix' -w
subagents -t subagent -p 'Review the docs' -w
git diff | subagents -t llm -p 'Review this change' -w
```

- `-p` (`--prompt`) starts work in the background. Add `-w` (`--wait`) for a synchronous answer. Use `-w ID` for one result or `-w` for all your tasks. `-l` (`--list`) shows IDs, types and status.
- `-t` (`--type`) defaults to `subagent`. A subagent can use the active tools that pi permits for nested calls. To resume the same agent, pass its ID and omit `-t`. `-t llm` makes one text request. It cannot open files, run tools or resume a task. Pipe file contents to stdin.
- The command reads optional text from stdin. It rejects input over 8 MiB or above the model input budget. Select a smaller range before you pipe a large file. Errors go to stderr with a nonzero exit status.
- Each parent sees only its own tasks. Wait before ending the root turn. RAF cancels unfinished work at the end of that turn. Completed results and subagent memory persist in the pi session branch. Session files can include task inputs and results.
- The command needs pi's built-in local Bash on macOS or Linux. RAF uses pi's Bash definition and a private Unix socket per invocation. It does not modify the process PATH or install a global program. It leaves custom Bash tools alone. Folding also works without Bash.

## How folding works

Pi chooses the root model and runs native tool calls. RAF keeps the system prompt, active tool declarations, question, memory blocks and latest native exchange. The latest exchange includes all tool calls and matching results. RAF shortens oversized text results only in the model window. It leaves the pi transcript intact. The root and each subagent have separate memory.

RAF keeps short tool records (up to 128 estimated tokens) and short final answers (up to 512) as local notes. For longer records or deep folds, a reader without tools summarizes the log. It does not receive the active task as a new request. For tool batches, it runs while the agent continues. RAF uses the summary only when the next interaction replaces the last one. The engine chooses the range, not the acting model. It normally appends one block. After 16 root blocks or 6 child blocks it can merge a suffix that fits the reader budget. `FoldState` enforces contiguous ranges. If the reader fails, returns empty text, hits the output limit or does not shorten the log, RAF uses local notes and keeps earlier blocks.

RAF keeps the last 12 tool outcomes outside the summaries. Each entry records the step, tool, optional file path and `ok` or `error`. It does not copy the command body or result. RAF also shows the last four tasks of the current parent with their IDs, types and live status. These records survive deep folds and session reloads. They use at most 160 estimated tokens and at most one third of the notes budget. A completed call does not prove that its result is correct. RAF does not block retries.

This changes the original single-model AgentFold policy. It adds reader usage and can add latency if the summary is not ready. The run entry shows summary calls, folds, cache usage and cost. Summaries can omit details. Reopen original files for exact text.

## Settings

Pi reads `~/.pi/agent/raf.json`. Empty model settings inherit the root model. The reader handles summaries and `-t llm`. The concurrency limit applies to siblings and to auxiliary model requests. A waiting parent does not hold a model slot.

```json
{
  "enabledByDefault": true,
  "depth": 2,
  "concurrency": 8,
  "branchModel": "",
  "branchThinking": "inherit",
  "readerModel": "",
  "reserve": 0.3,
  "deepStudy": false
}
```

## Other hosts

`@raf/engine` exports `Subagents`, `withSubagents`, `SUBAGENTS_USAGE`, `SUBAGENTS_HELP` and `NativeMemory`. Send only `SUBAGENTS_USAGE` in the system prompt. The CLI shows `SUBAGENTS_HELP` on request. Keep a scheduler per turn. Bind `pool.command(parentId, depth, runTask)` to the host's model and tool dispatcher. In `withSubagents(command, shell)`, prepend the supplied directory to the child shell's PATH and await the shell. Use the host's permission and abort mechanisms. Give each agent a `NativeMemory` instance. Pass tool outcomes to `memory.append(step, results)`. Call `memory.render(false, budget, pool.recent(parentId))` beside the latest native exchange. Save `memory.snapshot()` and `pool.snapshot()` with the host session.

The DSH plugin and standalone benchmarks still use their existing runtime.

## Test

`pnpm --filter @raf/pi-extension test` includes a real pi CLI session against a local test provider. No external API key is required. Set `RAF_PI_CLI` to another pi `dist/bundle/cli.js` to test that release.

See the [live provider test](../../docs/PI-LIVE-TEST.md) for the call sequence, provider settings and observed failures.
