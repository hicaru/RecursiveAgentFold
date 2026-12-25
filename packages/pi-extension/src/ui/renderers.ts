import type { Theme, ToolRenderResultOptions } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';
import type { RafToolDetails } from '../turn.js';
import { type AgentSnapshot, type CallSnapshot, oneLine } from '../tracker.js';
import { badge, clip, duration, percent, plural, roleGlyph, SEP, spinnerFrame, tokens } from './format.js';

/**
 * RAF tool rows.
 *
 * Two registers, nothing else:
 *   call   — one dense line: `BR branch · 3 tasks`
 *   result — agent tree while running, a receipt line when done
 *
 * Every glyph here is width 1, so rows stay aligned in any terminal and in
 * any font. No boxes, no padding art: the data is the decoration.
 */

interface ResultContext {
  readonly isError: boolean;
  readonly durationMs?: number;
}

const MAX_AGENTS = 8;
const MAX_QUERIES = 3;
const TAIL = 60;

/** `BR branch packages/engine` or `BR branch 3 tasks` — what this call is about, in one line. */
export function rafRenderCall(name: string, label: string) {
  return (args: unknown, theme: Theme): Text => {
    const record = (args ?? {}) as Record<string, unknown>;
    const parts: string[] = [];
    if (Array.isArray(record.tasks)) {
      const single =
        record.tasks.length === 1 && record.tasks[0] !== null && typeof record.tasks[0] === 'object'
          ? (record.tasks[0] as Record<string, unknown>)
          : undefined;
      if (single !== undefined && typeof single.scope === 'string' && single.scope.trim() !== '') {
        parts.push(clip(oneLine(single.scope, 48), 40));
      } else {
        parts.push(plural(record.tasks.length, 'task'));
      }
    } else if (typeof record.scope === 'string' && record.scope !== '') {
      parts.push(clip(oneLine(record.scope, 48), 40));
    }
    for (const key of ['query', 'pattern', 'expression', 'document', 'file_path', 'path', 'template']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim() !== '') {
        parts.push(clip(oneLine(value, 80), 52));
        break;
      }
    }
    if (typeof record.mode === 'string' && record.mode !== '') parts.push(record.mode);
    if (typeof record.max_matches === 'number') parts.push(`≤${record.max_matches}`);
    if (typeof record.depth === 'number') parts.push(`d${record.depth}`);

    const tag = `${theme.fg('toolTitle', theme.bold(badge(name)))} ${theme.fg('muted', name)}`;
    const detail = parts.length === 0 ? '' : ` ${theme.fg('dim', parts.join(SEP))}`;
    const suffix = label === '' ? '' : ` ${theme.fg('dim', `[${label}]`)}`;
    return new Text(`${tag}${detail}${suffix}`, 0, 0);
  };
}

function statusIcon(theme: Theme, agent: AgentSnapshot, now: number): string {
  if (agent.status === 'running') return theme.fg('accent', spinnerFrame(now));
  if (agent.status === 'done') return theme.fg('success', '✔');
  return theme.fg('error', '✖');
}

/** `cache 17% · 24K` — compact specialist telemetry. */
function agentMeta(agent: AgentSnapshot): string {
  const meta: string[] = [];
  if (agent.action) meta.push(clip(oneLine(agent.action), 40));
  if (agent.steps > 0) meta.push(plural(agent.steps, 'step'));
  if (agent.folds > 0) meta.push(plural(agent.folds, 'fold'));
  if (agent.promptTokens > 0) {
    const rate = agent.cachedTokens / agent.promptTokens;
    meta.push(`cache ${percent(rate)}`);
  }
  const contextSize = agent.contextTokens > 0 ? agent.contextTokens : agent.promptTokens + agent.completionTokens;
  if (contextSize > 0) meta.push(tokens(contextSize));
  return meta.join(SEP);
}

function branchRail(agents: readonly AgentSnapshot[], index: number): string {
  const agent = agents[index];
  if (!agent) return '';
  const rails = new Array<string>(Math.min(3, agent.depth));
  for (let level = 1; level <= rails.length; level++) {
    const next = agents.slice(index + 1).find((node) => node.depth <= level);
    const more = next?.depth === level;
    rails[level - 1] = level === rails.length ? (more ? '├─' : '╰─') : (more ? '│  ' : '   ');
  }
  return rails.join('');
}

function agentRow(theme: Theme, agent: AgentSnapshot, prefix: string, now: number): string {
  const name = agent.depth === 0 ? 'root' : oneLine(agent.scope ?? agent.name, 48);
  const meta = agentMeta(agent);
  const metaPart = meta === '' ? '' : ` ${theme.fg('muted', meta)}`;
  const failPart =
    agent.status === 'failed'
      ? ` ${theme.fg('error', clip(oneLine(agent.terminated ?? 'failed', 80), TAIL))}`
      : '';
  return `${prefix}${statusIcon(theme, agent, now)} ${theme.bold(name)}${metaPart}${failPart}`;
}

