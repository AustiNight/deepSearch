// Red-team (critique) output parsing, shared by both providers.

/** Red-team output -> gap searches. Accepts the current `gaps` array and the older single `newMethod`. */
export const normalizeCritiqueGaps = (critique: any): Array<{ name: string; task: string; query: string }> => {
  const raw: any[] = [];
  if (Array.isArray(critique?.gaps)) raw.push(...critique.gaps);
  if (critique?.newMethod && typeof critique.newMethod === 'object') raw.push(critique.newMethod);
  const seen = new Set<string>();
  const out: Array<{ name: string; task: string; query: string }> = [];
  for (const gap of raw) {
    const query = String(gap?.query || gap?.search || '').trim();
    if (!query) continue;
    const key = query.toLowerCase().replace(/\s+/g, ' ');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name: String(gap?.name || gap?.gap || 'Gap').trim(),
      task: String(gap?.task || gap?.why || gap?.gap || 'Fill research gap').trim(),
      query
    });
  }
  return out;
};

