import { rng } from '../util/rng.js';
import type { PiCase } from './tasks.js';

const regions = Object.freeze(['east', 'north', 'south', 'west']);
const batches = 40;
const perBatch = 12;
const policy = `Each directory has a catalog.json and CommonJS price functions.
Each catalog key is the unique name of an exported function.
The quantity q is an integer from 1 to 1000. All prices are in cents.
Start with q * unit. If q >= threshold, subtract rebate once.
If this discounted total is less than minimum, add fee once.
The function must return the resulting integer for every valid q.`;

/** Use the same source tree for a local check and a full review. */
export function reviewCase(seed: number, id: 'inspect' | 'audit'): PiCase {
  const random = rng(seed);
  const draw = (n: number) => Math.floor(random() * n);
  const files: Record<string, string> = { 'POLICY.md': policy };
  const defects = new Map<string, string>();
  for (const region of regions) {
    const catalog: Record<string, object> = {};
    const mutations = new Map(Array.from({ length: 4 }, (_, i) => [i * 10 + draw(10), draw(perBatch)] as const));
    for (let batch = 0; batch < batches; batch++) {
      const path = `${region}/part${batch}.cjs`;
      files[path] = Array.from({ length: perBatch }, (_, i) => {
        const name = `${region}_${batch * perBatch + i}`;
        const unit = 50 + draw(450);
        const threshold = 20 + draw(50);
        const rebate = 10 + draw(30);
        const minimum = (4 + draw(10)) * unit;
        const fee = 50 + draw(100);
        catalog[name] = { unit, threshold, rebate, minimum, fee };
        const mutation = mutations.get(batch) === i ? Math.floor(batch / 10) : -1;
        if (mutation >= 0) defects.set(name, path);
        const cutoff = threshold + Number(mutation === 0);
        const boundary = minimum + Number(mutation === 1);
        const discount = rebate + Number(mutation === 2);
        const charge = fee + Number(mutation === 3);
        const eligible = draw(2) ? `q >= ${cutoff}` : `q > ${cutoff - 1}`;
        const low = draw(2) ? `net < ${boundary}` : `net <= ${boundary - 1}`;
        return [
          `exports.${name} = function quote(q) {`,
          `  const subtotal = q * ${unit};`,
          `  const discount = ${eligible} ? ${discount} : 0;`,
          '  const net = subtotal - discount;',
          `  const surcharge = ${low} ? ${charge} : 0;`,
          '  return net + surcharge;',
          '};',
        ].join('\n');
      }).join('\n\n');
    }
    files[`${region}/catalog.json`] = JSON.stringify(catalog, null, 2);
  }
  const first = defects.values().next().value;
  const scope = id === 'inspect' ? `Review only ${first}.` :
    `Review every .cjs file in ${regions.join(', ')}. If Bash has subagents, assign one worker per directory with subagents -p and wait. Otherwise review them yourself.`;
  const expected = Array.from(defects).filter(([, path]) => id === 'audit' || path === first).map(([name]) => name);
  return {
    id, files, expected, unordered: true,
    ...(id === 'audit' ? { delegation: { type: 'subagent' as const, count: regions.length } } : {}),
    prompt: `${scope} Find all price functions that disagree with POLICY.md and their local catalog.json for any valid quantity. Do not change the source. Write only the incorrect export names to result.txt, one per line.`,
  };
}
