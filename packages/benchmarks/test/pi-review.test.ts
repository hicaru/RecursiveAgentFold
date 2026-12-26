import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { measure } from '../src/pi-ab/metrics.js';
import { reviewCase } from '../src/pi-ab/review.js';

interface Policy {
  readonly unit: number;
  readonly threshold: number;
  readonly rebate: number;
  readonly minimum: number;
  readonly fee: number;
}

it('checks the defect list against every valid quantity in the generated project', () => {
  const audit = reviewCase(43, 'audit');
  const local = reviewCase(43, 'inspect');
  expect(local.files).toEqual(audit.files);
  expect(Object.keys(audit.files)).toHaveLength(165);
  const dir = mkdtempSync(join(tmpdir(), 'review-fixture-'));
  const load = createRequire(import.meta.url);
  const found: string[] = [];
  const scoped: string[] = [];
  let checked = 0;
  try {
    for (const [name, source] of Object.entries(audit.files)) {
      if (!name.endsWith('.cjs')) continue;
      const file = join(dir, `${dirname(name)}-${basename(name)}`);
      writeFileSync(file, source);
      const exports = load(file) as Record<string, (q: number) => number>;
      const catalog = JSON.parse(audit.files[`${dirname(name)}/catalog.json`] ?? '{}') as Record<string, Policy>;
      for (const [id, quote] of Object.entries(exports)) {
        const spec = catalog[id];
        if (!spec) throw new Error('Missing price rule');
        checked++;
        let wrong = false;
        for (let q = 1; q <= 1000; q++) {
          let amount = q * spec.unit;
          if (q >= spec.threshold) amount -= spec.rebate;
          if (amount < spec.minimum) amount += spec.fee;
          if (quote(q) !== amount) wrong = true;
        }
        if (wrong) {
          found.push(id);
          if (local.prompt.includes(name)) scoped.push(id);
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  expect(checked).toBe(1920);
  expect(found).toHaveLength(16);
  expect(found).toEqual(audit.expected);
  expect(scoped).toEqual(local.expected);
  expect(scoped).toHaveLength(1);
});

it('scores missing and extra findings separately and ignores order', () => {
  const task = reviewCase(44, 'audit');
  expect(task.expected).not.toEqual(reviewCase(43, 'audit').expected);
  expect(measure([], task, [...task.expected].reverse())).toMatchObject({ match: true, findings: { hits: 16, f1: 1 } });
  expect(measure([], task, [...task.expected.slice(1), 'other'])).toMatchObject({
    match: false, findings: { hits: 15, missed: 1, extra: 1, f1: 15 / 16 },
  });
  expect(measure([], task, []).findings?.missed).toBe(16);
});
