import { describe, expect, it } from 'vitest';
import {
  buildCompactionSummary,
  contentText,
  messageText,
  seedPriorTurns,
  SessionState,
} from '../src/state.js';

function user(text: string) {
  return { role: 'user' as const, content: [{ type: 'text' as const, text }], timestamp: 1 };
}
function assistant(text: string) {
  return {
    role: 'assistant' as const,
    content: [{ type: 'text' as const, text }],
    api: 'openai-completions',
    provider: 'p',
    model: 'm',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop' as const,
    timestamp: 2,
  };
}
describe('state', () => {
  it('reads text from content blocks and message objects', () => {
    expect(contentText('plain')).toBe('plain');
    expect(contentText([{ type: 'text', text: 'a' }, { type: 'image', data: '', mimeType: 'image/png' }])).toBe('a\n[image]');
    expect(messageText(user('hi'))).toBe('hi');
    expect(messageText(null)).toBe('');
  });

  it('seeds prior turns into a root fold state', () => {
    const seeded = seedPriorTurns([user('first'), assistant('answer one'), user('second'), assistant('answer two')]);
    expect(seeded?.initialQuestion).toBe('first');
    expect(seeded?.rootState.blocks).toHaveLength(2);
    expect(seeded?.rootState.blocks[0]?.summary).toContain('answer one');
    expect(seeded?.rootState.latest).toBeUndefined();
    expect(seedPriorTurns([user('only')])).toBeUndefined();
  });

  it('round-trips persisted state through snapshot and restore', () => {
    const first = new SessionState();
    first.rootState = { blocks: [{ from: 0, to: 0, summary: 's0' }] };
    first.tasks = [{ id: 'a1', parent: 'root', label: 'First task', status: 'done', type: 'subagent', text: 'ok', memory: first.rootState }];
    const restored = new SessionState();
    restored.restore(JSON.parse(JSON.stringify(first.snapshot('done'))));
    expect(restored.tasks).toEqual(first.tasks);
    expect(buildCompactionSummary(restored)).toBe('s0\na1 subagent done: First task');
  });

  it('keeps recent tool outcomes in compaction but excludes tasks of other parents', () => {
    const session = new SessionState();
    session.restore({ version: 2, rootState: {
      blocks: [{ from: 0, to: 0, summary: 'x'.repeat(13000) }],
      receipts: [{ step: 0, label: 'edit file', status: 'ok' }],
    }, tasks: [{ id: 'a2', parent: 'a1', label: 'private task', status: 'done', type: 'llm', text: 'ok' }] });
    const summary = buildCompactionSummary(session);
    expect(summary).toHaveLength(12000);
    expect(summary).toContain('ok: edit file');
    expect(summary).not.toContain('private task');
  });

  it('ignores broken snapshots', () => {
    const session = new SessionState();
    session.restore({ version: 2, rootState: { blocks: [{ from: 1, to: 1, summary: 'gap' }] }, tasks: [null, {}] });
    expect(session.rootState).toBeUndefined();
    expect(session.tasks).toEqual([]);
    session.restore({ version: 2, rootState: { blocks: [], receipts: [null] } });
    expect(session.rootState).toBeUndefined();
  });
});
