import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionToolContext,
  ModelRegistry,
  Theme,
  ToolDefinition,
  ToolInfo,
} from '@earendil-works/pi-coding-agent';
import { createGrepToolDefinition, createReadToolDefinition } from '@earendil-works/pi-coding-agent';
import type { TUI } from '@earendil-works/pi-tui';
import rafExtension from '../src/index.js';
import { emptyUsage, type ChatModel } from '../src/llm.js';
import type { AgentMessage } from '../src/pi-types.js';
import { ENTRY_MODE, ENTRY_RUN, ENTRY_STATE } from '../src/state.js';

const MODEL = Object.freeze({
  id: 'glm-5.3-flash',
  name: 'GLM 5.3 Flash',
  provider: 'zai-coding-cn',
  api: 'openai-completions',
  reasoning: true,
  thinkingLevelMap: { max: 'max' },
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 16_000,
}) as unknown as ChatModel;

const READER_MODEL = Object.freeze({
  id: 'glm-5.3',
  name: 'GLM 5.3',
  provider: 'zai-coding-cn',
  api: 'openai-completions',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 16_000,
}) as unknown as ChatModel;

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'raf-pi-ext-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

interface Harness {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionCommandContext;
  readonly tools: Map<string, ToolDefinition>;
  readonly getActiveTools: () => string[];
  readonly entries: Array<{ type: 'custom'; customType: string; data: unknown }>;
  readonly messages: AgentMessage[];
  readonly widgets: Map<string, { factory: unknown; options?: { placement?: string } }>;
  readonly getHeaderLines: () => string[] | undefined;
  readonly getWidgetLines: (key: string) => string[] | undefined;
  readonly emit: (eventName: string, event: Record<string, unknown>) => Promise<unknown>;
  readonly runCommand: (name: string, args: string) => Promise<void>;
  readonly runShortcut: (key: string) => Promise<void>;
}