/** Keep the parent rails visible for nested specialists. */
function snapshotLines(theme: Theme, call: CallSnapshot, now: number): string[] {
  const lines: string[] = [];
  const agents = call.agents.filter((agent) => agent.depth > 0 || agent.steps > 0).slice(0, MAX_AGENTS);
  for (const [index, agent] of agents.entries()) {
    if (agent.depth === 0) {
      lines.push(agentRow(theme, agent, '', now));
      continue;
    }
    const rail = branchRail(agents, index);
    lines.push(agentRow(theme, agent, `${theme.fg('dim', rail)} `, now));
  }
  const hidden = call.agents.length - agents.length;
  if (hidden > 0) lines.push(theme.fg('dim', `   … ${plural(hidden, 'agent')} omitted`));

  for (const query of call.queries.slice(0, MAX_QUERIES)) {
    const hitRate = query.chunks > 0 ? query.relevant / query.chunks : undefined;
    const parts = [
      `${query.relevant}/${query.chunks}`,
      hitRate === undefined ? '–' : percent(hitRate),
      `${query.memoHits} memo`,
      `${tokens(query.chunkTokens)}/ch`,
    ];
    lines.push(
      `${theme.fg('dim', `   ${roleGlyph('llm_query')}`)} ${theme.fg('muted', query.mode)} ${clip(oneLine(query.query, 80), 44)} ${theme.fg('dim', parts.join(SEP))}`,
    );
  }
  if (call.queries.length > MAX_QUERIES) lines.push(theme.fg('dim', `   … +${call.queries.length - MAX_QUERIES} queries`));

  const chunks = call.readerDone + call.readerActive;
  if (chunks > 0) {
    const activity = call.readerActive > 0 ? ` · ${call.readerActive} reading` : '';
    lines.push(theme.fg('dim', `   reader · ${plural(call.readerDone, 'chunk')} read${activity}`));
  }
  return lines;
}

function firstText(result: { content: Array<{ type: string; text?: string }> }): string {
  for (const block of result.content) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') return block.text;
  }
  return '';
}

/** `✔ BR · 3 lines · 412 chars · 1.8s` */
function receipt(theme: Theme, details: RafToolDetails | undefined, context?: ResultContext): string {
  if (context?.isError) return theme.fg('error', '✗ Tool failed');
  if (details === undefined) return '';
  const parts = [plural(details.lines, 'line'), `${details.chars} chars`];
  const call = details.call;
  const elapsed = context?.durationMs ?? (call?.endedAt !== undefined ? call.endedAt - call.startedAt : undefined);
  if (elapsed !== undefined) parts.push(duration(elapsed));
  const mark = theme.fg('success', '✔');
  return `${mark} ${theme.fg('toolTitle', theme.bold(badge(details.tool)))} ${theme.fg('dim', parts.join(SEP))}`;
}

/** Result renderer for RAF tools: live tree while running, receipt + body when done. */
export function rafRenderResult(
  result: { content: Array<{ type: string; text?: string }>; details: unknown },
  options: ToolRenderResultOptions,
  theme: Theme,
  context?: ResultContext,
): Text {
  const details = result.details as RafToolDetails | undefined;
  const text = firstText(result);
  const now = Date.now();

  if (options.isPartial) {
    const call = details?.call;
    if (call === undefined) {
      return new Text(`${theme.fg('accent', spinnerFrame(now))} ${theme.fg('dim', 'working…')}`, 0, 0);
    }
    const running = call.agents.filter((agent) => agent.status === 'running').length;
    const done = call.agents.filter((agent) => agent.status === 'done').length;
    const failed = call.agents.length - running - done;
    const parts = call.agents.length ? [`${running} running`, `${done}/${call.agents.length} done`] : [];
    if (failed) parts.push(theme.fg('error', `${failed} failed`));
    if (call.readerActive) parts.push(`${call.readerActive} reading`);
    if (!parts.length) parts.push('working…');
    const head = `${theme.fg('accent', spinnerFrame(now))} ${theme.fg('muted', details?.tool ?? 'raf')} ${theme.fg('dim', parts.join(SEP))}`;
    return new Text([head, ...snapshotLines(theme, call, now).slice(0, MAX_AGENTS)].join('\n'), 0, 0);
  }

  const lines: string[] = [];
  if (details?.call !== undefined) lines.push(...snapshotLines(theme, details.call, now));

  const head = clip(oneLine(text.split('\n', 1)[0] ?? '', 200), options.expanded ? 200 : 120);
  if (head !== '') lines.push(`${theme.fg('dim', '│')} ${options.expanded ? theme.fg('muted', head) : head}`);

  if (options.expanded) {
    const body = text.split('\n', 42);
    for (const line of body.slice(1, 41)) lines.push(`${theme.fg('dim', '│')} ${theme.fg('dim', line)}`);
    if (body.length > 41) lines.push(theme.fg('dim', '│ …'));
  }

  const foot = receipt(theme, details, context);
  if (foot !== '') lines.push(foot);
  return new Text(lines.join('\n'), 0, 0);
}