import { expect, it, vi } from 'vitest';
import type { AssistantMessage, Message, ToolCall } from '@earendil-works/pi-ai';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { DEFAULT_CONFIG } from '../src/config.js';
import { emptyUsage, type ChatModel } from '../src/llm.js';
import { SessionState } from '../src/state.js';
import { RunTracker } from '../src/tracker.js';
import { RafTurn } from '../src/turn.js';

const model = { api: 'openai-completions', provider: 'local', id: 'test', contextWindow: 32000, maxTokens: 4096 } as ChatModel;
const route = { model, spec: 'local/test', thinking: 'off', inherited: false } as const;
function reply(...content: AssistantMessage['content']): AssistantMessage {
  return { role: 'assistant', content, stopReason: content.some(block => block.type === 'toolCall') ? 'toolUse' : 'stop',
    usage: emptyUsage(), model: 'test', api: model.api, provider: model.provider, timestamp: 1 };
}
function call(id: string, name: string): ToolCall {
  return { type: 'toolCall', id, name, arguments: { path: id } };
}
function setup(response: AssistantMessage) {
  const streamSimple = vi.fn(() => ({ result: async () => response }));
  const ctx = { modelRegistry: { streamSimple }, sessionManager: { getSessionId: () => 's' },
    tools: [{ name: 'disabled', parameters: {} }], executeTool: vi.fn() } as unknown as ExtensionToolContext;
  const session = new SessionState();
  const tracker = new RunTracker();
  const turn = new RafTurn({ ctx, session, tracker, config: DEFAULT_CONFIG,
    routes: { root: route, branch: route, reader: route }, shell: true, active: () => ['bash', 'read'], prompt: 'task' });
  return { turn, session, ctx, streamSimple, tracker };
}

it('preserves native batches, images, steering and host declarations without replaying old results', async () => {
  const { turn, session, streamSimple, tracker } = setup(reply({ type: 'text', text: 'remembered' }));
  const history: Message[] = [
    { role: 'system', content: 'rules', toolsAdded: [{ name: 'read', description: 'read a file', parameters: {} }], timestamp: 1 },
    { role: 'user', content: [{ type: 'image', data: 'AA==', mimeType: 'image/png' }], timestamp: 1 },
  ];
  const prepared = await turn.prepareRequest(history);
  expect(prepared[0]).toMatchObject(history[0] ?? {});
  expect(prepared[1]).toEqual(history[1]);
  const batch = reply(call('1', 'read'), call('2', 'read'));
  await turn.acceptResponse(batch);
  expect(tracker.agentTree()[0]?.log.filter(entry => entry.kind === 'tool')).toHaveLength(2);
  history.push(batch, ...['2', '1'].map((toolCallId): Message => ({ role: 'toolResult', toolName: 'read', toolCallId,
    content: [{ type: 'text', text: `result-${toolCallId}`.repeat(60) }], isError: toolCallId === '2', timestamp: 2 })), { role: 'user', content: 'steer', timestamp: 3 });
  expect((await turn.prepareRequest(history)).slice(-4)).toEqual(history.slice(-4));
  await turn.prepareRequest(history);
  expect(streamSimple).toHaveBeenCalledTimes(1);
  const next = reply(call('3', 'read'));
  await turn.acceptResponse(next);
  history.push(next, { role: 'toolResult', toolName: 'read', toolCallId: '3', content: [{ type: 'text', text: 'new result' }], isError: false, timestamp: 4 });
  const request = JSON.stringify(await turn.prepareRequest(history));
  expect(request).toContain('remembered');
  expect(request).toContain('[0] ok: read 1');
  expect(request).toContain('[0] error: read 2');
  expect(request).not.toContain('ok: read 3');
  expect(request).not.toContain('result-1');
  expect(request).toContain('new result');
  expect(request).toContain('steer');
  await turn.acceptResponse(reply({ type: 'text', text: 'done' }));
  turn.finish('done');
  expect(session.rootState?.blocks.map(block => block.from)).toEqual([0, 1]);
  expect(session.rootState?.latest?.observation).toBe('done');
});

it('never dispatches an inactive tool requested by a subagent', async () => {
  const { turn, ctx } = setup(reply(call('1', 'disabled')));
  const result = await turn.command(ctx)(['-p', 'task', '-w'], '');
  expect(result.ok).toBe(false);
  expect(ctx.executeTool).not.toHaveBeenCalled();
  turn.finish('done');
});

it('aborts unfinished background requests and saves their interrupted status', async () => {
  const { turn, ctx, session } = setup(reply());
  let childSignal: AbortSignal | undefined;
  const start = vi.fn((_model: unknown, _context: unknown, options: { signal: AbortSignal }) => {
    childSignal = options.signal;
    return { result: () => new Promise<AssistantMessage>((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }) };
  });
  const toolCtx = { ...ctx, modelRegistry: { streamSimple: start } } as unknown as ExtensionToolContext;
  const command = turn.command(toolCtx);
  expect((await command(['-p', 'task'], '')).ok).toBe(true);
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  turn.finish('aborted');
  expect(childSignal?.aborted).toBe(true);
  expect(session.tasks[0]?.status).toBe('failed');
  expect((await command(['-w', 'a1'], '')).ok).toBe(false);
});

it('bounds oversized tool output without changing the native transcript', async () => {
  const { turn } = setup(reply({ type: 'text', text: 'notes' }));
  const history: Message[] = [{ role: 'user', content: 'task', timestamp: 0 }];
  await turn.prepareRequest(history);
  const batch = reply(call('large', 'read'));
  await turn.acceptResponse(batch);
  const block = { type: 'text' as const, text: 'x'.repeat(200000) };
  history.push(batch, { role: 'toolResult', toolName: 'read', toolCallId: 'large', content: [block], isError: false, timestamp: 2 });
  const prepared = await turn.prepareRequest(history);
  expect(prepared.at(-1)).toMatchObject({ role: 'toolResult', toolCallId: 'large' });
  expect(JSON.stringify(prepared).length).toBeLessThan(100000);
  expect(block.text).toHaveLength(200000);
  turn.finish('done');
});
