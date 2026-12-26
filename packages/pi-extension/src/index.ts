import { delimiter, join } from 'node:path';
import { createBashToolDefinition, getAgentDir, type ExtensionAPI, type ExtensionContext, type Theme } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';
import { withSubagents } from '@raf/engine/source';
import { HOTKEY_CONFIG, HOTKEY_TOGGLE, loadConfig, saveConfig, type RafConfig } from './config.js';
import { resolveRoutes, type Routes } from './routes.js';
import {
  buildCompactionSummary,
  ENTRY_MODE,
  ENTRY_RUN,
  ENTRY_STATE,
  messageText,
  SessionState,
  type TurnStatus,
} from './state.js';
import { cacheRate, oneLine, RunTracker } from './tracker.js';
import { RafTurn } from './turn.js';
import { duration, joinParts, percent, plural, usd } from './ui/format.js';
import { RafWidget } from './ui/live.js';
import { openRafSettings } from './ui/settings.js';

const CONFIG_FILE = 'raf.json';
const WIDGET_LIVE = 'raf-live';

/** Persisted run summary (custom entry data for `/tree` and reload). */
interface RunEntryData {
  readonly version: 1;
  readonly status: TurnStatus;
  readonly steps: number;
  readonly folds: number;
  readonly deepFolds: number;
  readonly agents: number;
  readonly queries: number;
  readonly summaryCalls: number;
  readonly cacheRoot: number | null;
  readonly cacheBranch: number | null;
  readonly cacheReader: number | null;
  readonly costUsd: number;
  readonly seconds: number;
  readonly answer: string;
  readonly error?: string;
}

export interface RafExtensionOptions {
  readonly configPath?: string;
  readonly subagentsOnly?: boolean;
}