function createHarness(cwd: string, configPath: string, factory: typeof rafExtension = rafExtension): Harness {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown>>();
  const tools = new Map<string, ToolDefinition>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
  const shortcuts = new Map<string, { handler: (ctx: ExtensionContext) => Promise<void> }>();
  const entries: Array<{ type: 'custom'; customType: string; data: unknown }> = [];
  const messages: AgentMessage[] = [];
  const widgets = new Map<string, { factory: unknown; options?: { placement?: string } }>();
  let headerFactory: ((tui: TUI, theme: Theme) => { render(width: number): string[] }) | undefined;

  // Pre-seed native pi builtins (read, grep, bash).
  const builtinRead = createReadToolDefinition(cwd) as unknown as ToolDefinition;
  const builtinGrep = createGrepToolDefinition(cwd) as unknown as ToolDefinition;
  const builtinBash = {
    name: 'bash',
    label: 'bash',
    description: 'Execute shell commands',
    parameters: { type: 'object', properties: { command: { type: 'string' } } },
    execute: vi.fn(),
  } as unknown as ToolDefinition;
  tools.set('read', builtinRead);
  tools.set('grep', builtinGrep);
  tools.set('bash', builtinBash);
  let activeTools = ['read', 'grep', 'bash'];

  const catalog = [MODEL, READER_MODEL];
  const registry = {
    find: (provider: string, id: string) => catalog.find((m) => m.provider === provider && m.id === id),
    getAvailable: () => catalog,
    streamSimple: () => {
      throw new Error('Unexpected streamSimple call');
    },
  } as unknown as ModelRegistry;

  const tui = { requestRender: vi.fn() } as unknown as TUI;
  const ctx = {
    cwd,
    hasUI: true,
    mode: 'tui',
    abort: vi.fn(),
    model: MODEL,
    thinkingLevel: 'max',
    scopedModels: [],
    modelRegistry: registry,
    sessionManager: {
      getBranch: () => entries,
      getSessionId: () => 'sess_ext',
      buildSessionProjection: () => ({ messages }),
    },
    ui: {
      notify: vi.fn(),
      custom: vi.fn(),
      setHeader: vi.fn((factory: typeof headerFactory) => {
        headerFactory = factory;
      }),
      setWidget: vi.fn((key: string, value: unknown, options?: { placement?: string }) => {
        if (value === undefined) widgets.delete(key);
        else widgets.set(key, { factory: value, ...(options !== undefined ? { options } : {}) });
      }),
    },
  } as unknown as ExtensionCommandContext;

  const pi = {
    on(event: string, handler: (ev: unknown, c: ExtensionContext) => Promise<unknown> | unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool);
    },
    getActiveTools() {
      return [...activeTools];
    },
    setActiveTools(next: string[]) {
      activeTools = [...next];
    },
    getAllTools(): ToolInfo[] {
      return [...tools.values()].map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        exposure: tool.exposure ?? 'direct',
        sourceInfo: { path: tool.name, source: tool === builtinRead || tool === builtinGrep ? 'builtin' : 'extension', scope: 'user', origin: 'top-level' },
      }));
    },
    appendEntry(customType: string, data?: unknown) {
      entries.push({ type: 'custom', customType, data });
    },
    registerMarkdownTransformer: vi.fn(),
    registerEntryRenderer: vi.fn(),
    registerCommand(name: string, def: { handler: (args: string, c: ExtensionCommandContext) => Promise<void> }) {
      commands.set(name, def);
    },
    registerShortcut(key: string, def: { handler: (c: ExtensionContext) => Promise<void> }) {
      shortcuts.set(key, def);
    },
  } as unknown as ExtensionAPI;

  factory(pi, { configPath });

  return {
    pi,
    ctx,
    tools,
    getActiveTools: () => [...activeTools],
    entries,
    messages,
    widgets,
    getHeaderLines: () => headerFactory?.(tui, plainTheme).render(200),
    getWidgetLines: (key: string) => {
      const entry = widgets.get(key);
      const factory = entry?.factory as ((t: TUI, th: Theme) => { render(width: number): string[]; dispose?: () => void }) | undefined;
      if (factory === undefined) return undefined;
      const inst = factory(tui, plainTheme);
      const lines = inst.render(200);
      inst.dispose?.();
      return lines;
    },
    async emit(eventName: string, event: Record<string, unknown>) {
      let last: unknown;
      for (const handler of handlers.get(eventName) ?? []) {
        last = await handler(event, ctx);
      }
      return last;
    },
    async runCommand(name: string, args: string) {
      const cmd = commands.get(name);
      if (cmd === undefined) throw new Error(`Missing command ${name}`);
      await cmd.handler(args, ctx);
    },
    async runShortcut(key: string) {
      const sc = shortcuts.get(key);
      if (sc === undefined) throw new Error(`Missing shortcut ${key}`);
      await sc.handler(ctx);
    },
  };
}

