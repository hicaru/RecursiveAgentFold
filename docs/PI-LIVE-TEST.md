# Native pi tool test — RAF 0.1.9

## Setup

- pi 1.5.2, macOS, Node 24, local Bash. The test used temporary workspaces and synthetic files. A local relay forwarded streaming requests to `https://api.b.ai/v1/chat/completions`. Only the relay had the provider key.
- Root, children and reader: `deepseek-v4.1-flash`. The test used the `openai-completions` API, a 64000-token context setting, a 2048-token output limit, `--thinking off`, depth 2 and concurrency 3 (1 for nested review).
- Native tools on the wire: `read`, `bash`, `edit`, `write`. No extra tool schema. No MCP server in this test.

The initial model configuration did not send a thinking switch. Five of seven fold requests on the two-file task hit the 512-token limit. One spent all 512 tokens on reasoning. The following **pi model settings** sent `thinking.type: disabled` for this provider. They are not part of the RAF runtime:

```json
{
  "reasoning": true,
  "compat": { "thinkingFormat": "deepseek", "supportsDeveloperRole": false }
}
```

## Results

These are individual runs, not a success-rate estimate. The final five runs below used 88 forwarded requests, including 23 fold calls. All 23 fold responses ended with `stop`. This does not prove that each summary was accurate. The counts exclude exploratory runs.

| Task | Requests | Fold calls | Observed behavior |
| --- | ---: | ---: | --- |
| Two parallel CSV jobs, then a follow-up after a pi restart | 18 | 4 | Both jobs ran concurrently. Correct totals: 433 and 469, total 902. The original April worker answered 511 without reading the files again. |
| Eight ordered reads in one child | 13 | 2 | Nine folds, including one deep fold. All eight tags and values survived in order. |
| Pipe files to a reader, write its answer and read it back | 8 | 1 | The pipeline, `write` and `read` worked. The reader returned 901 twice. The saved answer was wrong. |
| Nested review, edit and run, relay cap 19 | 19 | 5 | The child repeated the review, applied the edit and ran the program. The relay blocked further requests. No final answer. |
| Same task, relay cap 30 | 30 | 11 | Repeated work again. One tool-free reader could not open local files. The child applied the edit and ran the program. No final answer before the cap. |

The last two limits were test controls, not provider errors or RAF depth limits. Running both edited scripts independently produced the expected label and 902. One earlier exploratory run also attempted a filesystem-wide search instead of staying in the fixture directory. Use a restricted workspace for live tests. A working tool call is not proof of a correct answer.

## How to replay the cases

Use `spec.txt` with: `Compute the sum of cents for paid rows only. Keep negative amounts. Report label: LIME-42.` Both CSV files have header `id,cents,status`.

```text
april.csv                 may.csv
101,200,paid              105,377,paid
102,909,void              106,133,paid
103,311,paid              107,222,pending
104,-78,paid              108,-41,paid
```

Ask pi to delegate one file to each of two agents in parallel. Do not supply command syntax. The actual Bash sequence below omits the bodies of the task prompts. The model used shell background jobs as well as the built-in background mode. Shell `wait` only waited for the launchers.

```bash
subagents -p '…april.csv…' & subagents -p '…may.csv…' & wait
subagents -w
# Restart pi with the saved session. Ask the April worker to exclude negative payments from memory.
subagents -l
subagents a1 -p '…' -w
```

For the reader test, ask pi to pipe the three files to a tool-free model. The model used `cat spec.txt april.csv may.csv | subagents -t llm -p '…' -w`. Check numeric answers with a program, not a second copy of the same model.

For the memory test, create `card1.txt` through `card8.txt` with these value and tag pairs: `18 oak`, `21 fig`, `26 ash`, `33 elm`, `42 fir`, `53 yew`, `66 gum`, `81 bay`. Ask one child to use one `read` per step, then return the ordered pairs.

For nested review, start with `total.py` that sums `abs(int(r["cents"]))` for rows where `r["status"] != "void"`. Ask one agent to delegate a read-only review to a child, fix the script with `edit`, then run `python3 total.py april.csv may.csv`.

## Resume check — RAF 0.1.10

The Bash synopsis now uses 192 characters. The host supplies recent call outcomes and task status separately from the reader summary. The test used the two-file case above. It then restarted pi and asked the April worker to exclude negative payments without opening files. The user prompt did not specify command syntax.

The initial status display cut long task labels before their paths differed. The new display shows the difference. The final check replayed the saved first-turn checkpoints with the new request after the prior notes. Both models received `a1 subagent done` for April and `a2 subagent done` for May.

- `qwen3.8-flash` resumed `a1` without `-t llm`. The worker answered 511 from memory. The root also ran `awk` on the file. The whole turn was not read-free.
- `gpt-5.4-mini` answered without a tool call. It did not resume the worker. A visible task ID is not a guarantee of delegation.

The checks used 64 provider requests including exploratory calls. These are individual observations, not a reliability estimate.
