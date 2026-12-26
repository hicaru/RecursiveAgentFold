import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from '../config.js';
import type { PiCase } from './tasks.js';

interface Manifest {
  readonly commit: string;
  readonly paths: readonly string[];
  readonly prompt: string;
  readonly workers: number;
  readonly edits: readonly (readonly [string, string, string])[];
  readonly checks: readonly string[];
  readonly editable: string;
}

/** Read pinned blobs only. Never include local changes, untracked files or Git metadata. */
function snapshot(cwd: string, manifest: Manifest): Record<string, string> {
  const { commit, paths } = manifest;
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Pin a full commit ID.');
  const list = execFileSync('git', ['ls-tree', '-rz', commit, '--', ...paths], { cwd, encoding: 'utf8' });
  const entries = list.split('\0').filter(Boolean).map(line => {
    const [meta, path] = line.split('\t');
    const [mode, type, hash] = meta?.split(' ') ?? [];
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755') || !path || path.startsWith('/') || path.split('/').includes('..') || !hash) {
      throw new Error('Expected regular project files.');
    }
    return { hash, path };
  });
  const input = entries.map(({ hash }) => `${hash}\n`).join('');
  const data = execFileSync('git', ['cat-file', '--batch'], { cwd, input, maxBuffer: 64 * 1024 * 1024 });
  let offset = 0;
  const files: Record<string, string> = {};
  for (const { hash, path } of entries) {
    const end = data.indexOf(10, offset);
    const [oid, type, length] = data.toString('ascii', offset, end).split(' ');
    const size = Number(length);
    if (end < 0 || oid !== hash || type !== 'blob' || !Number.isSafeInteger(size) || size < 0 || data[end + 1 + size] !== 10) {
      throw new Error(`Invalid Git blob: ${path}`);
    }
    const text = data.toString('utf8', end + 1, end + 1 + size);
    if (text.includes('\0') || text.includes('\uFFFD')) throw new Error(`Expected UTF-8 text: ${path}`);
    files[path] = text;
    offset = end + 2 + size;
  }
  return files;
}

export function applyEdits(files: Record<string, string>, edits: Manifest['edits']): void {
  for (const [path, before, after] of edits) {
    const source = files[path];
    if (!source || !before || before === after || !source.includes(before) || source.indexOf(before) !== source.lastIndexOf(before)) {
      throw new Error(`Expected one original span in ${path}`);
    }
    files[path] = source.replace(before, () => after);
  }
}

export function projectCase(name: string, original = false): PiCase {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error('Use a fixture name, not a path.');
  const root = repoRoot();
  const dir = join(root, 'packages/benchmarks/fixtures', name);
  const manifest = JSON.parse(readFileSync(join(dir, 'case.json'), 'utf8')) as Manifest;
  const files = snapshot(join(root, '.cache', name), manifest);
  if (!original) applyEdits(files, manifest.edits);
  return {
    id: name, files, prompt: manifest.prompt, expected: manifest.checks, unordered: true,
    delegation: { type: 'subagent', count: manifest.workers },
    project: { commit: manifest.commit, editable: manifest.editable, probe: readFileSync(join(dir, 'check.mjs'), 'utf8') },
  };
}
