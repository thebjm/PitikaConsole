/**
 * Small fuzzy matcher for the command palette: every query character must appear in order.
 * Consecutive runs, word starts and an exact prefix score higher. Null means no match.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.trim().toLowerCase();
  if (q === "") return 0;
  const t = text.toLowerCase();
  if (t.startsWith(q)) return 1000 - t.length;
  const index = t.indexOf(q);
  if (index >= 0) return 800 - index - t.length / 100;
  let score = 0;
  let ti = 0;
  let previous = -2;
  for (const ch of q) {
    if (ch === " ") continue;
    const found = t.indexOf(ch, ti);
    if (found < 0) return null;
    const wordStart = found === 0 || /[\s:/._\-·(]/.test(t[found - 1] ?? "");
    score += found === previous + 1 ? 8 : wordStart ? 6 : 1;
    previous = found;
    ti = found + 1;
  }
  return score - t.length / 100;
}

/** Best score of the query against any of the texts (label, hint, keywords). */
export function bestScore(query: string, texts: readonly string[]): number | null {
  let best: number | null = null;
  for (const text of texts) {
    const score = fuzzyScore(query, text);
    if (score !== null && (best === null || score > best)) best = score;
  }
  return best;
}
