import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  it('keeps custom Bash, native history and compaction without RAF controls in subagents mode', async () => {
    const cwd = createTempDir();
    const h = createHarness(cwd, join(cwd, 'raf.json'), (pi, options) => rafExtension(pi, { ...options, subagentsOnly: true }));
    await h.emit('session_start', {});
    await h.emit('before_agent_start', { messageType: 'user', prompt: 'Continue' });
    const messages = [
      { role: 'system', content: 'First', timestamp: 1 },
      { role: 'user', content: 'Earlier', timestamp: 2 },
      { role: 'system', content: 'Update', timestamp: 3 },
      { role: 'user', content: 'Continue', timestamp: 4 },
    ];
    const result = await h.emit('context_with_system', { messages });
    expect(result).toEqual({ messages });
    expect(await h.emit('session_before_compact', { preparation: { firstKeptEntryId: 'e' } })).toBeUndefined();
    expect(h.widgets.size).toBe(0);
    await expect(h.runCommand('raf', 'status')).rejects.toThrow('Missing command');
    await h.emit('session_shutdown', {});
    expect(h.entries.map(entry => entry.customType)).toEqual(['subagents-run']);
  });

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
    expect(h.getActiveTools()).toEqual(['bash', 'search']);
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

    expect(harness.getActiveTools()).toEqual(['read', 'grep', 'bash']);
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

  it.each(['stop', 'error'] as const)('leaves native %s responses intact and records the outcome', async stopReason => {
    const cwd = createTempDir();
    const h = createHarness(cwd, join(cwd, 'raf.json'));
    await h.emit('session_start', {});
    const user = { role: 'user', content: 'Question', timestamp: 1 };
    await h.emit('before_agent_start', { messageType: 'user', prompt: user.content });
    await h.emit('context_with_system', { messages: [user] });
    const message: AssistantMessage = {
      role: 'assistant', content: [{ type: 'text', text: 'plain answer' }], api: MODEL.api,
      model: MODEL.id, provider: MODEL.provider, usage: emptyUsage(), stopReason, timestamp: 2,
      errorMessage: stopReason === 'error' ? 'provider failure' : undefined,
    };
    expect(await h.emit('message_end', { message })).toBeUndefined();
    const run = h.entries.find(entry => entry.customType === ENTRY_RUN);
    expect(run?.data).toMatchObject(stopReason === 'error' ? { status: 'error', error: 'provider failure' } : { status: 'done', answer: 'plain answer' });
  });
});
