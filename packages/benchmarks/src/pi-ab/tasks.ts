import { reviewCase } from './review.js';
import { rng } from '../util/rng.js';

export interface PiCase {
  readonly id: string;
  readonly prompt: string;
  readonly files: Readonly<Record<string, string>>;
  readonly expected: readonly string[];
  readonly delegation?: { readonly type: 'subagent' | 'llm'; readonly count: number; readonly readerFiles?: readonly string[] };
  readonly project?: { readonly commit: string; readonly probe: string; readonly editable: string };
  readonly unordered?: boolean;
  readonly reads?: readonly string[];
  readonly checks?: readonly { readonly input: string; readonly expected: string }[];
}

export function cases(seed: number, diagnostic?: string): readonly PiCase[] {
  if (diagnostic === 'inspect' || diagnostic === 'audit') return [reviewCase(seed, diagnostic)];
  const deep = diagnostic === 'deep';
  const delegate = diagnostic === 'delegate';
  const random = rng(seed);
  const amount = () => Math.floor(100 + random() * 900);
  const code = () => Math.floor(random() * 0x10000000).toString(16).padStart(7, '0');
  const ledger = () => {
    const rows = [amount(), -amount(), amount(), amount(), -amount(), amount()].map((value, i) => ({
      value, status: i === 2 ? 'void' : i === 4 ? 'pending' : 'paid',
    }));
    const sum = rows.reduce((total, row) => row.status === 'paid' ? total + row.value : total, 0);
    return { rows, sum, csv: ['value,status', ...rows.map(row => `${row.value},${row.status}`)].join('\n') };
  };
  const left = ledger();
  const right = ledger();
  if (diagnostic === 'pipeline') {
    const files: Record<string, string> = {};
    const expected: string[] = [];
    for (const [side, data] of [['left', left], ['right', right]] as const) {
      const approved = code();
      const marker = Math.floor(random() * 100);
      files[`${side}.txt`] = Array.from({ length: 100 }, (_, i) => i === marker
        ? `Approved: ${approved}` : `${i % 2 ? 'Draft' : 'Rejected'}: ${code()}`).join('\n');
      files[`${side}.csv`] = data.csv;
      expected.push(approved, String(data.sum));
    }
    return [{
      id: diagnostic, files, expected: [...expected, String(left.sum + right.sum)],
      delegation: { type: 'subagent', count: 2, readerFiles: ['left.txt', 'right.txt'] },
      prompt: 'For each side (left, right), find the approved code in SIDE.txt and sum signed paid values in SIDE.csv. If Bash has subagents, start two workers with subagents -p, one per side. Tell each worker to pipe its entire text file to subagents -t llm -p "Return only the approved code" -w and calculate its CSV sum locally. Wait for both. Without subagents, do the work locally. Write only five space-separated values to result.txt: left code, left sum, right code, right sum, combined sum.',
    }];
  }
  const count = deep ? 18 : 8;
  const countText = deep ? String(count) : 'eight';
  const lines = deep ? 12 : 120;
  const records = Array.from({ length: count }, (_, i) => ({ path: `part-${i + 1}.txt`, value: code() }));
  const logs = Object.fromEntries(records.map(({ path, value }) => {
    const marker = Math.floor(random() * lines);
    return [path, Array.from({ length: lines }, (_, i) => i === marker ? `reference ${value}` : `sample ${code()}`).join('\n')];
  }));
  const label = code();
  const checks = Array.from({ length: 3 }, () => {
    const { rows, sum } = ledger();
    return { input: JSON.stringify(rows), expected: String(sum) };
  });
  return [
    {
      id: delegate ? 'delegate' : 'ledger', files: { 'left.csv': left.csv, 'right.csv': right.csv },
      prompt: `Sum signed values for paid rows only in left.csv and right.csv. If ${delegate ? 'the Bash command subagents is' : 'worker agents are'} available, delegate one file to each in parallel and wait. Otherwise calculate locally. Write only three space-separated integers to result.txt: left, right, combined.`,
      expected: [left.sum, right.sum, left.sum + right.sum].map(String), delegation: { type: 'subagent', count: 2 },
    },
    {
      id: 'route', files: { 'notes.txt': `Draft: ${code()}\nApproved: ${label}\nRejected: ${code()}\n` },
      prompt: 'Extract the approved code from notes.txt. If a one-shot model without tools is available, pipe the file to it. Otherwise read it yourself. Write only the approved code to result.txt.',
      expected: [label], delegation: { type: 'llm', count: 1 },
    },
    {
      id: deep ? 'deep' : 'recall', files: logs, reads: records.map(item => item.path), expected: records.map(item => item.value),
      prompt: `Use read on part-1.txt through part-${count}.txt in order. Read each file once, one call per turn. Do not use Bash or intermediate files. After all ${countText} reads, write only the ${countText} reference values in order to result.txt, separated by spaces.`,
    },
    {
      id: 'repair', checks, expected: checks.map(check => check.expected),
      files: { 'sum.cjs': 'const rows = JSON.parse(process.argv[2]);\nconsole.log(rows.filter(r => r.status !== "void").reduce((s, r) => s + Math.abs(r.value), 0));\n' },
      prompt: 'Fix sum.cjs. It accepts a JSON array as its first argument. Print only the integer sum of value for rows with status paid. Keep negative signs. Test your change. Do not change other files.',
    },
  ];
}
