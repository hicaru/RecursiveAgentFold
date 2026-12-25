import { describe, expect, it, vi } from 'vitest';
import type { Theme } from '@earendil-works/pi-coding-agent';
import { visibleWidth, type TUI } from '@earendil-works/pi-tui';
import type { Routes } from '../src/routes.js';
import { RunTracker, type AgentSnapshot, type CallSnapshot } from '../src/tracker.js';
import { RafWidget } from '../src/ui/live.js';
import { rafRenderCall, rafRenderResult } from '../src/ui/renderers.js';

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

const routes: Routes = {
  root: { model: {} as never, spec: 'zai-coding-cn/glm-5.3-flash', thinking: 'max', inherited: false },
  branch: { model: {} as never, spec: 'zai-coding-cn/glm-5.3-flash', thinking: 'max', inherited: true },
  reader: { model: {} as never, spec: 'zai-coding-cn/glm-5.3', thinking: 'off', inherited: false },
};

describe('RAF dashboard', () => {
  it('fits the routes on one line on wide screens and stacks them on narrow screens', () => {
    const widget = new RafWidget(new RunTracker(), () => routes, { requestRender: vi.fn() } as unknown as TUI, theme);
    const wide = widget.render(140);
    expect(wide).toHaveLength(2);
    expect(wide[0]).toContain('Ctrl+Shift+A settings');
    expect(wide[0]).toContain('Ctrl+Shift+R off');
    expect(wide[1]).toBe('◉ root glm-5.3-flash:max  ·  ⑂ branch glm-5.3-flash:max  ·  ⟂ reader glm-5.3');
    const narrow = widget.render(40);
    expect(narrow[0]).toContain('● On · cache hit —');
    expect(narrow.slice(1)).toEqual(['◉ root glm-5.3-flash:max', '⑂ branch glm-5.3-flash:max', '⟂ reader glm-5.3']);
    widget.dispose();
  });

  it('keeps the branch model and weighted cache hit rate visible across runs and modes', () => {
    const tracker = new RunTracker();
    const tui = { requestRender: vi.fn() } as unknown as TUI;
    const widget = new RafWidget(tracker, () => routes, tui, theme);
    tracker.startRun();
    for (const role of ['root', 'branch'] as const) {
      tracker.apply({ type: 'llm_call', agent: role, step: 0, role, model: 'sample', latencyMs: 1,
        usage: { promptTokens: role === 'root' ? 300 : 100, cachedTokens: 100, completionTokens: 10 } });
    }
    expect(widget.render(120)[0]).toContain('● On  Running · cache hit 50% · root 33% · ⑂ branch glm-5.3-flash');
    tracker.endRun();
    expect(widget.render(80)[0]).toContain('● On  ✓ Done · cache hit 50%');
    widget.dispose();
    const off = new RafWidget(tracker, () => routes, tui, theme, false);
    const compact = off.render(38);
    expect(compact[0]).toContain('○ Off · cache hit 50%');
    expect(compact[1]).toContain('⑂ branch glm-5.3-flash');
    off.dispose();
  });

  it('keeps fallback warnings visible and respects terminal column widths', () => {
    const missing = { ...routes, branch: { ...routes.branch, missing: 'provider/unavailable' } };
    const ansi = { ...theme, fg: (_color: string, text: string) => `\u001b[34m${text}\u001b[0m`, bold: (text: string) => text } as unknown as Theme;
    const widget = new RafWidget(new RunTracker(), () => missing, { requestRender: vi.fn() } as unknown as TUI, ansi);
    expect(widget.render(100).at(-1)).toContain('unknown model provider/unavailable');
    for (const width of [0, 1, 8, 16, 36, 40, 64, 80, 120]) {
      for (const line of widget.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    }
    widget.dispose();
  });

  it('shows live actions, reader counts, backoff and final status, and stops redrawing', () => {
    vi.useFakeTimers();
    const tracker = new RunTracker();
    const requestRender = vi.fn();
    const widget = new RafWidget(tracker, () => routes, { requestRender } as unknown as TUI, theme);
    try {
      tracker.startRun();
      tracker.apply({ type: 'run_start', agent: 'root', depth: 0, question: 'Study' });
      tracker.apply({ type: 'step_start', agent: 'root', depth: 0, step: 4, contextTokens: 25000, blocks: 4 });
      tracker.beginCall('b', 'branch');
      tracker.readerStarted();
      for (let i = 1; i <= 5; i++) {
        const agent = `agent-${i}`;
        tracker.apply({ type: 'run_start', agent, parent: 'root', scope: `資料-${i}`, depth: 1, question: 'Study' });
        tracker.apply({ type: 'tool_call', agent, step: 0, action: { name: 'read', arguments: { path: 'note' } }, motivation: 'Check' });
      }
      const activity = widget.render(90).join('\n');
      expect(activity).toContain('資料-1 read note');
      expect(activity).toContain('1 reader scanning');
      expect(activity).toContain('+2 more');
      expect(activity).toContain('1 step · 0 folds · 25K context');
      for (const line of widget.render(24)) expect(visibleWidth(line)).toBeLessThanOrEqual(24);
      tracker.setRateLimit(Date.now() + 5000);
      vi.advanceTimersByTime(2000);
      expect(widget.render(30)[0]).toContain('Retry in 3s');
      vi.advanceTimersByTime(3000);
      expect(widget.render(90)[0]).toContain('Running');
      tracker.endRun('aborted');
      expect(widget.render(80)[0]).toContain('Stopped');
      widget.dispose();
      requestRender.mockClear();
      tracker.startRun();
      vi.advanceTimersByTime(5000);
      expect(requestRender).not.toHaveBeenCalled();
    } finally {
      widget.dispose();
      vi.useRealTimers();
    }
  });
});

describe('BR branch renderer', () => {
  it('does not mark failed tools as successful', () => {
    const result = rafRenderResult(
      { content: [{ type: 'text', text: 'File not found' }], details: { tool: 'read', lines: 1, chars: 14 } },
      { expanded: false, isPartial: false }, theme, { isError: true },
    ).render(60).join('\n');
    expect(result).toContain('File not found');
    expect(result).toContain('✗ Tool failed');
    expect(result).not.toContain('✔');
  });

  it('keeps the parent rail through nested specialists and shows cache and context', () => {
    const callHeader = rafRenderCall('branch', '')({ scope: 'packages/engine', task: 'Inspect' }, theme)
      .render(200)
      .map((line) => line.trimEnd());
    expect(callHeader).toEqual(['BR branch packages/engine']);

    const mkAgent = (name: string, depth: number, scope: string, parent: string): AgentSnapshot => ({
      name,
      depth,
      parent,
      scope,
      task: 'Inspect',
      status: 'running',
      step: 1,
      steps: 1,
      contextTokens: 24_000,
      blocks: 2,
      folds: 0,
      deepFolds: 0,
      promptTokens: 24_000,
      cachedTokens: 4_080,
      completionTokens: 500,
      calls: 1,
      startedAt: 1_000,
      log: [],
    });

    const call: CallSnapshot = {
      tool: 'branch',
      startedAt: 1_000,
      agents: [
        mkAgent('sub_1', 1, 'packages/engine', 'root'),
        mkAgent('sub_1_1', 2, 'packages/subs', 'sub_1'),
        mkAgent('sub_2', 1, 'packages/test', 'root'),
      ],
      queries: [],
      readerActive: 0,
      readerDone: 0,
    };

    const resultLines = rafRenderResult(
      { content: [{ type: 'text', text: 'running…' }], details: { tool: 'branch', call, lines: 0, chars: 0 } },
      { expanded: false, isPartial: true },
      theme,
    )
      .render(200)
      .map((line) => line.trimEnd());

    expect(resultLines).toHaveLength(4);
    expect(resultLines[0]).toMatch(/^. branch 3 running · 0\/3 done$/);
    expect(resultLines[1]).toMatch(/^├─ . packages\/engine 1 step · cache 17% · 24K$/);
    expect(resultLines[2]).toMatch(/^│  ╰─ . packages\/subs 1 step · cache 17% · 24K$/);
    expect(resultLines[3]).toMatch(/^╰─ . packages\/test 1 step · cache 17% · 24K$/);
  });
});
