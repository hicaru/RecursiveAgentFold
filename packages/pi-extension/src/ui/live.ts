import type { Theme } from '@earendil-works/pi-coding-agent';
import { truncateToWidth, visibleWidth, type TUI } from '@earendil-works/pi-tui';
import { HOTKEY_CONFIG, HOTKEY_TOGGLE } from '../config.js';
import type { Route, Routes } from '../routes.js';
import { cacheRate, oneLine, type AgentSnapshot, type RunTracker } from '../tracker.js';
import { duration, joinParts, percent, plural, roleGlyph, shortModel, tokens } from './format.js';

function keyLabel(key: string): string {
  return key.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

const IDLE_HINT = `${keyLabel(HOTKEY_CONFIG)} settings  ·  ${keyLabel(HOTKEY_TOGGLE)} off`;
const MAX_LIVE_ROWS = 3;
const ROLES = Object.freeze(['root', 'branch', 'reader'] as const);

function modelLabel(route: Route): string {
  const model = shortModel(route.spec);
  return route.thinking === 'off' ? model : `${model}:${route.thinking}`;
}

function withHint(left: string, width: number, ...hints: string[]): string {
  const room = width - visibleWidth(left);
  for (const hint of hints) {
    const gap = room - visibleWidth(hint);
    if (gap >= 2) return `${left}${' '.repeat(gap)}${hint}`;
  }
  return left;
}

function routeLabel(theme: Theme, role: keyof Routes, route: Route | undefined): string {
  const glyph = roleGlyph(role === 'reader' ? 'llm_query' : role);
  const label = theme.fg('toolTitle', `${glyph} ${role}`);
  return `${label} ${route ? modelLabel(route) : '—'}`;
}

/** Use one row for the routes if all three labels fit. */
function routeLines(theme: Theme, routes: Routes, width: number): string[] {
  const rows = ROLES.map((role) => routeLabel(theme, role, routes[role]));
  const inline = rows.join(theme.fg('dim', '  ·  '));
  const lines = visibleWidth(inline) <= width ? [inline] : rows;
  for (const role of ROLES) {
    const missing = routes[role].missing;
    if (missing) lines.push(theme.fg('warning', `! ${role} uses root · unknown model ${missing}`));
  }
  return lines;
}

function activityLines(theme: Theme, agents: readonly AgentSnapshot[], readers: number): string[] {
  const root = agents.find((agent) => agent.depth === 0);
  const running = agents.filter((agent) => agent.depth > 0 && agent.status === 'running');
  const summary = joinParts([
    root?.action ?? 'preparing',
    running.length > 0 && `${running.length} active`,
    readers > 0 && `${plural(readers, 'reader')} scanning`,
  ]);
  const lines = [`${theme.fg('toolTitle', roleGlyph('root'))} ${oneLine(summary)}`];
  for (const [index, agent] of running.slice(0, MAX_LIVE_ROWS).entries()) {
    const rail = index === running.length - 1 ? '╰─' : '├─';
    const scope = oneLine(agent.scope || agent.name, 32);
    const action = oneLine(agent.action ?? 'preparing');
    lines.push(`${theme.fg('dim', rail)} ${theme.bold(scope)} ${theme.fg('muted', action)}`);
  }
  if (running.length > MAX_LIVE_ROWS) lines.push(theme.fg('dim', `╰─ +${running.length - MAX_LIVE_ROWS} more`));
  return lines;
}

/** Show the model routes at rest. Show live work in the same space during a run. */
export class RafWidget {
  private readonly unsubscribe: () => void;
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly tracker: RunTracker,
    private readonly getRoutes: () => Routes | undefined,
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly enabled = true,
  ) {
    this.unsubscribe = tracker.subscribe(() => this.update());
    this.syncTimer();
  }

  private syncTimer(): void {
    if (this.enabled && (this.tracker.active || this.tracker.rateLimitRemaining(Date.now()) > 0)) {
      if (this.timer !== undefined) return;
      this.timer = setInterval(() => this.update(), 1000);
      this.timer.unref?.();
    } else if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private update(): void {
    this.syncTimer();
    this.tui.requestRender();
  }

  dispose(): void {
    this.unsubscribe();
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const routes = this.getRoutes();
    if (width < 1) return [];
    const { tracker, theme } = this;
    const now = Date.now();
    const waiting = tracker.rateLimitRemaining(now);
    const run = tracker.runTotals();
    const title = theme.fg('accent', theme.bold('◢◤ RAF'));
    const mode = this.enabled ? theme.fg('success', '● On') : theme.fg('dim', '○ Off');
    const status = !this.enabled ? ''
      : waiting > 0 ? theme.fg('warning', `Retry in ${Math.ceil(waiting / 1000)}s`)
      : tracker.active ? theme.fg('accent', 'Running')
      : tracker.status === 'error' ? theme.fg('error', '✗ Failed')
      : tracker.status === 'aborted' ? theme.fg('warning', 'Stopped')
      : tracker.status === 'done' ? theme.fg('success', '✓ Done') : '';
    const heading = [title, mode, status].filter(Boolean).join('  ');
    const roles = tracker.sessionTotals().roles;
    const hit = percent(cacheRate(Object.values(roles)));
    const details = [theme.fg('muted', `cache hit ${hit}`)];
    if (this.enabled && roles.root.promptTokens > 0 && (roles.branch.promptTokens > 0 || roles.llm_query.promptTokens > 0)) {
      details.push(theme.fg('muted', `root ${percent(cacheRate([roles.root]))}`));
    }
    const showRoutes = this.enabled && !tracker.active && routes !== undefined;
    if (!showRoutes) details.push(routeLabel(theme, 'branch', routes?.branch));
    const lines = [heading];
    for (const detail of details) {
      const combined = joinParts([lines.at(-1), detail]);
      if (visibleWidth(combined) <= width) lines[lines.length - 1] = combined;
      else lines.push(detail);
    }
    const first = lines[0] ?? heading;
    lines[0] = !this.enabled ? withHint(first, width, theme.fg('dim', '/raf on'))
      : tracker.active ? withHint(first, width, theme.fg('dim', `${duration(now - tracker.runStart)}  ·  Esc stop`))
      : withHint(first, width, theme.fg('dim', IDLE_HINT), theme.fg('dim', '/raf  ·  /raf off'));
    if (this.enabled && tracker.active) {
      const agents = tracker.agentTree();
      lines.push(...activityLines(theme, agents, tracker.activeReaders));
      const context = agents.find((agent) => agent.depth === 0)?.contextTokens ?? 0;
      const metrics = joinParts([
        plural(run.steps, 'step'), plural(run.folds, 'fold'),
        context > 0 && `${tokens(context)} context`,
        run.queryChunks > 0 && plural(run.queryChunks, 'chunk'),
      ]);
      lines.push(theme.fg('muted', metrics));
    } else if (showRoutes) {
      lines.push(...routeLines(theme, routes, width));
    }
    return lines.map((line) => truncateToWidth(line, width));
  }
}
