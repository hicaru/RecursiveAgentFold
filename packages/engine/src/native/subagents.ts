import { parseArgs } from 'node:util';
import { createLimiter } from '../util/concurrency.js';
import type { NativeSnapshot } from './memory.js';

export const SUBAGENTS_USAGE = `Bash: subagents -p 'task' [-w] # new: tools + memory
subagents ID -p 'more' -w # same agent
cat file | subagents -t llm -p 'ask' -w # once, no files/tools/memory
-w [ID] wait; -l list; -h help`;

export const SUBAGENTS_HELP = `subagents [ID] -p 'task' [-t subagent|llm] [-w]
  -t subagent  Use tools and memory (default). Resume by ID.
  -t llm       Ask once. No tools, file access or memory. Pipe file contents to stdin.
  -w           Wait for the answer. Without -w, print the task ID.
subagents ID -p 'more' -w  Resume a completed subagent. Omit -t.
subagents -l               List tasks.
subagents -w [ID]          Wait for one task or all tasks.
subagents -h               Show help.`;

const OPTIONS = Object.freeze({
  prompt: { type: 'string', short: 'p' }, type: { type: 'string', short: 't' },
  wait: { type: 'boolean', short: 'w' }, list: { type: 'boolean', short: 'l' }, help: { type: 'boolean', short: 'h' },
} as const);

export interface TaskResult {
  readonly text: string;
  readonly memory?: NativeSnapshot;
}
export interface TaskRequest {
  readonly id: string;
  readonly parent: string;
  readonly depth: number;
  readonly type: 'llm' | 'subagent';
  readonly prompt: string;
  readonly previous?: TaskResult;
}
export interface TaskRecord extends TaskResult {
  readonly id: string;
  readonly parent: string;
  readonly type: TaskRequest['type'];
  readonly label: string;
  readonly status: 'running' | 'done' | 'failed';
}
export interface ShellReply {
  readonly ok: boolean;
  readonly text: string;
}
export type ShellCommand = (args: string[], input: string) => Promise<ShellReply>;

const RECENT_TASKS = 4;

export function recentTasks(records: readonly TaskRecord[], parent: string): readonly TaskRecord[] {
  const recent: TaskRecord[] = [];
  for (let i = records.length - 1; i >= 0 && recent.length < RECENT_TASKS; i--) {
    const task = records[i];
    if (task?.parent === parent) recent.push(task);
  }
  return recent.reverse();
}

export class Subagents {
  private readonly jobs = new Map<string, TaskRecord>();
  private readonly recentByParent = new Map<string, readonly string[]>();
  private readonly running = new Map<string, Promise<TaskRecord>>();
  private readonly lanes = new Map<string, ReturnType<typeof createLimiter>>();
  private next = 1;

  constructor(private readonly maxDepth: number, records: readonly TaskRecord[] = [], private readonly concurrency = 8) {
    for (const record of records) {
      this.register(record);
      this.next = Math.max(this.next, Number(record.id.slice(1)) + 1);
    }
  }

  private register(job: TaskRecord): void {
    this.jobs.delete(job.id);
    this.jobs.set(job.id, job);
    const recent = this.recentByParent.get(job.parent) ?? [];
    const ids = [...recent.filter(id => id !== job.id), job.id];
    this.recentByParent.set(job.parent, ids.slice(-RECENT_TASKS));
  }

  recent(parent: string): readonly TaskRecord[] {
    const ids = this.recentByParent.get(parent) ?? [];
    return ids.flatMap(id => {
      const job = this.jobs.get(id);
      return job?.parent === parent ? job : [];
    });
  }

  snapshot(): TaskRecord[] {
    return Array.from(this.jobs.values(), job => job.status === 'running'
      ? { ...job, status: 'failed', text: 'Task interrupted.' } : job);
  }

  command(parent: string, depth: number, run: (request: TaskRequest) => Promise<TaskResult>): ShellCommand {
    // A waiting parent must not hold the last slot for its own children.
    const limit = this.lanes.get(parent) ?? createLimiter(this.concurrency);
    this.lanes.set(parent, limit);
    return async (args, input) => {
      try {
        const { values, positionals } = parseArgs({ args, options: OPTIONS, allowPositionals: true });
        const [id] = positionals;
        if (values.help || args.length === 0) return { ok: true, text: SUBAGENTS_HELP };
        const own = () => [...this.jobs.values()].filter(job => job.parent === parent);
        const prior = id === undefined ? undefined : this.jobs.get(id);
        if (positionals.length > 1 || (values.type !== undefined && !values.prompt)) throw new Error('Check arguments with subagents -h.');
        if (id !== undefined && prior?.parent !== parent) throw new Error(`Unknown task: ${id}`);
        if (values.list) {
          if (values.prompt !== undefined || values.wait || id) throw new Error('Use -l alone.');
          return { ok: true, text: own().map(job => `${job.id}\t${job.type}\t${job.status}\t${job.label}`).join('\n') || 'No tasks.' };
        }
        if (values.prompt === undefined) {
          if (!values.wait) throw new Error('Use -p, -l or -w.');
          const results = await Promise.all((prior ? [prior] : own()).map(job => this.running.get(job.id) ?? job));
          return { ok: results.every(job => job.status === 'done'),
            text: results.map(job => prior ? job.text : `${job.id}: ${job.text}`).join('\n') };
        }
        const type = values.type ?? 'subagent';
        if (type !== 'subagent' && type !== 'llm') throw new Error('Use -t subagent or -t llm.');
        if (!values.prompt.trim()) throw new Error('Provide a non-empty prompt.');
        if (prior?.type === 'llm') throw new Error('LLM calls have no memory. Start a new task without an ID.');
        if (prior && prior.status !== 'done') throw new Error(`Task ${prior.id} is ${prior.status}. Only completed subagents can resume.`);
        if (prior && type === 'llm') throw new Error(`To resume, omit -t llm: subagents ${prior.id} -p 'more' -w`);
        if (type === 'subagent' && depth >= this.maxDepth) throw new Error('Subagent depth limit reached.');
        const taskId = id ?? `a${this.next++}`;
        const job: TaskRecord = { id: taskId, parent, type, label: values.prompt.replace(/\s+/g, ' ').slice(0, 256), status: 'running', text: '' };
        const prompt = input ? [values.prompt, '\n\nStandard input:\n', input].join('') : values.prompt;
        this.register(job);
        const pending = limit(async () => run({ id: taskId, parent, depth: depth + 1, type, prompt, previous: prior }))
          .then((answer): TaskRecord => ({ ...job, ...answer, status: 'done' }),
            (error: unknown): TaskRecord => ({ ...job, status: 'failed', text: error instanceof Error ? error.message : String(error) }))
          .then(result => {
            this.jobs.set(taskId, result);
            this.running.delete(taskId);
            return result;
          });
        this.running.set(taskId, pending);
        if (!values.wait) return { ok: true, text: `Started ${taskId}` };
        const result = await pending;
        return { ok: result.status === 'done', text: result.text };
      } catch (error) {
        return { ok: false, text: error instanceof Error ? error.message : String(error) };
      }
    };
  }
}
