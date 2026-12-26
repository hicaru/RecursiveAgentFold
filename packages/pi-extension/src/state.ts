import type { Message } from '@earendil-works/pi-ai';
import { FoldState, recentStatus, recentTasks, type NativeSnapshot, type TaskRecord } from '@raf/engine/source';
import type { AgentMessage } from './pi-types.js';

export const ENTRY_STATE = 'raf-state';
export const ENTRY_MODE = 'raf-mode';
export const ENTRY_RUN = 'raf-run';
export type TurnStatus = 'done' | 'aborted' | 'error';

interface PersistedState {
  readonly version: 2;
  readonly status: TurnStatus;
  readonly rootState?: NativeSnapshot;
  readonly tasks: readonly TaskRecord[];
  readonly histories?: Readonly<Record<string, readonly Message[]>>;
}

export class SessionState {
  rootState?: NativeSnapshot;
  tasks: readonly TaskRecord[] = [];
  readonly histories = new Map<string, readonly Message[]>();

  restore(data: unknown): void {
    if (!data || typeof data !== 'object' || !('version' in data) || data.version !== 2) return;
    if ('rootState' in data && validMemory(data.rootState)) this.rootState = data.rootState;
    if ('tasks' in data && Array.isArray(data.tasks)) {
      this.tasks = data.tasks.filter((job): job is TaskRecord => job && typeof job.id === 'string' && /^a\d+$/.test(job.id) &&
        typeof job.parent === 'string' && typeof job.label === 'string' && typeof job.text === 'string' &&
        (job.status === 'done' || job.status === 'failed') && (job.type === 'llm' || job.type === 'subagent') &&
        (job.memory === undefined || validMemory(job.memory)));
    }
    this.histories.clear();
    if ('histories' in data && data.histories && typeof data.histories === 'object') {
      const histories = data.histories as Record<string, unknown>;
      for (const task of this.tasks) {
        const messages = histories[task.id];
        if (task.type === 'subagent' && task.status === 'done' && Array.isArray(messages) &&
          messages.every(m => m && ['user', 'assistant', 'toolResult'].includes(m.role) &&
            (Array.isArray(m.content) || (m.role === 'user' && typeof m.content === 'string')))) {
          this.histories.set(task.id, messages);
        }
      }
    }
  }

  snapshot(status: TurnStatus): PersistedState {
    return { version: 2, status, rootState: this.rootState, tasks: this.tasks,
      ...(this.histories.size ? { histories: Object.fromEntries(this.histories) } : {}) };
  }
}

function validMemory(value: unknown): value is NativeSnapshot {
  if (!value || typeof value !== 'object' || !('blocks' in value) || !Array.isArray(value.blocks)) return false;
  let next = 0;
  for (const block of value.blocks) {
    if (block?.from !== next || !Number.isSafeInteger(block.to) || block.to < next || typeof block.summary !== 'string') return false;
    next = block.to + 1;
  }
  const { receipts, latest } = value as NativeSnapshot;
  if (receipts !== undefined && (!Array.isArray(receipts) || !receipts.every(item =>
    Number.isSafeInteger(item?.step) && item.step >= 0 && item.step < next + (latest ? 1 : 0) &&
    typeof item.label === 'string' && (item.status === 'ok' || item.status === 'error')))) return false;
  return latest === undefined || (latest?.step === next && typeof latest.observation === 'string' &&
    typeof latest.motivation === 'string' && typeof latest.action?.name === 'string' &&
    (latest.actions === undefined || (Array.isArray(latest.actions) && latest.actions.every(action => typeof action?.name === 'string'))));
}

export function buildCompactionSummary(session: SessionState): string {
  const state = session.rootState;
  if (!state) return '';
  const notes = state.blocks.map(block => block.summary);
  if (state.latest) notes.push(state.latest.motivation, state.latest.observation);
  const status = recentStatus(state.receipts ?? [], recentTasks(session.tasks, 'root'));
  if (status) notes.push(status);
  return notes.join('\n').slice(-12000);
}

/** Text of any message-like object's content blocks. */
export function messageText(message: unknown): string {
  if (message === null || typeof message !== 'object') return '';
  return contentText((message as { content?: unknown }).content);
}

/** Text of message content blocks. Images and files become placeholders. */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    const rec = block as Record<string, unknown>;
    if (rec.type === 'text' && typeof rec.text === 'string') parts.push(rec.text);
    else if (rec.type === 'image') parts.push('[image]');
    else if (rec.type === 'toolCall' && typeof rec.name === 'string') {
      parts.push(`[tool call ${rec.name}] ${JSON.stringify(rec.arguments ?? {})}`);
    }
  }
  return parts.join('\n').trim();
}

/** Seed a root fold state from prior question/answer turns of a conversation. */
export function seedPriorTurns(
  messages: readonly AgentMessage[],
): { readonly initialQuestion: string; readonly rootState: NativeSnapshot } | undefined {
  const pairs: { question: string; answer: string }[] = [];
  let question: string | undefined;
  let answer = '';
  for (const message of messages) {
    if (message.role === 'user') {
      const text = messageText(message);
      if (text === '') continue;
      if (question !== undefined && answer !== '') pairs.push({ question, answer });
      question = text;
      answer = '';
    } else if (message.role === 'assistant') {
      const text = message.content
        .filter((block) => block.type === 'text')
        .map((block) => (block.type === 'text' ? block.text.trim() : ''))
        .filter((t) => t !== '')
        .join('\n');
      if (text !== '') answer = text;
    }
  }
  if (question !== undefined && answer !== '') pairs.push({ question, answer });
  const first = pairs[0];
  if (first === undefined) return undefined;
  const seeded = new FoldState();
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    if (pair === undefined) continue;
    const step = seeded.currentStep;
    const q = pair.question.replace(/\s+/g, ' ').trim().slice(0, 120);
    const a = pair.answer.replace(/\s+/g, ' ').trim().slice(0, 600);
    seeded.setLatest({ step, motivation: `Turn ${i + 1}: ${q}`, action: { name: 'answer', arguments: {} }, observation: a });
    seeded.applyFold({ range: [step, step], summary: `Turn ${i + 1} (${q}): ${a}` });
  }
  return { initialQuestion: first.question, rootState: seeded.snapshot() };
}
