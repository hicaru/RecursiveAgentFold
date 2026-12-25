/**
 * Recursive AgentFold (RAF) for pi.
 *
 * When enabled, each root agent step is one native pi request: the AgentFold
 * context replaces the transcript, pi's model selection answers it, and the
 * engine folds the response into a native tool call or the final answer.
 * Branch specialists and the llm_query reader run inside the RAF tool call.
 */

import { join } from 'node:path';
import type { ImageContent } from '@earendil-works/pi-ai';
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type Theme } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';
import type { TSchema } from 'typebox';
import { ContextStore, normalizeBranchArguments, RecursiveAgentFold, type LLMClient, type Tool } from '@raf/engine/source';
import { loadConfig, saveConfig, type RafConfig } from './config.js';
import { renderProtocolMarkdown } from './protocol-view.js';
import { resolveRoutes, type Routes } from './routes.js';
import { geminiSafeSchema } from './schema.js';
import {
  asPersistedState,
  buildCompactionSummary,
  ENTRY_MODE,
  ENTRY_RUN,
  ENTRY_STATE,
  extractHostInstructions,
  messageText,
  SessionState,
  type TurnStatus,
} from './state.js';
import { cacheRate, oneLine, RunTracker } from './tracker.js';
import { RAF_DOC_TOOL_OPTIONS, RAF_TOOL_NAMES, RafTurn, bridgeableTools, isPlainRecord } from './turn.js';
import { duration, joinParts, percent, plural, usd } from './ui/format.js';
import { RafWidget } from './ui/live.js';
import { rafRenderCall, rafRenderResult } from './ui/renderers.js';
import { openRafSettings } from './ui/settings.js';

const HOTKEY_TOGGLE = 'ctrl+shift+r';
const HOTKEY_CONFIG = 'ctrl+shift+s';
const CONFIG_FILE = 'raf.json';
const WIDGET_LIVE = 'raf-live';

/** Persisted run summary (custom entry data for `/tree` and reload). */
interface RunEntryData {
  readonly version: 1;
  readonly status: TurnStatus;
  readonly steps: number;
  readonly folds: number;
  readonly deepFolds: number;
  readonly formatErrors: number;
  readonly agents: number;
  readonly queries: number;
  readonly queryChunks: number;
  readonly cacheRoot: number | null;
  readonly cacheBranch: number | null;
  readonly cacheReader: number | null;
  readonly costUsd: number;
  readonly seconds: number;
  readonly answer: string;
  readonly error?: string;
}

let cachedEngineTools: ReadonlyMap<string, Tool> | undefined;

/** Build template engine tool definitions once per process. */
function getEngineTools(): ReadonlyMap<string, Tool> {
  if (cachedEngineTools !== undefined) return cachedEngineTools;
  const dummy: LLMClient = {
    profile: { name: 'template', contextWindow: 128_000, maxOutputTokens: 16 },
    complete() {
      return Promise.reject(new Error('RAF template has no model'));
    },
  };
  const map = new Map<string, Tool>();
  const templateEngine = new RecursiveAgentFold({
    rootLLM: dummy,
    queryLLM: dummy,
    store: new ContextStore(),
    documentTools: RAF_DOC_TOOL_OPTIONS,
  });
  for (const tool of templateEngine.toolsFor(0)) {
    map.set(tool.name, tool);
  }
  cachedEngineTools = map;
  return map;
}

export interface RafExtensionOptions {
  readonly configPath?: string;
}

