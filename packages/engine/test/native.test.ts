import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { NativeMemory, ScriptedLLM, SUBAGENTS_HELP, SUBAGENTS_USAGE, Subagents, withSubagents, type TaskRequest } from '../src/index.js';

const step = (observation: string) => ({ action: { name: 'read', arguments: {} }, motivation: 'check', observation });

it('folds in the background and preserves a gap-free partition and the raw latest result', async () => {
  const reader = new ScriptedLLM((_, i) => `notes ${i}`);
  const memory = new NativeMemory(reader, 1);
  for (let i = 0; i < 8; i++) {
    const observation = `raw ${i} `.repeat(100);
    const result = await memory.append(step(observation));
    expect(memory.state.latest?.step).toBe(i);
    expect(memory.state.latest?.observation).toBe(observation);
    expect(memory.render(false, 1000)).not.toContain('raw');
    if (i === 7) expect(result?.kind).toBe('deep');
    else if (i > 0) expect(result?.kind).toBe('granular');
  }
  expect(memory.state.blocks).toEqual([{ from: 0, to: 6, summary: 'notes 6' }]);
  expect(reader.calls[6]?.messages[1]?.content).toContain('notes 0');
  expect(reader.calls[6]?.messages[1]?.content).toContain('raw 6');
});

it('keeps small receipts exact and still merges them at the deep fold boundary', async () => {
  const reader = new ScriptedLLM(() => 'combined');
  const memory = new NativeMemory(reader, 1);
  for (let i = 0; i < 6; i++) await memory.append(step(`Started a${i}`));
  expect(reader.calls).toHaveLength(0);
  expect(memory.render(false, 512)).toContain('Started a0');
  await memory.append(step('next'));
  expect(reader.calls).toHaveLength(1);
  expect(reader.calls[0]?.messages[1]?.content).toContain('Started a5');
  expect((await memory.append(step('last')))?.kind).toBe('deep');
  expect(memory.state.blocks).toEqual([{ from: 0, to: 6, summary: 'combined' }]);
});

it('keeps tool outcomes outside lossy deep folds and restores them with the memory', async () => {
  const reader = new ScriptedLLM(() => 'compressed');
  const memory = new NativeMemory(reader, 1);
  const results = [{ status: 'ok', label: 'edit index.ts' }, { status: 'error', label: 'read missing.ts' }] as const;
  await memory.append(step('large output '.repeat(100)), results);
  expect(memory.render(false, 1000)).toBe('');
  for (let i = 1; i <= 7; i++) await memory.append(step(`result ${i}`));
  expect(memory.state.blocks).toEqual([{ from: 0, to: 6, summary: 'compressed' }]);
  const restored = new NativeMemory(reader, 1, memory.snapshot());
  const notes = restored.render(false, 512);
  expect(notes).toContain('[0] ok: edit index.ts');
  expect(notes).toContain('[0] error: read missing.ts');
  expect(notes).not.toContain('large output');
  expect(reader.calls.every(call => !JSON.stringify(call.messages).includes('edit index.ts'))).toBe(true);
  for (let i = 0; i < 15; i++) await restored.append(step('new'), [{ status: 'ok', label: `read ${i}` }]);
  expect(restored.snapshot().receipts).toHaveLength(12);
  expect(restored.render(true, 512)).not.toContain('missing.ts');
});

it('keeps the latest task state per parent without copying task results into the log', async () => {
  const pool = new Subagents(2);
  const root = pool.command('root', 0, async () => ({ text: 'private result' }));
  const child = pool.command('a1', 1, async () => { throw new Error('offline'); });
  for (let i = 0; i < 6; i++) await root(['-p', `task ${i}`, '-w'], 'private input');
  await child(['-p', 'child task', '-w'], '');
  expect(pool.recent('a1')[0]?.status).toBe('failed');
  expect(pool.recent('root').map(job => job.id)).toEqual(['a3', 'a4', 'a5', 'a6']);
  expect(await root(['a1', '-t', 'llm', '-p', 'bad'], '')).toMatchObject({ ok: false, text: expect.stringContaining("subagents a1 -p") });
  await root(['a1', '-p', 'follow-up', '-w'], '');
  const restored = new Subagents(2, pool.snapshot());
  expect(restored.recent('root')).toEqual(pool.recent('root'));
  const memory = new NativeMemory(new ScriptedLLM(() => ''), 0);
  const text = memory.render(false, 512, restored.recent('root'));
  expect(text).toContain('a1 subagent done: follow-up');
  expect(text).not.toMatch(/private|child task|task 0/);
  expect(memory.render(false, 2, restored.recent('root'))).toBe('');
});

