# @raf/pi-extension

Recursive AgentFold (RAF) as a [pi](https://github.com/earendil-works/pi) extension. When enabled, every root agent step is one native pi request: the AgentFold context replaces the transcript, the model answers it, and the engine folds the answer into a native tool call or the final answer. Branch specialists and the `llm_query` reader run inside the RAF tool call.

**RAF starts on after installation.** Use `/raf off` for native pi requests. When off, RAF shows only a status line. It does not index the workspace or change the prompt, tools, model response, or compaction. Pi still keeps the existing conversation. The last `/raf on` or `/raf off` on the current session branch takes precedence over the default for new sessions.

## Install

Run these commands from the workspace root:

```sh
pnpm install --frozen-lockfile
pi install ./packages/pi-extension
```

Or add the absolute path to `~/.pi/agent/settings.json`:

```json
{ "packages": ["/path/to/RecursiveAgentFold/packages/pi-extension"] }
```

The package loads `@raf/engine/source` directly from this workspace via pi's `jiti` loader.

## Enable

- `ctrl+shift+r` — toggle RAF for this session. Turning RAF off stops an active RAF run.
- `ctrl+shift+a` or `/raf` — settings
- `/raf on`, `/raf off`, `/raf status`
- `"enabledByDefault": false` in `~/.pi/agent/raf.json` starts new sessions with RAF off

The root model is the native pi selection (`/model`, `ctrl+p`). RAF never changes it. Only the subagent and reader tiers are configured here.

## How one RAF step maps to pi

| pi mechanism | RAF role |
|---|---|
| `before_agent_start` | capture the user request and attachments |
| `context_with_system` | start the turn with the current pi instructions and tool selection. Send the folded context, tool results, and steering text to the model |
| native model request | the root AgentFold call on the `/model` selection, with its thinking level |
| `message_end` | `engine.next()` parses and folds; the message is replaced by a native `toolCall` (one RAF step) or the final answer |
| native tool pipeline | executes its tools (search, grep, read, tally, llm_query, branch, …) and bridged native tools (`bash`, `edit`, MCP tools) with normal approvals |
| custom entries | `raf-state` (fold state, board, documents) and `raf-run` (run totals) persist per branch point |

Pi owns root requests, retries, aborts, and session recording. RAF keeps pi's native tool definitions. If a name already exists, the RAF tool uses a separate name such as `raf_read`. The model still uses `read` in the RAF protocol. RAF sends regular file reads to the active pi built-in and virtual documents to the context store.

## Models

| Tier | Used by | Set where |
|---|---|---|
| root | root AgentFold steps | pi `/model` (native) |
| subagent | `branch` specialists | `/raf` → subagent model + thinking |
| llm | `llm_query` chunk reader | `/raf` → llm_query model (no thinking) |

An empty subagent or reader setting inherits the root model. Reader and branch calls go through pi's provider registry, so auth, base URLs, and custom providers all apply.

## Terminal UI

The dashboard above the editor shows the mode, branch model, and cache hit rate. The rate counts cached input tokens across root, branch, and reader requests since the session branch loaded. A dash means no input tokens have been reported. During a run it shows the current action, active specialists, and reader activity. It switches to a stacked layout in narrow terminals.

```text
◢◤ RAF  ● On  Running · cache hit 72% · ⑂ branch sample       12.0s  ·  Esc stop
◉ branch 2 tasks · 2 active · 1 reader scanning
├─ engine  read src/index.ts
╰─ docs    llm_query Find the configuration keys
3 steps · 2 folds · 25K context
```

- Open `/raf` to change models, limits, or the **this session** switch. Settings save automatically. **On by default** applies to new sessions.
- A countdown replaces the running label during provider backoff. A warning identifies a missing model and its fallback.
- Expand a tool result to inspect the output. Expand the run summary for cache rates, errors, and an answer preview.

## Settings file

`~/.pi/agent/raf.json`:

```json
{
  "enabledByDefault": true,
  "depth": 2,
  "reserve": 0.3,
  "concurrency": 4,
  "branchModel": "zai-coding-cn/glm-5.3-flash",
  "branchThinking": "inherit",
  "readerModel": "zai-coding-cn/glm-5.3-flash",
  "deepStudy": false,
  "indexWorkspace": true
}
```

| Key | Effect |
|---|---|
| `depth` | max `branch` recursion (1–3) |
| `reserve` | reader window fraction kept free (0.10–0.50) |
| `concurrency` | parallel `branch` specialist and `llm_query` chunk calls (1–32) |
| `branchModel` / `branchThinking` | specialist tier |
| `readerModel` | `llm_query` tier |
| `deepStudy` | delegate repository-wide studies to scoped specialists |
| `indexWorkspace` | index workspace files into the context store at run start |

## Notes

- RAF saves the fold state, research board, source paths, and a bounded set of reports. It reloads disk files after a restart. Reader memoization stays in memory.
- A native tool result over ~6k characters is indexed as a context-store document; `write`/`edit` results re-index the changed file.
- pi compaction is cancelled while a RAF turn is active; the engine targets 80% of the root context window.
- When the root ends without an answer, saved specialist reports become the final report instead of an error.

## Verify pi integration

```sh
pnpm --filter @raf/pi-extension test
```

`test/pi-harness.test.ts` runs the real pi CLI in RPC mode against a temporary local provider. It compares the native and disabled requests. It also checks tool dispatch, nested specialists, reader calls, session restart, and the transition back to native pi. No provider credentials are required. Set `RAF_PI_CLI` to an absolute path to another pi `dist/bundle/cli.js` to test that release.