export default function rafExtension(pi: ExtensionAPI, options?: RafExtensionOptions): void {
  const configPath = options?.configPath ?? join(getAgentDir(), CONFIG_FILE);
  let config: RafConfig = loadConfig(configPath);
  let enabled = false;
  let session = new SessionState();
  let tracker = new RunTracker();
  const toolNames = new Map<string, string>();
  let pendingStart: { readonly prompt: string; readonly images?: readonly ImageContent[]; readonly systemPromptOptions?: unknown } | undefined;
  let turn: RafTurn | undefined;
  let routes: Routes | undefined;
  let lastUi: ExtensionContext | undefined;

  /** Rebuild in-memory state from the custom entries of the active branch. */
  function restoreFromBranch(ctx: ExtensionContext): void {
    let stateData: unknown;
    let mode: boolean | undefined;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (mode === false && entry.type === 'message' && entry.message.role === 'user') stateData = undefined;
      if (entry.type !== 'custom') continue;
      if (entry.customType === ENTRY_STATE) stateData = entry.data;
      else if (entry.customType === ENTRY_MODE) {
        const value = (entry.data as { enabled?: unknown } | undefined)?.enabled;
        if (typeof value === 'boolean') mode = value;
      }
    }
    pendingStart = undefined;
    turn?.finish('aborted');
    turn = undefined;
    tracker = new RunTracker();
    session = new SessionState();
    enabled = mode ?? config.enabledByDefault;
    session.restore(asPersistedState(stateData));
  }

  function registerRafTools(): void {
    const existing = new Set(pi.getAllTools().map((tool) => tool.name));
    const byName = getEngineTools();
    for (const name of RAF_TOOL_NAMES) {
      const engineTool = byName.get(name);
      if (engineTool === undefined) continue;
      let registered: string = name;
      while (existing.has(registered)) registered = `raf_${registered}`;
      toolNames.set(name, registered);
      pi.registerTool({
        name: registered,
        defaultActive: false,
        prepareLoadout: () => ({ hiddenDeclarations: [registered] }),
        label: name,
        description: engineTool.description,
        parameters: geminiSafeSchema(engineTool.parameters) as unknown as TSchema,
        ...(name === 'branch'
          ? {
              reachesTools: () => 'all' as const,
              prepareArguments: (raw: unknown) => normalizeBranchArguments(raw),
            }
          : {}),
        renderCall: rafRenderCall(name, ''),
        renderResult: rafRenderResult,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
          const current = turn;
          if (!enabled || current === undefined || current.done) throw new Error(`${name} needs an active RAF turn`);
          return current.executeTool(name, isPlainRecord(params) ? params : {}, toolCallId, signal, onUpdate, ctx);
        },
      });
    }
  }

  function syncTools(): void {
    if (enabled && toolNames.size === 0) registerRafTools();
    if (toolNames.size === 0) return;
    const active = new Set(pi.getActiveTools());
    for (const name of toolNames.values()) {
      if (enabled) active.add(name);
      else active.delete(name);
    }
    pi.setActiveTools([...active]);
  }

  function refreshChrome(ctx: ExtensionContext): void {
    routes = resolveRoutes(ctx, config);
    if (!enabled || routes === undefined || ctx.mode !== 'tui') return detachLiveWidget();
    lastUi = ctx;
    ctx.ui.setWidget(
      WIDGET_LIVE,
      (tui, theme) => new RafWidget(tracker, () => routes, tui, theme),
      { placement: 'aboveEditor' },
    );
  }

  function detachLiveWidget(): void {
    lastUi?.ui.setWidget(WIDGET_LIVE, undefined);
    lastUi = undefined;
  }

  function setEnabled(next: boolean, ctx: ExtensionContext): void {
    if (enabled === next) {
      ctx.ui.notify(`RAF is already ${next ? 'on' : 'off'}`, 'info');
      return;
    }
    if (!next && (turn !== undefined || pendingStart !== undefined)) {
      ctx.abort();
      saveInterruptedTurn();
    }
    if (next && session.rootState !== undefined) {
      // Rebuild from pi when the user continued the conversation without RAF.
      const branch = ctx.sessionManager.getBranch();
      const lastMode = branch.findLastIndex((entry) => entry.type === 'custom' && entry.customType === ENTRY_MODE);
      if (branch.some((entry, i) => i > lastMode && entry.type === 'message' && entry.message.role === 'user')) {
        session = new SessionState();
      }
    }
    enabled = next;
    pi.appendEntry(ENTRY_MODE, { enabled: next });
    syncTools();
    refreshChrome(ctx);
    ctx.ui.notify(next ? `RAF on — root ${routes?.root.spec ?? '(model set by /model)'}` : 'RAF off — standard pi agent', 'info');
  }

  function finalizeTurn(status: TurnStatus, result: { answer: string | null } | undefined, startedAt: number): void {
    const current = turn;
    if (current === undefined || current.done) return;
    const errorText = status === 'error' && current.error !== undefined ? oneLine(current.error, 400) : '';
    current.finish(status);
    const run = tracker.runTotals();
    const seconds = (Date.now() - startedAt) / 1000;
    const cost = run.roles.root.costUsd + run.roles.branch.costUsd + run.roles.llm_query.costUsd;
    pi.appendEntry(ENTRY_STATE, session.snapshot(status));
    const emptyAbort =
      status === 'aborted' &&
      run.steps === 0 &&
      run.roles.root.calls === 0 &&
      run.agents <= 1 &&
      run.queries === 0;
    if (!emptyAbort) {
      pi.appendEntry(ENTRY_RUN, {
        version: 1,
        status,
        steps: run.steps,
        folds: run.folds,
        deepFolds: run.deepFolds,
        formatErrors: run.formatErrors,
        agents: run.agents,
        queries: run.queries,
        queryChunks: run.queryChunks,
        cacheRoot: cacheRate([run.roles.root]) ?? null,
        cacheBranch: cacheRate([run.roles.branch]) ?? null,
        cacheReader: cacheRate([run.roles.llm_query]) ?? null,
        costUsd: cost,
        seconds,
        answer: oneLine(result?.answer ?? '', 400),
        ...(errorText !== '' ? { error: errorText } : {}),
      } satisfies RunEntryData);
    }
    turn = undefined;
  }

  function loadBranch(_event: unknown, ctx: ExtensionContext): void {
    restoreFromBranch(ctx);
    syncTools();
    refreshChrome(ctx);
  }

  function saveInterruptedTurn(): void {
    pendingStart = undefined;
    if (turn !== undefined) finalizeTurn('aborted', undefined, turn.startedAt);
  }

  pi.on('session_start', loadBranch);
  pi.on('session_tree', loadBranch);
  pi.on('session_before_switch', saveInterruptedTurn);
  pi.on('session_before_fork', saveInterruptedTurn);

  pi.on('session_shutdown', () => {
    saveInterruptedTurn();
    detachLiveWidget();
  });

  pi.on('model_select', async (_event, ctx) => refreshChrome(ctx));
  pi.on('thinking_level_select', async (_event, ctx) => refreshChrome(ctx));

  pi.on('before_agent_start', (event) => {
    if (!enabled || turn !== undefined || event.messageType !== 'user') return;
    if (!event.prompt.trim() && !event.images?.length) return;
    pendingStart = {
      prompt: event.prompt,
      images: event.images,
      systemPromptOptions: event.systemPromptOptions,
    };
  });

  pi.on('context_with_system', async (event, ctx) => {
    if (!enabled) return;
    const start = pendingStart;
    if (turn === undefined && start !== undefined) {
      routes = resolveRoutes(ctx, config);
      if (routes === undefined) return;
      const available = new Set(pi.getActiveTools());
      const documentTools = pi.getAllTools().filter((tool) =>
        (tool.name === 'read' || tool.name === 'grep') && available.has(tool.name) && tool.sourceInfo.source === 'builtin',
      );
      const rafTools = RAF_TOOL_NAMES.filter((name) => available.has(toolNames.get(name) ?? name) || documentTools.some((tool) => tool.name === name));
      const native = (forSubagent = false) => bridgeableTools(pi.getAllTools(), pi.getActiveTools(), { forSubagent, toolNames });
      session.hostInstructions = extractHostInstructions(event.messages, start.systemPromptOptions);
      const history = ctx.sessionManager.buildSessionProjection().messages;
      const tail = history.at(-1);
      const includesPrompt = tail?.role === 'user' && (start.images?.length || messageText(tail).trim() === start.prompt.trim());
      try {
        const created = await RafTurn.create({
          ctx, config, routes, session, tracker,
          prompt: start.prompt,
          images: start.images,
          nativeTools: native(),
          getSubagentTools: () => native(true),
          toolNames,
          documentTools,
          rafTools,
          history: includesPrompt ? history.slice(0, -1) : history,
        });
        if (!enabled || pendingStart !== start || ctx.signal?.aborted) {
          created.finish('aborted');
          return;
        }
        turn = created;
        refreshChrome(ctx);
      } catch (error) {
        if (enabled && pendingStart === start && !ctx.signal?.aborted) {
          ctx.ui.notify(`RAF cannot start: ${error instanceof Error ? error.message : String(error)}`, 'error');
        }
      } finally {
        if (pendingStart === start) pendingStart = undefined;
      }
    }
    const current = turn;
    if (current === undefined || current.done) return;
    current.link(ctx.signal);
    try {
      return { messages: current.prepareRequest(event.messages) };
    } catch (error) {
      ctx.ui.notify(`RAF step failed: ${error instanceof Error ? error.message : String(error)}`, 'error');
      finalizeTurn('error', undefined, current.startedAt);
      return { messages: event.messages };
    }
  });

  pi.on('message_end', async (event, ctx) => {
    if (!enabled) return;
    const current = turn;
    // Pi delivers queued follow-ups without another before_agent_start event.
    if (event.message.role === 'user' && current === undefined && pendingStart === undefined) {
      const content = event.message.content;
      const images = typeof content === 'string' ? [] : content.filter((block) => block.type === 'image');
      pendingStart = { prompt: messageText(event.message), images };
      return;
    }
    if (event.message.role !== 'assistant') return;
    if (current === undefined || current.done) return;
    try {
      const outcome = await current.acceptResponse(event.message, ctx.signal);
      if (outcome === undefined || !enabled || current !== turn || current.done) return;
      if (outcome.kind === 'final') {
        if (outcome.status === 'error' && current.error !== undefined) {
          ctx.ui.notify(`RAF step failed: ${current.error}`, 'error');
        }
        finalizeTurn(outcome.status, outcome.result, current.startedAt);
      }
      return { message: outcome.replacement };
    } catch (error) {
      if (!enabled || current !== turn || current.done) return;
      const msg = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`RAF step failed: ${msg}`, 'error');
      finalizeTurn('error', undefined, current.startedAt);
      return {
        message: {
          ...event.message,
          content: [{ type: 'text', text: `RAF stopped without a final answer: ${msg}` }],
          stopReason: 'stop',
        },
      };
    }
  });

  pi.on('agent_settled', async (event, ctx) => {
    pendingStart = undefined;
    const current = turn;
    if (current === undefined || current.done) return;
    const detail = current.error;
    finalizeTurn(event.aborted ? 'aborted' : 'error', undefined, current.startedAt);
    if (!event.aborted) {
      ctx.ui.notify(
        detail !== undefined && detail !== ''
          ? `RAF run ended early: ${detail}`
          : 'RAF run ended early; the turn was saved',
        detail !== undefined && detail !== '' ? 'error' : 'warning',
      );
    }
  });

  pi.on('session_before_compact', async (event) => {
    if (!enabled) return;
    if (turn !== undefined && !turn.done) return { cancel: true };
    const prep = 'preparation' in event ? event.preparation : undefined;
    if (prep === undefined || typeof prep.firstKeptEntryId !== 'string' || prep.firstKeptEntryId === '') {
      return;
    }
    const summary = buildCompactionSummary(session);
    if (summary === '') return;
    return {
      compaction: {
        summary,
        firstKeptEntryId: prep.firstKeptEntryId,
        tokensBefore: typeof prep.tokensBefore === 'number' ? prep.tokensBefore : 0,
      },
    };
  });

  pi.registerMarkdownTransformer(
    (markdown, { isStreaming }) => {
      if (!enabled || !isStreaming || turn === undefined || turn.done) return markdown;
      return renderProtocolMarkdown(markdown);
    },
    { messageTypes: ['assistant'] },
  );

  pi.on('before_provider_request', async (event) => {
    if (!enabled) return undefined;
    const current = turn;
    if (current !== undefined && !current.done) {
      return current.decorateProviderPayload(event.payload);
    }
    return session.decorateCachedPayload(event.payload);
  });

  pi.registerEntryRenderer(ENTRY_RUN, (entry, { expanded }, theme: Theme) => {
    const data = entry.data as RunEntryData | undefined;
    if (data?.version !== 1 || typeof data.costUsd !== 'number') return new Text('', 0, 0);
    const status = data.status === 'done' ? theme.fg('success', '✓ Done')
      : data.status === 'aborted' ? theme.fg('warning', 'Stopped') : theme.fg('error', '✗ Failed');
    const summary = joinParts([
      plural(data.steps, 'step'), plural(data.folds, 'fold'),
      data.agents > 1 && plural(data.agents - 1, 'specialist'),
      data.queryChunks > 0 && plural(data.queryChunks, 'chunk'),
      duration(data.seconds * 1000), usd(data.costUsd),
    ]);
    const lines = [`${theme.bold('◢◤ RAF')}  ${status}  ${theme.fg('muted', summary)}`];
    if (expanded) {
      const details = joinParts([
        data.deepFolds > 0 && plural(data.deepFolds, 'deep fold'),
        data.formatErrors > 0 && plural(data.formatErrors, 'format error'),
        data.queries > 0 && plural(data.queries, 'query', 'queries'),
        data.cacheRoot !== null && `root cache ${percent(data.cacheRoot)}`,
        data.cacheBranch !== null && `branch cache ${percent(data.cacheBranch)}`,
        data.cacheReader !== null && `reader cache ${percent(data.cacheReader)}`,
      ]);
      if (details) lines.push(theme.fg('muted', details));
    }
    if (data.error) lines.push(theme.fg('error', oneLine(data.error, 400)));
    else if (expanded && data.answer) lines.push(theme.fg('dim', oneLine(data.answer, 400)));
    return new Text(lines.join('\n'), 0, 0);
  });

  function applyConfig(next: RafConfig, ctx: ExtensionContext): void {
    config = next;
    const saved = saveConfig(configPath, next);
    if (!saved.ok) ctx.ui.notify(`RAF config not saved: ${saved.error}`, 'warning');
    refreshChrome(ctx);
  }

  function showSettings(ctx: ExtensionContext): Promise<void> {
    routes = resolveRoutes(ctx, config);
    return openRafSettings(ctx, config, routes, (next) => applyConfig(next, ctx), enabled, (next) => setEnabled(next, ctx));
  }

  pi.registerCommand('raf', {
    description: 'Recursive AgentFold: on/off, settings, status',
    getArgumentCompletions: (prefix: string) => {
      const items = ['on', 'off', 'settings', 'status'].map((value) => ({ value, label: value }));
      const filtered = items.filter((item) => item.value.startsWith(prefix));
      return filtered.length > 0 ? filtered : null;
    },
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      if (arg === 'on' || arg === 'off') {
        setEnabled(arg === 'on', ctx);
        return;
      }
      if (arg === 'status') {
        const run = tracker.sessionTotals();
        const total = run.roles.root.costUsd + run.roles.branch.costUsd + run.roles.llm_query.costUsd;
        ctx.ui.notify(
          `RAF ${enabled ? 'on' : 'off'} · root ${routes?.root.spec ?? '?'} · branch ${routes?.branch.spec ?? '?'} · reader ${routes?.reader.spec ?? '?'} · ` +
            `steps ${run.steps} · folds ${run.folds} · cache ${percent(cacheRate([run.roles.root]))} · ${usd(total)}`,
          'info',
        );
        return;
      }
      await showSettings(ctx);
    },
  });

  pi.registerShortcut(HOTKEY_TOGGLE, {
    description: 'Toggle Recursive AgentFold (RAF)',
    handler: async (ctx) => setEnabled(!enabled, ctx),
  });

  pi.registerShortcut(HOTKEY_CONFIG, {
    description: 'RAF settings',
    handler: showSettings,
  });
}
