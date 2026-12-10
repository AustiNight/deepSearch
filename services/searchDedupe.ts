// Run-scoped de-duplication of web searches.
// When two agents in the same run ask for the same search (exactly, or with the same words in a
// different order / casing / quoting, or a near-identical rewording), the second one reuses the
// first one's results instead of paying for the same search again. This removes repeats only; it
// never limits how many distinct searches a run makes.

const STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'and', 'or', 'in', 'on', 'for', 'to', 'by', 'with', 'at', 'from', 'is', 'are',
  'was', 'were', 'what', 'when', 'where', 'who', 'how', 'which', 'its', 'it', 'vs', 'about'
]);

export const normalizeSearchQuery = (query: string) =>
  (query || '')
    .toLowerCase()
    .replace(/["'“”‘’()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const siteOperators = (normalized: string) =>
  (normalized.match(/\bsite:[^\s]+/g) || []).sort().join(' ');

const tokenSet = (normalized: string) =>
  new Set(
    normalized
      .replace(/\bsite:[^\s]+/g, ' ')
      .split(/[^a-z0-9$.%-]+/)
      .map((t) => t.replace(/^[.-]+|[.-]+$/g, ''))
      .filter((t) => t && !STOPWORDS.has(t))
  );

const jaccard = (a: Set<string>, b: Set<string>) => {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  a.forEach((t) => { if (b.has(t)) inter += 1; });
  return inter / (a.size + b.size - inter);
};

/** Token-set similarity at or above this counts as "the same search". */
export const NEAR_DUPLICATE_SIMILARITY = 0.85;
/** For long queries (8+ content words each) a slightly lower overlap still means the same search. */
export const LONG_QUERY_SIMILARITY = 0.7;

type Entry<T> = { normalized: string; site: string; tokens: Set<string>; value: Promise<T>; query: string };

export class SearchDedupe<T> {
  private entries: Entry<T>[] = [];

  reset() {
    this.entries = [];
  }

  /** Returns an earlier identical/near-identical search, if any. */
  find(query: string): { query: string; value: Promise<T>; exact: boolean } | null {
    const normalized = normalizeSearchQuery(query);
    if (!normalized) return null;
    const site = siteOperators(normalized);
    const tokens = tokenSet(normalized);
    for (const entry of this.entries) {
      if (entry.normalized === normalized) return { query: entry.query, value: entry.value, exact: true };
    }
    for (const entry of this.entries) {
      if (entry.site !== site) continue;
      if (tokens.size < 3 || entry.tokens.size < 3) continue;
      // Long, specific queries that share most of their words ask for the same facts
      // (e.g. "... launch December 25 2021 Ariane 5 exact launch time" vs "... official launch record").
      const threshold = tokens.size >= 8 && entry.tokens.size >= 8 ? LONG_QUERY_SIMILARITY : NEAR_DUPLICATE_SIMILARITY;
      if (jaccard(tokens, entry.tokens) >= threshold) {
        return { query: entry.query, value: entry.value, exact: false };
      }
    }
    return null;
  }

  remember(query: string, value: Promise<T>) {
    const normalized = normalizeSearchQuery(query);
    if (!normalized) return;
    this.entries.push({ normalized, site: siteOperators(normalized), tokens: tokenSet(normalized), value, query });
  }

  forget(value: Promise<T>) {
    this.entries = this.entries.filter((e) => e.value !== value);
  }
}