describe('rafExtension integration', () => {
  it('shows only status and leaves the host loadout and requests intact when off', async () => {
    const cwd = createTempDir();
    const path = join(cwd, 'raf.json');
    writeFileSync(path, JSON.stringify({ enabledByDefault: false }));
    const h = createHarness(cwd, path);
    const registration = vi.spyOn(h.pi, 'registerTool');
    const loadout = vi.spyOn(h.pi, 'setActiveTools');
    const messages = [{ role: 'user', content: 'Keep me', timestamp: 1 }];
    const assistant = { role: 'assistant', content: [{ type: 'text', text: '<answer>not RAF</answer>' }] };
    await h.emit('session_start', {});
    await h.emit('model_select', {});
    await h.emit('session_tree', {});
    await h.emit('before_agent_start', { messageType: 'user', prompt: 'Keep me' });
    expect(await h.emit('context_with_system', { messages })).toBeUndefined();
    expect(await h.emit('message_end', { message: assistant })).toBeUndefined();
    expect(await h.emit('before_provider_request', { payload: { messages } })).toBeUndefined();
    expect(await h.emit('session_before_compact', { preparation: { firstKeptEntryId: 'e' } })).toBeUndefined();
    expect(registration).not.toHaveBeenCalled();
    expect(loadout).not.toHaveBeenCalled();
    expect(h.ctx.ui.setHeader).not.toHaveBeenCalled();
    expect(h.getWidgetLines('raf-live')?.[0]).toContain('○ Off · cache hit — · ⑂ branch glm-5.3-flash');
    await h.emit('session_shutdown', {});
    expect(h.widgets.size).toBe(0);
    expect(h.entries).toHaveLength(0);
  });

  it('opens settings with Ctrl+Shift+A and leaves Ctrl+Shift+S free', async () => {
    const cwd = createTempDir();
    const h = createHarness(cwd, join(cwd, 'raf.json'));
    await h.emit('session_start', {});
    await expect(h.runShortcut('ctrl+shift+s')).rejects.toThrow('Missing shortcut');
    await h.runShortcut('ctrl+shift+a');
    expect(h.ctx.ui.custom).toHaveBeenCalledOnce();
  });

  it('preserves other extensions and cancels a turn when toggled off', async () => {
    const cwd = createTempDir();
    const h = createHarness(cwd, join(cwd, 'raf.json'));
    const other = h.tools.get('bash');
    if (!other) throw new Error('Missing fixture');
    const search = { ...other, name: 'search' };
    h.tools.set('search', search);
    h.pi.setActiveTools(['bash', 'search']);
    await h.emit('session_start', {});
    expect(h.tools.get('search')).toBe(search);
    expect(h.getActiveTools()).toContain('raf_search');
    await h.emit('before_agent_start', { messageType: 'user', prompt: 'Look up a word' });
    const messages = [
      { role: 'system', content: 'User system prompt', sections: { project_context: 'old rules' }, timestamp: 1 },
      { role: 'system', content: '', sections: { project_context: 'new rules', extra: 'host addendum' }, timestamp: 2 },
    ];
    const request = JSON.stringify(await h.emit('context_with_system', { messages }));
    expect(request).toContain('User system prompt');
    expect(request).toContain('new rules');
    expect(request).toContain('host addendum');
    expect(request).not.toContain('old rules');
    expect(await h.emit('session_before_compact', { preparation: { firstKeptEntryId: 'a' } })).toEqual({ cancel: true });
    await h.runShortcut('ctrl+shift+r');
    expect(h.ctx.abort).toHaveBeenCalledOnce();
    expect(h.getActiveTools()).toEqual(['bash', 'search']);
    expect(await h.emit('context_with_system', { messages })).toBeUndefined();
    expect(await h.emit('message_end', { message: { role: 'assistant' } })).toBeUndefined();
    expect(h.entries.filter((entry) => entry.customType === ENTRY_STATE)).toHaveLength(1);
  });

  it('renders the dashboard and leaves native read and grep intact', async () => {
    const cwd = createTempDir();
    writeFileSync(join(cwd, 'notes.txt'), 'line one\nneedle-token\nline three\n', 'utf8');
    const configPath = join(cwd, 'raf.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        readerModel: 'zai-coding-cn/glm-5.3',
      }),
      'utf8',
    );

    const harness = createHarness(cwd, configPath);
    await harness.emit('session_start', { type: 'session_start' });

    // Top-of-scrollback header is never used; RAF card is mounted aboveEditor!
    expect(harness.getHeaderLines()).toBeUndefined();
    expect(harness.widgets.get('raf-live')?.options?.placement).toBe('aboveEditor');
    expect(harness.getWidgetLines('raf-live')?.[0]).toContain('◢◤ RAF  ● On');
    expect(harness.getWidgetLines('raf-live')?.[1]).toContain('⟂ reader glm-5.3');

    // `RAF ○ idle` (`raf-stats`) widget is never registered.
    expect(harness.widgets.has('raf-stats')).toBe(false);

    // RAF tools are active, branch declares `reachesTools: () => "all"`, and prepareArguments normalizes any format.
    expect(harness.getActiveTools()).toContain('branch');
    expect(harness.getActiveTools()).toContain('llm_query');
    expect(harness.tools.get('branch')?.reachesTools?.({})).toBe('all');
    expect(
      harness.tools.get('branch')?.prepareArguments?.(
        '[[tasks]]\nscope = "packages/engine"\ntask = "Audit engine"\n[[tasks]]\nscope = "packages/pi-extension"\ntask = "Audit UI"',
      ),
    ).toEqual({
      tasks: [
        { scope: 'packages/engine', task: 'Audit engine' },
        { scope: 'packages/pi-extension', task: 'Audit UI' },
      ],
    });

    expect(harness.getActiveTools()).toEqual(expect.arrayContaining(['raf_read', 'raf_grep']));
    const toolCtx = { ...harness.ctx, tools: [], executeTool: vi.fn() } as unknown as ExtensionToolContext;
    const fallbackRead = await harness.tools.get('read')?.execute(
      'tc_fallback',
      { path: 'notes.txt', offset: 2, limit: 1 } as never,
      undefined,
      undefined,
      toolCtx,
    );
    const fallbackText = fallbackRead?.content[0]?.type === 'text' ? fallbackRead.content[0].text : '';
    expect(fallbackText).toContain('needle-token');

    await harness.runShortcut('ctrl+shift+r');
    expect(harness.getHeaderLines()).toBeUndefined();
    expect(harness.getWidgetLines('raf-live')?.[0]).toContain('○ Off');
    expect(harness.getActiveTools()).toEqual(['read', 'grep', 'bash']);
    expect(harness.entries.some((e) => e.customType === ENTRY_MODE)).toBe(true);

    const nativeRead = await harness.tools.get('read')?.execute(
      'tc_native',
      { path: 'notes.txt' } as never,
      undefined,
      undefined,
      toolCtx,
    );
    const nativeText = nativeRead?.content[0]?.type === 'text' ? nativeRead.content[0].text : '';
    expect(nativeText).toContain('needle-token');
  });

  it('drives a complete pi turn lifecycle and persists raf-state and raf-run entries', async () => {
    const cwd = createTempDir();
    writeFileSync(join(cwd, 'service.ts'), 'export const PORT = 8080;\n', 'utf8');
    const configPath = join(cwd, 'raf.json');
    const harness = createHarness(cwd, configPath);

    await harness.emit('session_start', { type: 'session_start' });

    const userMsg: AgentMessage = {
      role: 'user',
      content: [{ type: 'text', text: 'What port does service.ts export?' }],
      timestamp: Date.now(),
    };
    harness.messages.push(userMsg);

    await harness.emit('before_agent_start', {
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'What port does service.ts export?',
    });
    expect(harness.widgets.has('raf-live')).toBe(true);

    const step0Ctx = (await harness.emit('context_with_system', {
      type: 'context_with_system',
      messages: [...harness.messages],
    })) as { messages: unknown[] } | undefined;
    expect(step0Ctx?.messages.length).toBeGreaterThanOrEqual(2);

    expect(harness.getWidgetLines('raf-live')?.[0]).toContain('● On  Running');

    // Step 0 assistant response -> tool call `grep`
    const rawStep0: AssistantMessage = {
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: '<motivation>Check PORT in service.ts.</motivation><tool_call>{"name":"grep","arguments":{"pattern":"PORT"}}</tool_call>',
        },
      ],
      api: MODEL.api,
      provider: MODEL.provider,
      model: MODEL.id,
      usage: emptyUsage(),
      stopReason: 'stop',
      timestamp: Date.now(),
    };
    const end0 = (await harness.emit('message_end', {
      type: 'message_end',
      message: rawStep0,
    })) as { message: AssistantMessage } | undefined;
    expect(end0?.message.stopReason).toBe('toolUse');
    if (end0 === undefined) return;
    harness.messages.push(end0.message);

    const callBlock = end0.message.content.find((b) => b.type === 'toolCall');
    expect(callBlock?.type).toBe('toolCall');
    if (callBlock === undefined || callBlock.type !== 'toolCall') return;

    const toolCtx = { ...harness.ctx, tools: [], executeTool: vi.fn() } as unknown as ExtensionToolContext;
    const grepOutcome = await harness.tools.get('grep')?.execute(
      callBlock.id,
      callBlock.arguments as never,
      undefined,
      undefined,
      toolCtx,
    );
    expect(grepOutcome).toBeDefined();
    if (grepOutcome === undefined) return;
    harness.messages.push({
      role: 'toolResult',
      toolCallId: callBlock.id,
      toolName: 'grep',
      content: grepOutcome.content,
      isError: false,
      timestamp: Date.now(),
    });

    // Step 1 request + final answer
    await harness.emit('context_with_system', {
      type: 'context_with_system',
      messages: [...harness.messages],
    });
    const rawStep1: AssistantMessage = {
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: '<folding range="0-0">service.ts exports PORT = 8080.</folding><motivation>Answer with exact port.</motivation><answer>8080</answer>',
        },
      ],
      api: MODEL.api,
      provider: MODEL.provider,
      model: MODEL.id,
      usage: emptyUsage(),
      stopReason: 'stop',
      timestamp: Date.now(),
    };
    const end1 = (await harness.emit('message_end', {
      type: 'message_end',
      message: rawStep1,
    })) as { message: AssistantMessage } | undefined;
    expect(end1?.message.stopReason).toBe('stop');
    expect(harness.widgets.has('raf-live')).toBe(true);

    expect(harness.entries.some((e) => e.customType === ENTRY_STATE)).toBe(true);
    expect(harness.entries.some((e) => e.customType === ENTRY_RUN)).toBe(true);

    // Navigate `/tree` (`session_tree`) and verify state restores cleanly without errors.
    await harness.emit('session_tree', { type: 'session_tree' });
    expect(harness.getWidgetLines('raf-live')?.[0]).toContain('◢◤ RAF');
  });

  it('loads raf.ts via pi jiti loader and converts XML branch tasks into a native toolUse step', async () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const jitiLoaderUrl = pathToFileURL(
      resolve(testDir, '../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/jiti-loader.js'),
    ).href;
    const jitiMod = (await import(jitiLoaderUrl)) as {
      createJiti: (baseUrl: string, opts: { moduleCache: boolean }) => {
        import: (id: string, opts?: { default?: boolean }) => Promise<unknown>;
      };
    };
    const jiti = jitiMod.createJiti(jitiLoaderUrl, { moduleCache: false });
    const entryPath = resolve(testDir, '../raf.ts');
    const loadedFactory = (await jiti.import(entryPath, { default: true })) as typeof rafExtension;
    expect(typeof loadedFactory).toBe('function');

    const cwd = createTempDir();
    writeFileSync(join(cwd, 'README.md'), '# Project\n', 'utf8');
    const configPath = join(cwd, 'raf.json');
    writeFileSync(configPath, JSON.stringify({ enabledByDefault: true, deepStudy: true }), 'utf8');
    const harness = createHarness(cwd, configPath, loadedFactory);

    await harness.emit('session_start', { type: 'session_start' });
    const userMsg: AgentMessage = {
      role: 'user',
      content: [{ type: 'text', text: 'deeply dive this project!' }],
      timestamp: Date.now(),
    };
    harness.messages.push(userMsg);
    await harness.emit('before_agent_start', {
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'deeply dive this project!',
    });
    await harness.emit('context_with_system', {
      type: 'context_with_system',
      messages: [...harness.messages],
    });

    const assistantXml: AssistantMessage = {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Dispatch parallel scoped specialists.' },
        {
          type: 'text',
          text: [
            '<motivation>Dispatch parallel scoped specialists now.</motivation>',
            '<tool_call name="branch">',
            '<task scope="docs">Deeply study docs.</task>',
            '<task scope="packages/engine">Deeply study packages/engine.</task>',
            '</tool_call>',
          ].join('\n'),
        },
      ],
      api: MODEL.api,
      provider: MODEL.provider,
      model: MODEL.id,
      usage: emptyUsage(),
      stopReason: 'stop',
      timestamp: Date.now(),
    };

    const end = (await harness.emit('message_end', {
      type: 'message_end',
      message: assistantXml,
    })) as { message: AssistantMessage } | undefined;
    expect(end?.message.stopReason).toBe('toolUse');
    const toolBlock = end?.message.content.find((b) => b.type === 'toolCall');
    expect(toolBlock).toMatchObject({
      type: 'toolCall',
      name: 'branch',
      arguments: {
        tasks: [
          { scope: 'docs', task: 'Deeply study docs.' },
          { scope: 'packages/engine', task: 'Deeply study packages/engine.' },
        ],
      },
    });
    expect(
      harness.tools.get('branch')?.prepareArguments?.({
        tasks: [
          { scope: 'docs', task: 'Deeply study docs.' },
          { scope: 'packages/engine', task: 'Deeply study packages/engine.' },
        ],
      }),
    ).toEqual({
      tasks: [
        { scope: 'docs', task: 'Deeply study docs.' },
        { scope: 'packages/engine', task: 'Deeply study packages/engine.' },
      ],
    });
  });

  it('records error details on raf-run when a turn terminates with an error', async () => {
    const cwd = createTempDir();
    const configPath = join(cwd, 'raf.json');
    const harness = createHarness(cwd, configPath);

    await harness.emit('session_start', { type: 'session_start' });

    const userMsg: AgentMessage = {
      role: 'user',
      content: [{ type: 'text', text: 'Explain architecture.' }],
      timestamp: Date.now(),
    };
    harness.messages.push(userMsg);
    await harness.emit('before_agent_start', {
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'Explain architecture.',
    });
    await harness.emit('context_with_system', {
      type: 'context_with_system',
      messages: [...harness.messages],
    });

    // Invalid protocol output triggers a live format-repair call that fails in the mock registry.
    const badAssistant: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'unstructured response with no tags' }],
      api: MODEL.api,
      provider: MODEL.provider,
      model: MODEL.id,
      usage: emptyUsage(),
      stopReason: 'stop',
      timestamp: Date.now(),
    };

    const end = (await harness.emit('message_end', {
      type: 'message_end',
      message: badAssistant,
    })) as { message: AssistantMessage } | undefined;
    expect(end?.message.stopReason).toBe('stop');
    const textBlock = end?.message.content.find((b) => b.type === 'text');
    expect(textBlock?.type === 'text' ? textBlock.text : '').toContain('Unexpected streamSimple call');

    const runEntry = harness.entries.find((e) => e.customType === ENTRY_RUN);
    expect(runEntry?.data).toMatchObject({
      status: 'error',
      error: 'Unexpected streamSimple call',
    });
  });

  it('handles session_before_compact, forwards images & systemPromptOptions, reads updated files, and decorates idle CacheWarmer payloads', async () => {
    const cwd = createTempDir();
    writeFileSync(join(cwd, 'notes.txt'), 'INITIAL_LINE = 1\n', 'utf8');
    const configPath = join(cwd, 'raf.json');
    const harness = createHarness(cwd, configPath);

    await harness.emit('session_start', { type: 'session_start' });

    // Switch ctx model to Anthropic-messages with image support to test CacheWarmer + image blocks
    const anthropicModel = {
      id: 'claude-sonnet-4',
      name: 'Claude Sonnet 4',
      provider: 'anthropic',
      api: 'anthropic-messages',
      reasoning: false,
      input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 16_000,
    } as unknown as ChatModel;
    (harness.ctx as unknown as { model: ChatModel }).model = anthropicModel;

    const userMsg: AgentMessage = {
      role: 'user',
      content: [{ type: 'text', text: 'Inspect screenshot and notes.txt' }],
      timestamp: Date.now(),
    };
    harness.messages.push(userMsg);
    await harness.emit('before_agent_start', {
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'Inspect screenshot and notes.txt',
      images: [{ type: 'image', data: 'QUJD', mimeType: 'image/png' }],
      systemPromptOptions: {
        sections: { project_context: '# AGENTS.md\nAlways use pnpm.' },
      },
    });

    const ctxRes = (await harness.emit('context_with_system', {
      type: 'context_with_system',
      messages: [...harness.messages],
    })) as { messages: Array<{ role: string; content: unknown }> } | undefined;
    expect(ctxRes?.messages[0]?.content).toContain('Always use pnpm.');
    expect(Array.isArray(ctxRes?.messages[1]?.content)).toBe(true);
    expect(JSON.stringify(ctxRes?.messages[1]?.content)).toContain('"type":"image"');

    // Check the file again after a change.
    writeFileSync(join(cwd, 'notes.txt'), 'UPDATED_LINE = 2\n', 'utf8');
    const toolCtx = { ...harness.ctx, tools: [], executeTool: vi.fn() } as unknown as ExtensionToolContext;
    const grepAfter = await harness.tools.get('raf_grep')?.execute(
      'tc_grep_sync',
      { pattern: 'UPDATED_LINE', documents: ['notes.txt'] } as never,
      undefined,
      undefined,
      toolCtx,
    );
    const grepText = grepAfter?.content[0]?.type === 'text' ? grepAfter.content[0].text : '';
    expect(grepText).toContain('UPDATED_LINE = 2');

    // Finish turn with an answer so rootState is populated
    const finalMsg: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: '<motivation>done</motivation><answer>OK</answer>' }],
      api: anthropicModel.api,
      provider: anthropicModel.provider,
      model: anthropicModel.id,
      usage: emptyUsage(),
      stopReason: 'stop',
      timestamp: Date.now(),
    };
    await harness.emit('message_end', { type: 'message_end', message: finalMsg });

    // Idle CacheWarmer before_provider_request still decorates payload via session.decorateCachedPayload
    const userTextBlocks = (ctxRes?.messages[1]?.content as Array<{ type: string; text?: string }>)
      .filter((b) => b.type === 'text')
      .map((b) => ({ type: 'text', text: b.text ?? '' }));
    const warmPayload = {
      system: [{ type: 'text', text: 'SYS' }],
      tools: [],
      messages: [{ role: 'user', content: userTextBlocks }],
    };
    const decorated = (await harness.emit('before_provider_request', {
      type: 'before_provider_request',
      payload: warmPayload,
    })) as typeof warmPayload | undefined;
    expect(decorated?.messages[0]?.content[0]).toHaveProperty('cache_control');

    // session_before_compact returns RAF-native compaction summary without canceling
    const compactRes = (await harness.emit('session_before_compact', {
      type: 'session_before_compact',
      reason: 'threshold',
      preparation: { firstKeptEntryId: 'e5', tokensBefore: 185_000 },
    })) as { compaction?: { summary: string; firstKeptEntryId: string; tokensBefore: number } } | undefined;
    expect(compactRes?.compaction?.firstKeptEntryId).toBe('e5');
    expect(compactRes?.compaction?.tokensBefore).toBe(185_000);
    expect(compactRes?.compaction?.summary).toContain('Folded History');
  });
});