export default function rafExtension(pi: ExtensionAPI, options?: RafExtensionOptions): void {
  const subagentsOnly = options?.subagentsOnly === true;
  const stateEntry = subagentsOnly ? 'subagents-state' : ENTRY_STATE;
  const runEntry = subagentsOnly ? 'subagents-run' : ENTRY_RUN;
  const configPath = options?.configPath ?? join(getAgentDir(), CONFIG_FILE);
  let config: RafConfig = loadConfig(configPath);
  let enabled = false;
  let session = new SessionState();
  let tracker = new RunTracker();
  let shellInstalled = false;
  let pendingStart: string | undefined;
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
      if (entry.customType === stateEntry) stateData = entry.data;
      else if (!subagentsOnly && entry.customType === ENTRY_MODE) {
        const value = (entry.data as { enabled?: unknown } | undefined)?.enabled;
        if (typeof value === 'boolean') mode = value;
      }
    }
    pendingStart = undefined;
    turn?.finish('aborted');
    turn = undefined;
    tracker = new RunTracker();
    session = new SessionState();
    enabled = subagentsOnly || (mode ?? config.enabledByDefault);
    session.restore(stateData);
  }

  function installShell(ctx: ExtensionContext): void {
    if (!enabled || shellInstalled || process.platform === 'win32') return;
    const bash = pi.getAllTools().find(tool => tool.name === 'bash');
    if (bash?.sourceInfo.source !== 'builtin') return;
    const settings = pi.getSettings();
    const options = { shellPath: settings.shellPath, commandPrefix: settings.shellCommandPrefix };
    const base = createBashToolDefinition(ctx.cwd, options);
    pi.registerTool({
      ...base,
      reachesTools: () => 'all',
      async execute(id, params, signal, update, toolCtx) {
        const current = turn;
        if (!enabled || !current || current.done) {
          return base.execute(id, params, signal, update, toolCtx);
        }
        return withSubagents(current.command(toolCtx), bin => {
          const local = createBashToolDefinition(toolCtx.cwd, {
            ...options,
            spawnHook: shell => ({ ...shell, env: { ...shell.env, PATH: `${bin}${delimiter}${shell.env.PATH ?? ''}` } }),
          });
          return local.execute(id, params, signal, update, toolCtx);
        });
      },
    });
    shellInstalled = true;
  }

  function refreshChrome(ctx: ExtensionContext): void {
    routes = resolveRoutes(ctx, config);
    if (subagentsOnly || ctx.mode !== 'tui') return detachLiveWidget();
    lastUi = ctx;
    ctx.ui.setWidget(
      WIDGET_LIVE,
      (tui, theme) => new RafWidget(tracker, () => routes, tui, theme, enabled),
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
    installShell(ctx);
    refreshChrome(ctx);
    ctx.ui.notify(next ? `RAF on — root ${routes?.root.spec ?? '(model set by /model)'}` : 'RAF off — standard pi agent', 'info');
  }

  function finalizeTurn(status: TurnStatus, result: { answer: string | null } | undefined, startedAt: number): void {
    const current = turn;
    if (current === undefined || current.done) return;
    const errorText = status === 'error' && current.error !== undefined ? oneLine(current.error, 400) : '';
    const previous = session.tasks;
    current.finish(status);
    const run = tracker.runTotals();
    const seconds = (Date.now() - startedAt) / 1000;
    const cost = run.roles.root.costUsd + run.roles.branch.costUsd + run.roles.reader.costUsd;
    if (!subagentsOnly || session.tasks.some((job, index) => job !== previous[index])) {
      pi.appendEntry(stateEntry, session.snapshot(status));
    }
    const emptyAbort =
      status === 'aborted' &&
      run.steps === 0 &&
      run.roles.root.calls === 0 &&
      run.agents <= 1 &&
      run.queries === 0;
    if (!emptyAbort) {
      pi.appendEntry(runEntry, {
        version: 1,
        status,
        steps: run.steps,
        folds: run.folds,
        deepFolds: run.deepFolds,
        agents: run.agents,
        queries: run.queries,
        summaryCalls: run.summaryCalls,
        cacheRoot: cacheRate([run.roles.root]) ?? null,
        cacheBranch: cacheRate([run.roles.branch]) ?? null,
        cacheReader: cacheRate([run.roles.reader]) ?? null,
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
    installShell(ctx);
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
    pendingStart = event.prompt;
  });

  pi.on('context_with_system', async (event, ctx) => {
    if (!enabled) return;
    if (!turn && pendingStart !== undefined) {
      routes = resolveRoutes(ctx, config);
      if (!routes) return;
      turn = new RafTurn({ ctx, config, session, routes, tracker, subagentsOnly, prompt: pendingStart,
        shell: shellInstalled, active: () => pi.getActiveTools() });
      pendingStart = undefined;
      refreshChrome(ctx);
    }
    const current = turn;
    if (!current || current.done) return;
    current.link(ctx.signal);
    try {
      const messages = await current.prepareRequest(event.messages);
      if (current === turn && !current.done) return { messages };
    } catch (error) {
      if (current !== turn || current.done) return;
      current.error = error instanceof Error ? error.message : String(error);
      finalizeTurn(ctx.signal?.aborted ? 'aborted' : 'error', undefined, current.startedAt);
    }
  });

  pi.on('message_end', async (event, ctx) => {
    if (!enabled) return;
    const current = turn;
    if (event.message.role === 'user' && !current && pendingStart === undefined) {
      pendingStart = messageText(event.message);
      return;
    }
    if (event.message.role !== 'assistant' || !current || current.done) return;
    try {
      const status = await current.acceptResponse(event.message);
      if (status && current === turn) finalizeTurn(status, { answer: messageText(event.message) }, current.startedAt);
    } catch (error) {
      if (current !== turn || current.done) return;
      current.error = error instanceof Error ? error.message : String(error);
      finalizeTurn(ctx.signal?.aborted ? 'aborted' : 'error', undefined, current.startedAt);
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
          : 'Run ended early. The turn was saved.',
        detail !== undefined && detail !== '' ? 'error' : 'warning',
      );
    }
  });

  if (subagentsOnly) return;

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

  pi.registerEntryRenderer(ENTRY_RUN, (entry, { expanded }, theme: Theme) => {
    const data = entry.data as RunEntryData | undefined;
    if (data?.version !== 1 || typeof data.costUsd !== 'number') return new Text('', 0, 0);
    const status = data.status === 'done' ? theme.fg('success', '✓ Done')
      : data.status === 'aborted' ? theme.fg('warning', 'Stopped') : theme.fg('error', '✗ Failed');
    const summary = joinParts([
      plural(data.steps, 'step'), plural(data.folds, 'fold'),
      data.agents > 1 && plural(data.agents - 1, 'specialist'),
      data.summaryCalls > 0 && plural(data.summaryCalls, 'summary call'),
      duration(data.seconds * 1000), usd(data.costUsd),
    ]);
    const lines = [`${theme.bold('◢◤ RAF')}  ${status}  ${theme.fg('muted', summary)}`];
    if (expanded) {
      const details = joinParts([
        data.deepFolds > 0 && plural(data.deepFolds, 'deep fold'),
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
        const total = run.roles.root.costUsd + run.roles.branch.costUsd + run.roles.reader.costUsd;
        ctx.ui.notify(
          `RAF ${enabled ? 'on' : 'off'} · root ${routes?.root.spec ?? '?'} · branch ${routes?.branch.spec ?? '?'} · reader ${routes?.reader.spec ?? '?'} · ` +
            `steps ${run.steps} · folds ${run.folds} · cache hit ${percent(cacheRate(Object.values(run.roles)))} · ${usd(total)}`,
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