it('distinguishes sibling tasks with a long common prefix', async () => {
  const pool = new Subagents(1);
  const command = pool.command('root', 0, async () => ({ text: 'ok' }));
  const prefix = 'Check the contents of '.repeat(6);
  for (const file of ['first.ts', 'second.ts']) await command(['-p', `${prefix}${file}`, '-w'], '');
  const memory = new NativeMemory(new ScriptedLLM(() => ''), 0);
  const text = memory.render(false, 512, pool.recent('root'));
  expect(text).toContain('first.ts');
  expect(text).toContain('second.ts');
  expect(text).not.toContain(prefix);
});

it('rejects summaries that expand the log or exhaust their output budget', async () => {
  const reader = new ScriptedLLM((_, i) => i === 0 ? 'long'.repeat(500) : { text: 'partial', finishReason: 'length' });
  const memory = new NativeMemory(reader, 0);
  for (const value of ['alpha', 'bravo', 'next']) await memory.append(step(value.repeat(100)));
  expect(reader.calls).toHaveLength(2);
  expect(memory.state.blocks[0]?.summary).toContain('alpha');
  expect(memory.state.blocks[1]?.summary).toContain('bravo');
});

it('keeps full command help out of the model prompt', async () => {
  expect(SUBAGENTS_USAGE.length).toBeLessThanOrEqual(200);
  expect(SUBAGENTS_USAGE).toContain('subagents -t llm -p');
  expect(SUBAGENTS_USAGE).toContain('tools + memory');
  expect(SUBAGENTS_USAGE).toContain('no files/tools/memory');
  const command = new Subagents(1).command('root', 0, async () => ({ text: '' }));
  expect(await command(['-h'], '')).toEqual({ ok: true, text: SUBAGENTS_HELP });
});

it('uses local notes if the reader fails and never retracts earlier blocks on failure', async () => {
  const memory = new NativeMemory(new ScriptedLLM(() => { throw new Error('offline'); }), 1);
  for (let i = 0; i < 8; i++) await memory.append(step(`raw ${i}`));
  expect(memory.state.blocks).toHaveLength(7);
  expect(memory.state.blocks[6]?.summary).toContain('raw 6');
});

it('keeps tasks across shell invocations, isolates parents and continues only completed agents', async () => {
  const pool = new Subagents(1);
  let release = () => {};
  const wait = new Promise<void>(resolve => { release = resolve; });
  const run = async (task: TaskRequest) => {
    await wait;
    return { text: [task.previous?.text, task.prompt].join(' ').trim() };
  };
  const root = pool.command('root', 0, run);
  const child = pool.command('a1', 1, run);
  expect(await root(['-p', 'one'], '')).toEqual({ ok: true, text: 'Started a1' });
  expect((await root(['-l'], '')).text).toContain('running');
  expect(pool.recent('root')[0]?.status).toBe('running');
  expect((await root(['a1', '-p', 'busy'], '')).ok).toBe(false);
  expect((await child(['-w', 'a1'], '')).ok).toBe(false);
  expect((await child(['-p', 'too deep'], '')).ok).toBe(false);
  expect((await child(['-p', 'allowed', '-t', 'llm'], '')).ok).toBe(true);
  release();
  expect(await root(['-w'], '')).toEqual({ ok: true, text: 'a1: one' });
  expect(pool.recent('root')[0]?.status).toBe('done');
  expect(await child(['a2', '-p', 'resume'], '')).toMatchObject({ ok: false, text: expect.stringContaining('no memory') });
  const resumed = new Subagents(1, pool.snapshot()).command('root', 0, run);
  expect(await resumed(['a1', '-p', 'two', '-w'], '')).toEqual({ ok: true, text: 'one two' });
  expect((await resumed(['-t', 'unknown', '-p', 'invalid'], '')).ok).toBe(false);
  expect((await resumed(['-w', 'a2'], '')).ok).toBe(false);
});

it.skipIf(process.platform === 'win32')('uses a real CLI, stdin, stdout and nonzero exits without changing the host PATH', async () => {
  const command = new Subagents(1).command('root', 0, async task => ({ text: task.prompt }));
  const path = process.env.PATH;
  let dir = '';
  await withSubagents(command, async bin => {
    dir = bin;
    const shell = (source: string) => promisify(execFile)('bash', ['-c', source], { env: { ...process.env, PATH: `${bin}:${path}` } });
    expect((await shell(`printf 'a & b' | subagents -t llm -p 'hello world' -w | tail -1`)).stdout).toBe('a & b\n');
    expect((await shell('subagents --help')).stdout).toContain('subagents -w');
    await expect(shell('subagents -w missing')).rejects.toMatchObject({ code: 1, stderr: 'Unknown task: missing\n' });
  });
  expect(existsSync(dir)).toBe(false);
  expect(process.env.PATH).toBe(path);
});
