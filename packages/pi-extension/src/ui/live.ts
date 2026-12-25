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

/** Use one row for the routes if all three labels fit. */
function routeLines(theme: Theme, routes: Routes, width: number): string[] {
  const rows = ROLES.map((role) => {
    const glyph = roleGlyph(role === 'reader' ? 'llm_query' : role);
    const label = theme.fg('toolTitle', `${glyph} ${role}`);
    return `${label} ${modelLabel(routes[role])}`;
  });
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
  ) {
    this.unsubscribe = tracker.subscribe(() => this.update());
    this.syncTimer();
  }

  private syncTimer(): void {
    if (this.tracker.active || this.tracker.rateLimitRemaining(Date.now()) > 0) {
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
    if (!routes || width < 1) return [];
    const { tracker, theme } = this;
    const now = Date.now();
    const waiting = tracker.rateLimitRemaining(now);
    const run = tracker.runTotals();
    const title = theme.fg('accent', theme.bold('◢◤ RAF'));
    const status = waiting > 0 ? theme.fg('warning', `Retry in ${Math.ceil(waiting / 1000)}s`)
      : tracker.active ? theme.fg('accent', 'Running')
      : tracker.status === 'error' ? theme.fg('error', '✗ Failed')
      : tracker.status === 'aborted' ? theme.fg('warning', 'Stopped')
      : theme.fg('success', tracker.status === 'done' ? '✓ Done' : '● On');
    const heading = `${title}  ${status}`;
    const lines = [tracker.active
      ? withHint(heading, width, theme.fg('dim', `${duration(now - tracker.runStart)}  ·  Esc stop`))
      : withHint(heading, width, theme.fg('dim', IDLE_HINT), theme.fg('dim', '/raf  ·  /raf off'))];
    if (tracker.active) {
      const agents = tracker.agentTree();
      lines.push(...activityLines(theme, agents, tracker.activeReaders));
      const context = agents.find((agent) => agent.depth === 0)?.contextTokens ?? 0;
      const rate = cacheRate([run.roles.root]);
      const metrics = joinParts([
        plural(run.steps, 'step'), plural(run.folds, 'fold'),
        context > 0 && `${tokens(context)} context`,
        rate !== undefined && `cache ${percent(rate)}`,
        run.queryChunks > 0 && plural(run.queryChunks, 'chunk'),
      ]);
      lines.push(theme.fg('muted', metrics));
    } else {
      lines.push(...routeLines(theme, routes, width));
    }
    return lines.map((line) => truncateToWidth(line, width));
  }
}
