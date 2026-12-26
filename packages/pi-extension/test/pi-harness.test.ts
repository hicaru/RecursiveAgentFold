import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUBAGENTS_HELP, SUBAGENTS_USAGE } from '@raf/engine/source';
import { RpcClient } from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';

interface RequestBody {
  readonly model: string;
  readonly messages: readonly { readonly role: string; readonly content: unknown }[];
  readonly tools?: readonly unknown[];
}

const cliPath = process.env.RAF_PI_CLI ?? fileURLToPath(new URL('./bundle/cli.js', import.meta.resolve('@earendil-works/pi-coding-agent')));
it.each(['raf', 'subagents'])('runs the real pi tool loop and resumes a worker with %s', async mode => {
  const extension = fileURLToPath(new URL(`../${mode}.ts`, import.meta.url));
  const only = mode === 'subagents';
  const dir = mkdtempSync(join(tmpdir(), 'raf-rpc-'));
  const cwd = join(dir, 'workspace');
  const requests: RequestBody[] = [];
  function tool(name: string, args: object) {
    return { tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
  }
  const root = [
    'Native response', 'Native response',
    () => tool('read', { path: 'note.txt' }),
    () => tool('bash', { command: "subagents -p 'Check this word'" }),
    () => tool('bash', { command: 'subagents -l; subagents -w a1' }),
    'folded-result',
    () => tool('bash', { command: "subagents a1 -p 'Verify again' -w" }),
    'follow-up complete', 'Back to native', 'Still native', 'Resumed RAF',
  ];
  const specialist = [
    () => tool('write', { path: 'check.txt', content: 'written by specialist' }),
    () => tool('bash', { command: "cat note.txt | subagents -t llm -p 'Find the word' -w" }),
    () => tool('bash', { command: "subagents -p 'Nested check' -w" }),
    () => tool('bash', { command: "subagents -p 'Over limit' -w" }),
    'nested-result', 'specialist-result', 'second-result',
  ];
  const server = createServer((req, res) => {
    const parts: string[] = [];
    req.setEncoding('utf8');
    req.on('data', (part: string) => parts.push(part));
    req.on('end', () => {
      try {
        const body: RequestBody = JSON.parse(parts.join(''));
        requests.push(body);
        const response = body.model === 'reader'
          ? (body.messages[0]?.role === 'system' ? 'folded-note' : 'reader-result')
          : (body.model === 'root' ? root : specialist).shift();
        const content = typeof response === 'function' ? response() : response;
        if (content === undefined) throw new Error('Unexpected model request');
        const chunk = {
          id: 'test', object: 'chat.completion.chunk', created: 1, model: body.model,
          choices: [{ index: 0, delta: { role: 'assistant', ...(typeof content === 'string' ? { content } : content) }, finish_reason: typeof content === 'string' ? 'stop' : 'tool_calls' }],
          usage: { prompt_tokens: 7000, completion_tokens: 200, total_tokens: 7200,
            prompt_tokens_details: { cached_tokens: 6000 } },
        };
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      } catch {
        res.writeHead(400).end();
      }
    });
  });
  const client = (...args: string[]) => new RpcClient({
    cliPath, cwd, model: 'local/root',
    env: { HOME: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: '1' },
    args: ['-ne', '-ns', '-np', '-nc', '--append-system-prompt', 'Keep this instruction.', ...args],
  });
  const baseline = client('--no-session');
  let pi = client('-e', extension);
  let resumed: RpcClient | undefined;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test server port');
    const local = {
      baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'local',
      models: ['root', 'specialist', 'reader'].map((id) => ({ id, contextWindow: 128000, maxTokens: 16384 })),
    };
    mkdirSync(cwd);
    writeFileSync(join(cwd, 'note.txt'), 'file-content-marker '.repeat(30));
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { local } }));
    writeFileSync(join(dir, 'raf.json'), JSON.stringify({ enabledByDefault: false, depth: 2, concurrency: 1, branchModel: 'local/specialist', readerModel: 'local/reader' }));
    await baseline.start();
    await baseline.promptAndWait('Hello', undefined, 10000);
    await baseline.stop();
    await pi.start();
    await pi.promptAndWait('Hello', undefined, 10000);
    expect(requests).toHaveLength(2);
    if (only) {
      expect(requests[1]?.messages.slice(1)).toEqual(requests[0]?.messages.slice(1));
      expect(requests[1]?.messages[0]?.content).toContain(SUBAGENTS_USAGE);
    } else expect(requests[1]?.messages).toEqual(requests[0]?.messages);
    expect(requests[1]?.tools).toEqual(requests[0]?.tools);
    if (!only) expect(await pi.prompt('/raf on')).toBe('handled');
    const events = await pi.promptAndWait('Check the note.', undefined, 10000);
    const roots = () => requests.filter(r => r.model === 'root');
    const workers = () => requests.filter(r => r.model === 'specialist');
    for (const request of [...roots().slice(2), ...workers()]) {
      const system = String(request.messages[0]?.content);
      expect(system.split(SUBAGENTS_USAGE)).toHaveLength(2);
      expect(system).not.toContain(SUBAGENTS_HELP);
    }
    expect(roots()[2]?.tools).toEqual(requests[0]?.tools);
    expect(JSON.stringify(roots()[3]?.messages)).toContain('file-content-marker');
    expect(JSON.stringify(roots()[4]?.messages)).toContain('Started a1');
    const last = JSON.stringify(roots()[5]?.messages);
    if (only) {
      expect(last).toContain('file-content-marker');
      expect(last).not.toContain('Prior results');
      expect(last).not.toContain('folded-note');
    } else {
      expect(last).toContain('folded-note');
      expect(last).not.toContain('file-content-marker');
    }
    expect(JSON.stringify(workers()[0]?.messages)).toContain('Keep this instruction.');
    expect(JSON.stringify(workers()[0]?.tools)).toContain('write');
    expect(readFileSync(join(cwd, 'check.txt'), 'utf8')).toBe('written by specialist');
    const readers = requests.filter(r => r.model === 'reader');
    for (const request of readers) expect(request.tools ?? []).toEqual([]);
    const fold = readers.find(r => r.messages[0]?.role === 'system');
    if (only) expect(readers).toHaveLength(1);
    else {
      expect(JSON.stringify(fold?.messages)).toContain('file-content-marker');
      expect(JSON.stringify(fold?.messages)).not.toContain('Check the note.');
    }
    const reader = readers.find(r => r.messages[0]?.role === 'user');
    expect(JSON.stringify(reader?.messages)).toContain('file-content-marker');
    expect(JSON.stringify(workers()[2]?.messages)).toContain('reader-result');
    expect(JSON.stringify(workers()[4]?.messages)).toContain('Subagent depth limit reached');
    expect(JSON.stringify(workers()[5]?.messages)).toContain('nested-result');
    expect(JSON.stringify(roots()[5]?.messages)).toContain('specialist-result');
    if (!only) expect(last).toContain('a1 subagent done: Check this word');
    expect(JSON.stringify(roots()[5]?.messages)).not.toContain('a3 subagent done');
    if (!only) expect(JSON.stringify(workers()[5]?.messages)).toContain('a3 subagent done: Nested check');
    expect(events).toContainEqual(expect.objectContaining({
      type: 'entry_appended',
      entry: expect.objectContaining({
        customType: `${mode}-run`,
        data: expect.objectContaining({ status: 'done', answer: 'folded-result',
          ...(only ? { folds: 0, deepFolds: 0, summaryCalls: 0 } : {}) }),
      }),
    }));
    const saved = await pi.getState();
    if (!saved.sessionFile) throw new Error('Missing session checkpoint');
    await pi.stop();
    pi = client('-e', extension, '--session', saved.sessionFile);
    await pi.start();
    await pi.promptAndWait('Check again.', undefined, 10000);
    if (!only) expect(JSON.stringify(roots()[6]?.messages)).toContain('a1 subagent done: Check this word');
    expect(JSON.stringify(roots()[6]?.messages.at(-1))).toContain('Check again.');
    expect(JSON.stringify(workers()[6]?.messages.at(-1))).toContain('Verify again');
    expect(JSON.stringify(workers()[6]?.messages)).toContain('specialist-result');
    expect(JSON.stringify(roots()[7]?.messages)).toContain('second-result');
    if (only) {
      expect(JSON.stringify(roots()[6]?.messages)).toContain('file-content-marker');
      const prior = workers()[6]?.messages;
      expect(JSON.stringify(prior)).toContain('reader-result');
      expect(JSON.stringify(prior)).toContain('nested-result');
      expect(prior?.filter(m => m.role === 'tool')).toHaveLength(3);
      expect(requests.filter(r => r.model === 'reader')).toHaveLength(1);
      expect(pi.getStderr()).toBe('');
      return;
    }
    expect(JSON.stringify(workers()[6]?.messages)).toContain('ok: write check.txt');
    expect(JSON.stringify(workers()[6]?.messages)).toContain('a2 llm done: Find the word');
    expect(await pi.prompt('/raf off')).toBe('handled');
    await pi.promptAndWait('Hello again', undefined, 10000);
    expect(roots()).toHaveLength(9);
    expect(roots()[8]?.messages[0]).toEqual(requests[0]?.messages[0]);
    expect(roots()[8]?.tools).toEqual(requests[0]?.tools);
    expect(JSON.stringify(roots()[8]?.messages)).not.toContain('You are AgentFold');
    expect(pi.getStderr()).toBe('');
    const { sessionFile } = await pi.getState();
    if (!sessionFile) throw new Error('Pi did not save the session');
    await pi.stop();
    writeFileSync(join(dir, 'raf.json'), JSON.stringify({ enabledByDefault: true }));
    resumed = client('-e', extension, '--session', sessionFile);
    await resumed.start();
    await resumed.promptAndWait('Resume', undefined, 10000);
    expect(roots()).toHaveLength(10);
    expect(roots()[9]?.messages[0]).toEqual(requests[0]?.messages[0]);
    expect(roots()[9]?.tools).toEqual(requests[0]?.tools);
    expect(await resumed.prompt('/raf on')).toBe('handled');
    await resumed.promptAndWait('Continue with RAF', undefined, 10000);
    expect(roots()).toHaveLength(11);
    expect(JSON.stringify(roots()[10]?.messages)).toContain('Still native');
    expect(resumed.getStderr()).toBe('');
  } finally {
    await Promise.all([baseline.stop(), pi.stop(), resumed?.stop()]);
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  }
}, 40000);
