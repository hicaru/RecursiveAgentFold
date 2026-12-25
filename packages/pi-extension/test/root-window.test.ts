import type { AssistantMessage, ImageContent, Message } from '@earendil-works/pi-ai';
import type { ChatMessage } from '@raf/engine/source';
import { describe, expect, it } from 'vitest';
import { emptyUsage, type ChatModel } from '../src/llm.js';
import { RootWindow } from '../src/root-window.js';

const model = Object.freeze({
  id: 'root', input: ['text', 'image'], provider: 'test', api: 'openai-responses', contextWindow: 128000,
  cost: { input: 8, cacheRead: 0.4, output: 40, cacheWrite: 0 },
}) as unknown as ChatModel;

function input(step: number, references = 'catalog', observation = 'lines'): ChatMessage[] {
  return [{ role: 'system', content: 'instructions' }, {
    role: 'user', content: `folded ${step} ${references} ${observation}`,
    continuation: { step, references, observation, instruction: `Step ${step}.` },
  }];
}

function answer(cached = 0): AssistantMessage {
  return {
    role: 'assistant', content: [{ type: 'text', text: 'inspect', textSignature: 'signed' }],
    api: model.api, provider: model.provider, model: model.id, timestamp: 1, stopReason: 'stop',
    usage: { ...emptyUsage(), input: 30000 - cached, cacheRead: cached, output: 400, totalTokens: 30400 },
  };
}

describe('root prefix window', () => {
  it('keeps signed replies, skips unchanged references and discards history on a weak hit', () => {
    const window = new RootWindow();
    const first = window.prepare(input(28), model);
    const reply = answer();
    window.accept(reply, 28);
    const second = window.prepare(input(29), model);
    expect(second.slice(0, 3)).toEqual([...first, reply]);
    expect(second.at(-1)?.content).not.toContain('catalog');
    window.accept(answer(29952), 29);
    const third = window.prepare(input(30, 'updated list'), model);
    expect(third.slice(0, second.length)).toEqual(second);
    expect(third.at(-1)?.content).toContain('updated list');
    window.accept(answer(13056), 30);
    const reset = window.prepare(input(31), model);
    expect(reset).toHaveLength(2);
    expect(reset[1]?.content).toContain('folded 31');
  });

  it('pairs native results with provider IDs and uses only bounded text on truncation', () => {
    const window = new RootWindow();
    const reply: AssistantMessage = { ...answer(), stopReason: 'toolUse', content: [
      { type: 'toolCall', id: 'call_original', name: 'read', arguments: { path: 'sample' } },
    ] };
    const results = [{ name: 'read', text: 'lines', isError: false }];
    window.prepare(input(0), model);
    window.accept(reply, 0);
    const next = window.prepare(input(1), model, [], results);
    expect(next[2]).toEqual(reply);
    expect(next[3]).toMatchObject({ role: 'toolResult', toolCallId: 'call_original' });
    expect(next[4]?.content).not.toContain('lines');
    window.clear();
    window.prepare(input(0), model);
    window.accept(reply, 0);
    const truncated = window.prepare(input(1, 'catalog', 'short'), model, [], results);
    expect(truncated[2]).toEqual(reply);
    expect(truncated[3]).toMatchObject({ toolCallId: 'call_original', content: [{ type: 'text', text: 'short' }] });
    window.clear();
    window.prepare(input(0), model);
    window.accept(reply, 0);
    const mixed = window.prepare(input(1, 'catalog', 'short'), model, [], []);
    expect(JSON.stringify(mixed.slice(2))).not.toContain('call_original');
    expect(mixed.at(-1)?.content).toContain('short');
  });

  it('keeps a six-image batch over alternating tool and text steps and only sends new images', () => {
    const window = new RootWindow();
    const frames = Array.from({ length: 6 }, (_, n): ImageContent => ({ type: 'image', mimeType: 'image/jpeg', data: `frame-${n}` }));
    const images = (messages: readonly Message[]) => messages.flatMap((message) =>
      message.role === 'user' && Array.isArray(message.content) ? message.content.filter((part) => part.type === 'image') : []);
    let previous: Message[] = [];
    for (let step = 0; step <= 16; step++) {
      const batch = step >= 7 && step % 2 === 1 ? frames.map((frame) => ({ ...frame })) : [];
      const current = window.prepare(input(step), model, batch);
      expect(current.slice(0, previous.length)).toEqual(previous);
      expect(images(current)).toEqual(step >= 7 ? frames : []);
      if (step > 7 && batch.length) expect(current.at(-1)?.content).toContain('#1, #2, #3, #4, #5, #6');
      const reply = answer();
      const promptTokens = 30000 + 3500 * step;
      window.accept({ ...reply, usage: { ...reply.usage, input: 3500, cacheRead: promptTokens - 3500 } }, step);
      previous = current;
    }
    const changed: ImageContent = { type: 'image', mimeType: 'image/jpeg', data: 'changed' };
    const last = window.prepare(input(17), model, [changed, ...frames]);
    expect(images(last)).toEqual([...frames, changed]);
    expect(JSON.stringify(last.at(-1))).toContain('#7, #1, #2, #3, #4, #5, #6');
    window.clear();
    expect(images(window.prepare(input(18), model, frames))).toEqual(frames);
  });

  it('preserves prompt images and resends current tool images after a budget reset', () => {
    const window = new RootWindow();
    const prompt = input(0);
    const user = prompt[1];
    if (!user) throw new Error('Missing user input');
    prompt[1] = { ...user, attachments: [{ kind: 'image', mimeType: 'image/png', data: 'A' }] };
    const first = window.prepare(prompt, model);
    window.accept(answer(), 0);
    const image: ImageContent = { type: 'image', mimeType: 'image/jpeg', data: 'B' };
    const second = window.prepare(input(1), model, [image]);
    expect(second.slice(0, 2)).toEqual(first);
    expect(JSON.stringify(second)).toContain('image/png');
    const reply = answer();
    window.accept({ ...reply, usage: { ...reply.usage, input: 5000, cacheRead: 150000 } }, 1);
    const reset = window.prepare(input(2), { ...model, contextWindow: 272000 }, [image]);
    expect(reset).toHaveLength(2);
    expect(reset[1]?.content).toContainEqual(image);
  });

  it('resets for explicit cache blocks, a tight budget, and long runs', () => {
    for (const route of [{ ...model, contextWindow: 32000 }, { ...model, api: 'anthropic-messages' }] as const) {
      const window = new RootWindow();
      window.prepare(input(0), route);
      window.accept(answer(), 0);
      expect(window.prepare(input(1), route)).toHaveLength(2);
    }
    const window = new RootWindow();
    for (let step = 0; step <= 25; step++) {
      const next = window.prepare(input(step), model);
      if (step === 25) expect(next).toHaveLength(2);
      window.accept(answer(29440), step);
    }
  });
});
