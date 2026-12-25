import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RpcClient } from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';

interface RequestBody {
  readonly model: string;
  readonly messages: readonly { readonly role: string; readonly content: unknown }[];
  readonly tools?: readonly unknown[];
}

const cliPath = process.env.RAF_PI_CLI ?? fileURLToPath(new URL('./bundle/cli.js', import.meta.resolve('@earendil-works/pi-coding-agent')));
const extension = fileURLToPath(new URL('../raf.ts', import.meta.url));

it('keeps native requests intact when off and runs the real pi tool loop when on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raf-rpc-'));
  const cwd = join(dir, 'workspace');
  const requests: RequestBody[] = [];
  const responses = [
    'Native response',
    'Native response',
    '<motivation>Read the file.</motivation><tool_call>{"name":"read","arguments":{"document":"note.txt"}}</tool_call>',
    '<folding range="0-0">Read the note.</folding><motivation>Check the file.</motivation><tool_call>{"name":"branch","arguments":{"tasks":[{"scope":"note.txt","task":"Confirm the word."}]}}</tool_call>',
    '<motivation>Save a working note.</motivation><tool_call>{"name":"write","arguments":{"path":"check.txt","content":"written by specialist"}}</tool_call>',
    '<folding range="0-0">Saved.</folding><motivation>Scan the note.</motivation><tool_call>{"name":"llm_query","arguments":{"documents":["note.txt"],"query":"Find the word."}}</tool_call>',
    '{"relevant":true,"answer":"reader-result","evidence":[]}',
    '<folding range="1-1">Checked.</folding><motivation>Report.</motivation><answer>specialist-result</answer>',
    '<folding range="1-1">Confirmed.</folding><motivation>Respond.</motivation><answer>folded-result</answer>',
    'Back to native',
    'Still native',
    '<motivation>Continue.</motivation><answer>Resumed RAF</answer>',
  ];
  const server = createServer((req, res) => {
    const parts: string[] = [];
    req.setEncoding('utf8');
    req.on('data', (part: string) => parts.push(part));
    req.on('end', () => {
      try {
        const body: RequestBody = JSON.parse(parts.join(''));
        requests.push(body);
        const content = responses.shift();
        if (content === undefined) throw new Error('Unexpected model request');
        const chunk = {
          id: 'test', object: 'chat.completion.chunk', created: 1, model: body.model,
          choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }],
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
  const pi = client('-e', extension);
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
    writeFileSync(join(cwd, 'note.txt'), 'file-content-marker');
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { local } }));
    writeFileSync(join(dir, 'raf.json'), JSON.stringify({ enabledByDefault: false, branchModel: 'local/specialist', readerModel: 'local/reader' }));
    await baseline.start();
    await baseline.promptAndWait('Hello', undefined, 10000);
    await baseline.stop();
    await pi.start();
    await pi.promptAndWait('Hello', undefined, 10000);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.messages).toEqual(requests[0]?.messages);
    expect(requests[1]?.tools).toEqual(requests[0]?.tools);
    expect(await pi.prompt('/raf on')).toBe('handled');
    const events = await pi.promptAndWait('Check the note.', undefined, 10000);
    expect(requests.slice(2).map((r) => r.model)).toEqual(['root', 'root', 'specialist', 'specialist', 'reader', 'specialist', 'root']);
    for (const [earlier, later] of [[2, 3], [3, 8]] as const) {
      const prefix = requests[earlier]?.messages ?? [];
      expect(requests[later]?.messages.slice(0, prefix.length)).toEqual(prefix);
      expect(requests[later]?.messages[prefix.length]?.role).toBe('assistant');
      expect(requests[later]?.messages[prefix.length]?.content).toContain('<tool_call>');
      expect(requests[later]?.messages.at(-1)?.role).toBe('user');
    }
    expect(JSON.stringify(requests[3]?.messages)).toContain('file-content-marker');
    expect(JSON.stringify(requests[4]?.messages)).toContain('Keep this instruction.');
    expect(readFileSync(join(cwd, 'check.txt'), 'utf8')).toBe('written by specialist');
    expect(JSON.stringify(requests[7]?.messages)).toContain('reader-result');
    expect(JSON.stringify(requests[8]?.messages)).toContain('specialist-result');
    expect(events).toContainEqual(expect.objectContaining({
      type: 'entry_appended',
      entry: expect.objectContaining({
        customType: 'raf-run',
        data: expect.objectContaining({ status: 'done', answer: 'folded-result', queries: 1 }),
      }),
    }));
    expect(await pi.prompt('/raf off')).toBe('handled');
    await pi.promptAndWait('Hello again', undefined, 10000);
    expect(requests).toHaveLength(10);
    expect(requests[9]?.messages[0]).toEqual(requests[0]?.messages[0]);
    expect(requests[9]?.tools).toEqual(requests[0]?.tools);
    expect(JSON.stringify(requests[9]?.messages)).not.toContain('You are AgentFold');
    expect(pi.getStderr()).toBe('');
    const { sessionFile } = await pi.getState();
    if (!sessionFile) throw new Error('Pi did not save the session');
    await pi.stop();
    writeFileSync(join(dir, 'raf.json'), JSON.stringify({ enabledByDefault: true }));
    resumed = client('-e', extension, '--session', sessionFile);
    await resumed.start();
    await resumed.promptAndWait('Resume', undefined, 10000);
    expect(requests).toHaveLength(11);
    expect(requests[10]?.messages[0]).toEqual(requests[0]?.messages[0]);
    expect(requests[10]?.tools).toEqual(requests[0]?.tools);
    expect(await resumed.prompt('/raf on')).toBe('handled');
    await resumed.promptAndWait('Continue with RAF', undefined, 10000);
    expect(requests).toHaveLength(12);
    expect(JSON.stringify(requests[11]?.messages)).toContain('Still native');
    expect(resumed.getStderr()).toBe('');
  } finally {
    await Promise.all([baseline.stop(), pi.stop(), resumed?.stop()]);
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  }
}, 40000);
