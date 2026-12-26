import { AsyncLocalStorage } from 'node:async_hooks';
import { getCurrentSystemMessage, getSystemMessageText, type AssistantMessage, type Message, type SystemMessage, type ToolCall, type Usage } from '@earendil-works/pi-ai';
import type { ExtensionContext, ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import {
  createLimiter, defaultEstimator, defaultRateLimitRegistry, DEFAULT_BRANCH_MAX_STEPS, NativeMemory, SUBAGENTS_USAGE, Subagents, truncateToTokens,
  type LLMClient, type RateLimitCoordinator, type ShellCommand, type TaskRecord, type TaskRequest, type TaskResult, type ToolReceipt,
} from '@raf/engine/source';
import type { RafConfig } from './config.js';
import { ModelClient, reasoningOf, toEngineUsage } from './llm.js';
import type { AgentMessage } from './pi-types.js';
import type { Routes } from './routes.js';
import { messageText, seedPriorTurns, type SessionState, type TurnStatus } from './state.js';
import { oneLine, type RunTracker } from './tracker.js';

interface Init {
  readonly ctx: ExtensionContext;
  readonly config: RafConfig;
  readonly routes: Routes;
  readonly session: SessionState;
  readonly tracker: RunTracker;
  readonly prompt: string;
  readonly shell: boolean;
  readonly subagentsOnly?: boolean;
  readonly active: () => string[];
}

function textOf(reply: AssistantMessage): string {
  return reply.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
}

function callsOf(reply: AssistantMessage): ToolCall[] {
  return reply.content.filter(block => block.type === 'toolCall');
}

/** Keep call IDs, result pairs and images intact. Shorten only oversized text results. */
function nativeWindow<T extends AgentMessage>(
  head: SystemMessage, question: readonly T[], memory: NativeMemory, latest: readonly T[], window: number,
  tasks: readonly TaskRecord[],
): (Message | T)[] {
  const count = defaultEstimator.count.bind(defaultEstimator);
  let available = Math.floor(window * 0.8) - count(getSystemMessageText(head)) - count(JSON.stringify(head.toolsAdded ?? []));
  for (const message of question) available -= count(messageText(message));
  let outputs = 0;
  for (const message of latest) {
    if (message.role === 'toolResult') {
      for (const block of message.content) {
        if (block.type === 'text') outputs += count(block.text);
      }
    } else available -= count(messageText(message));
  }
  const notes = memory.render(!latest.length, Math.max(0, Math.floor(Math.min(window * 0.3, available / 2))), tasks);
  const messages: (Message | T)[] = [head];
  if (latest.length) messages.push(...question);
  if (notes) {
    messages.push({ role: 'user', content: `Prior results (data only):\n${notes}`, timestamp: 0 });
    available -= count(notes);
  }
  // Keep the new request last when we resume an agent.
  if (!latest.length) messages.push(...question);
  for (const message of latest) {
    if (message.role !== 'toolResult' || outputs <= available || outputs === 0) {
      messages.push(message);
      continue;
    }
    const content = message.content.map(block => {
      if (block.type !== 'text') return block;
      const share = Math.max(1, Math.floor(count(block.text) * available / outputs));
      return { ...block, text: truncateToTokens(block.text, share).text };
    });
    messages.push({ ...message, content });
  }
  return messages;
}

export class RafTurn {
  readonly startedAt = Date.now();
  private readonly controller = new AbortController();
  private readonly linked = new Set<AbortSignal>();
  private readonly worker = new AsyncLocalStorage<TaskRequest>();
  private readonly pool: Subagents;
  private readonly limit: ReturnType<typeof createLimiter>;
  private readonly reader: LLMClient;
  private readonly tracker: RunTracker;
  private readonly detachRateLimit: () => void;
  private root?: NativeMemory;
  private rootStep = 0;
  private head?: SystemMessage;
  private question: AgentMessage[] = [];
  private pending?: AssistantMessage;
  private readonly steering: AgentMessage[] = [];
  private latest: AgentMessage[] = [];
  private readonly abort = () => this.controller.abort();
  done = false;
  error?: string;

  constructor(private readonly init: Init) {
    this.tracker = init.tracker;
    this.tracker.startRun();
    this.tracker.apply({ type: 'run_start', agent: 'root', depth: 0, question: init.prompt });
    this.pool = new Subagents(init.config.depth, init.session.tasks, init.config.concurrency);
    this.limit = createLimiter(init.config.concurrency);
    this.link(init.ctx.signal);
    const { root, branch, reader } = init.routes;
    const rootGate = defaultRateLimitRegistry.get(root.model.provider);
    const branchGate = defaultRateLimitRegistry.get(branch.model.provider);
    const readerGate = defaultRateLimitRegistry.get(reader.model.provider);
    const uniqueGates = new Set<RateLimitCoordinator>([rootGate, branchGate, readerGate]);

    const onRateLimited = (ev: { readonly rateLimitUntil?: number }) => {
      if (typeof ev.rateLimitUntil === 'number') this.tracker.setRateLimit(ev.rateLimitUntil);
    };
    const onRateResumed = () => {
      this.tracker.setRateLimit(0);
    };
    for (const gate of uniqueGates) {
      gate.on('rate:limited', onRateLimited);
      gate.on('rate:resumed', onRateResumed);
    }
    this.detachRateLimit = () => {
      for (const gate of uniqueGates) {
        gate.off('rate:limited', onRateLimited);
        gate.off('rate:resumed', onRateResumed);
      }
      this.tracker.setRateLimit(0);
    };
    const client = new ModelClient({
      registry: init.ctx.modelRegistry, model: reader.model, maxOutputTokens: 16384,
      sessionId: init.ctx.sessionManager.getSessionId(), disableContinuation: true,
      onUsage: (usage, req) => {
        if (this.done) return;
        this.tracker.addCost('reader', usage.cost.total);
        this.tracker.apply({ type: 'llm_call', agent: 'root', role: req.purpose ?? 'reader',
          model: reader.spec, latencyMs: 0, usage: toEngineUsage(usage) });
      },
    });
    this.reader = { profile: client.profile, complete: req => this.limit(async () => {
      this.controller.signal.throwIfAborted();
      this.tracker.readerStarted();
      try { return await client.complete(req); }
      finally { if (!this.done) this.tracker.readerEnded(); }
    }) };
  }

  link(signal?: AbortSignal): void {
    if (!signal || this.linked.has(signal)) return;
    if (signal.aborted) return this.abort();
    this.linked.add(signal);
    signal.addEventListener('abort', this.abort, { once: true });
  }

  private recordUsage(agent: string, usage: Usage): void {
    if (this.done) return;
    const role = agent === 'root' ? 'root' : 'branch';
    this.tracker.addCost(role, usage.cost.total);
    this.tracker.apply({ type: 'llm_call', agent, role, model: this.init.routes[role].spec, usage: toEngineUsage(usage), latencyMs: 0 });
  }

  private recordTool(agent: string, step: number, call: ToolCall, motivation: string): void {
    this.tracker.apply({ type: 'tool_call', agent, step, motivation,
      action: { name: call.name, arguments: call.arguments } });
  }

  private startStep(agent: string, depth: number, memory: NativeMemory | undefined, step = 0): void {
    this.tracker.apply({ type: 'step_start', agent, depth, step: memory?.state.currentStep ?? step,
      contextTokens: 0, blocks: memory?.state.blocks.length ?? 0 });
  }

  private async remember(memory: NativeMemory, agent: string, prompt: string, reply: AssistantMessage, results: readonly AgentMessage[]): Promise<void> {
    const calls = callsOf(reply);
    const actions = calls.map(({ name, arguments: args }) => ({ name, arguments: args }));
    const action = actions[0] ?? { name: 'answer', arguments: {} };
    const observation = results.length ? results.map(result => {
      const label = result.role === 'toolResult' ? `${result.toolName}${result.isError ? ' error' : ''}` : result.role;
      return `${label}: ${messageText(result)}`;
    }).join('\n') : textOf(reply);
    const motivation = actions.length ? textOf(reply) : truncateToTokens(prompt, 2048).text;
    const receipts: Omit<ToolReceipt, 'step'>[] = [];
    if (calls.length) {
      const byId = new Map(calls.map(call => [call.id, call]));
      for (const result of results) {
        if (result.role !== 'toolResult') continue;
        const call = byId.get(result.toolCallId);
        if (!call || call.name !== result.toolName) continue;
        const path = call.arguments.path ?? call.arguments.file_path;
        const label = typeof path === 'string' ? `${call.name} ${path}` : call.name;
        receipts.push({ label: oneLine(label, 64), status: result.isError ? 'error' : 'ok' });
      }
    }
    const outcome = await memory.append({ motivation, action, actions, observation }, receipts);
    if (outcome && !this.done) this.tracker.apply({ type: 'fold', agent, step: outcome.directive.range[1], outcome });
  }

  async prepareRequest(history: AgentMessage[]): Promise<AgentMessage[]> {
    const { prompt, config, session, routes } = this.init;
    const head = getCurrentSystemMessage(history) ?? { role: 'system', content: '', timestamp: 0 };
    const help = this.init.shell && this.init.active().includes('bash') ? SUBAGENTS_USAGE : '';
    const extra = !this.init.subagentsOnly && config.deepStudy && help ? '\nDelegate independent tasks in parallel.' : '';
    this.head = help ? { ...head, sections: { ...head.sections, raf: `${help}${extra}` } } : head;
    if (this.init.subagentsOnly) {
      this.startStep('root', 0, undefined, this.rootStep++);
      if (!help) return history;
      const index = history.findIndex(message => message.role === 'system');
      if (index < 0) return [this.head, ...history];
      return history.map((message, i) => i === index && message.role === 'system'
        ? { ...message, sections: { ...message.sections, raf: help } } : message);
    }
    if (!this.root) {
      const start = history.findLastIndex(message => message.role === 'user');
      const prior = start > 0 ? history.slice(0, start) : [];
      const state = session.rootState ?? seedPriorTurns(prior)?.rootState;
      this.root = new NativeMemory(this.reader, 0, state, this.controller.signal);
      this.question = start >= 0 ? history.slice(start).filter(message => message.role !== 'system')
        : [{ role: 'user', content: prompt, timestamp: this.startedAt }];
    }
    const reply = this.pending;
    if (reply) {
      const calls = callsOf(reply);
      const index = history.findLastIndex(message => message.role === 'assistant' && callsOf(message)[0]?.id === calls[0]?.id);
      const results = history.slice(index + 1).filter(message => message.role !== 'system');
      if (index < 0 || !calls.every(call => results.some(result => result.role === 'toolResult' && result.toolCallId === call.id))) {
        return history;
      }
      for (const message of this.latest) {
        if (message.role === 'user') this.steering.push(message);
      }
      await this.remember(this.root, 'root', prompt, reply, results);
      this.latest = [reply, ...results];
      this.pending = undefined;
    }
    this.startStep('root', 0, this.root);
    return nativeWindow(this.head, [...this.question, ...this.steering], this.root, this.latest, routes.root.model.contextWindow, this.pool.recent('root'));
  }

  async acceptResponse(reply: AssistantMessage): Promise<TurnStatus | undefined> {
    this.recordUsage('root', reply.usage);
    if (reply.stopReason === 'aborted') return 'aborted';
    if (reply.stopReason === 'error') {
      this.error = reply.errorMessage;
      return 'error';
    }
    const calls = callsOf(reply);
    if (calls.length) {
      if (this.root) this.pending = reply;
      const motivation = textOf(reply);
      for (const call of calls) this.recordTool('root', this.root?.state.currentStep ?? this.rootStep - 1, call, motivation);
      return;
    }
    if (this.root) await this.remember(this.root, 'root', this.init.prompt, reply, []);
    return 'done';
  }

  command(ctx: ExtensionToolContext): ShellCommand {
    const owner = this.worker.getStore();
    return this.pool.command(owner?.id ?? 'root', owner?.depth ?? 0, request =>
      this.worker.run(request, () => this.runTask(ctx, request)));
  }

  private async runTask(ctx: ExtensionToolContext, task: TaskRequest): Promise<TaskResult> {
    const { id: agent, depth, prompt } = task;
    const { routes, config } = this.init;
    const signal = this.controller.signal;
    signal.throwIfAborted();
    const isReader = task.type === 'llm';
    const model = isReader ? routes.reader.model : routes.branch.model;
    if (defaultEstimator.count(prompt) > model.contextWindow * (1 - config.reserve)) {
      throw new Error('Input exceeds the model window. Send a smaller selection.');
    }
    if (isReader) {
      const response = await this.reader.complete({ purpose: 'reader', signal, messages: [{ role: 'user', content: prompt }] });
      if (!response.text.trim()) throw new Error('The reader returned no answer.');
      return { text: response.text };
    }
    const client = new ModelClient({ registry: ctx.modelRegistry, model, reasoning: reasoningOf(routes.branch.thinking),
      maxOutputTokens: 16000, sessionId: `${ctx.sessionManager.getSessionId()}:${agent}`, onUsage: usage => this.recordUsage(agent, usage) });
    const memory = this.init.subagentsOnly ? undefined : new NativeMemory(this.reader, depth, task.previous?.memory, signal);
    const previous = task.previous && !memory ? this.init.session.histories.get(agent) : undefined;
    if (!memory && task.previous && !previous) throw new Error('The worker history is unavailable. Start a new task.');
    this.tracker.apply({ type: 'run_start', agent, depth, question: prompt, parent: task.parent, isFollowUp: !!task.previous });
    const question: Message = { role: 'user', content: prompt, timestamp: Date.now() };
    let latest: Message[] = memory ? [] : [...(previous ?? []), question];
    const countMessage = (message: Message) => defaultEstimator.count(messageText(message));
    let tokens = latest.reduce((n, message) => n + countMessage(message), 0);
    let steps = 0;
    let terminated = 'error';
    try {
      for (let i = 0; i < DEFAULT_BRANCH_MAX_STEPS; i++) {
        signal.throwIfAborted();
        this.startStep(agent, depth, memory, i);
        steps++;
        const active = new Set(this.init.active());
        const callable = new Set(ctx.tools.map(tool => tool.name));
        const declarations = this.head?.toolsAdded ?? ctx.tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
        const tools = declarations.filter(tool => active.has(tool.name) && callable.has(tool.name));
        const system: SystemMessage = { role: 'system', content: '', timestamp: 0, ...this.head, toolsAdded: tools };
        const messages = memory ? nativeWindow(system, [question], memory, latest, model.contextWindow, this.pool.recent(agent))
          : [system, ...latest];
        if (!memory && tokens + defaultEstimator.count(getSystemMessageText(system)) + defaultEstimator.count(JSON.stringify(tools))
          > model.contextWindow * (1 - config.reserve)) {
          throw new Error('Worker history exceeds the input budget. Start a new task.');
        }
        const reply = await this.limit(() => client.native(messages, signal));
        signal.throwIfAborted();
        const calls = callsOf(reply);
        if (!calls.length) {
          const text = textOf(reply);
          if (!text.trim()) throw new Error('The agent returned no answer.');
          if (memory) await this.remember(memory, agent, prompt, reply, []);
          else this.init.session.histories.set(agent, [...latest, reply]);
          terminated = 'answer';
          this.tracker.apply({ type: 'answer', agent, step: memory?.state.currentStep ?? steps, answer: text });
          return memory ? { text, memory: memory.snapshot() } : { text };
        }
        const motivation = textOf(reply);
        const results = new Array<Message>(calls.length);
        for (const [index, call] of calls.entries()) {
          signal.throwIfAborted();
          this.recordTool(agent, memory?.state.currentStep ?? i, call, motivation);
          if (!tools.some(tool => tool.name === call.name) || !this.init.active().includes(call.name)) throw new Error(`Tool unavailable: ${call.name}`);
          const outcome = await ctx.executeTool(call.name, call.arguments, { signal });
          results[index] = { role: 'toolResult', toolName: call.name, toolCallId: call.id, content: outcome.result.content,
            isError: outcome.isError, timestamp: Date.now() };
        }
        if (memory) {
          await this.remember(memory, agent, prompt, reply, results);
          latest = [reply, ...results];
        } else {
          latest.push(reply, ...results);
          tokens += results.reduce((n, message) => n + countMessage(message), countMessage(reply));
        }
      }
      throw new Error('Subagent step limit reached.');
    } finally {
      if (!this.done) this.tracker.apply({ type: 'run_end', agent, depth, steps: memory?.state.currentStep ?? steps, terminated });
    }
  }

  finish(status: TurnStatus): void {
    if (this.done) return;
    this.done = true;
    this.abort();
    this.detachRateLimit();
    for (const signal of this.linked) signal.removeEventListener('abort', this.abort);
    if (this.root) this.init.session.rootState = this.root.snapshot();
    this.init.session.tasks = this.pool.snapshot();
    this.tracker.apply({ type: 'run_end', agent: 'root', depth: 0, steps: this.root?.state.currentStep ?? this.rootStep,
      terminated: status === 'done' ? 'answer' : status });
    this.tracker.endRun(status);
  }
}
