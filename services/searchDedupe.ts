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

// Entity-level repeat detection. Local-business style runs re-check the same business many times with
// different wording ("Mustang Service Center Dallas phone" / "Mustang Service Center hours phone number").
// Two searches count as the same check when they name the same entity (same capitalised name words) and the
// earlier search already asked for every fact the later one asks for (phone, hours, address, reviews, ...).
const FACET_WORDS: Record<string, string> = {
  phone: 'phone', telephone: 'phone', number: 'phone', contact: 'phone', call: 'phone',
  hours: 'hours', opening: 'hours', open: 'hours', closing: 'hours', schedule: 'hours',
  address: 'address', location: 'address', directions: 'address',
  website: 'website', email: 'website',
  reviews: 'reviews', review: 'reviews', rating: 'reviews', ratings: 'reviews', reputation: 'reviews',
  price: 'price', prices: 'price', pricing: 'price', cost: 'price', rates: 'price',
};

const extractFacets = (normalized: string) => {
  const out = new Set<string>();
  for (const w of normalized.replace(/\bsite:[^\s]+/g, ' ').split(/[^a-z0-9]+/)) {
    if (FACET_WORDS[w]) out.add(FACET_WORDS[w]);
  }
  return out;
};

// Capitalised words in the original query (the entity name plus place names), minus facet words.
const extractEntity = (query: string) => {
  const out = new Set<string>();
  for (const w of (query || '').replace(/\bsite:[^\s]+/gi, ' ').split(/[^A-Za-z0-9&']+/)) {
    if (w.length < 2 || !/^[A-Z0-9]/.test(w)) continue;
    const lower = w.toLowerCase();
    if (STOPWORDS.has(lower) || FACET_WORDS[lower]) continue;
    out.add(lower);
  }
  return out;
};

export const ENTITY_SIMILARITY = 0.8;

type Entry<T> = {
  normalized: string; site: string; tokens: Set<string>; value: Promise<T>; query: string;
  entity: Set<string>; facets: Set<string>;
};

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
    // Same entity, same fact(s) already searched for.
    const entity = extractEntity(query);
    const facets = extractFacets(normalized);
    if (entity.size >= 2 && facets.size > 0) {
      for (const entry of this.entries) {
        if (entry.site !== site || entry.entity.size < 2) continue;
        if (jaccard(entity, entry.entity) < ENTITY_SIMILARITY) continue;
        let covered = true;
        facets.forEach((f) => { if (!entry.facets.has(f)) covered = false; });
        if (covered) return { query: entry.query, value: entry.value, exact: false };
      }
    }
    return null;
  }

  remember(query: string, value: Promise<T>) {
    const normalized = normalizeSearchQuery(query);
    if (!normalized) return;
    this.entries.push({ normalized, site: siteOperators(normalized), tokens: tokenSet(normalized), value, query, entity: extractEntity(query), facets: extractFacets(normalized) });
  }

  forget(value: Promise<T>) {
    this.entries = this.entries.filter((e) => e.value !== value);
  }
}
