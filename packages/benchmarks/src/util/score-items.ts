export function scoreItems(expected: readonly string[], actual: readonly string[]) {
  const gold = new Set(expected);
  const found = new Set(actual);
  let hits = 0;
  for (const item of found) if (gold.has(item)) hits++;
  const precision = found.size ? hits / found.size : 0;
  const recall = gold.size ? hits / gold.size : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return { hits, missed: gold.size - hits, extra: found.size - hits, precision, recall, f1 };
}
