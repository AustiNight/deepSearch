// Query understanding: one planning call that classifies the question into taxonomy verticals AND
// extracts the subject/entities, the relevant subtopics and a few precise web searches.
// Shared by the OpenAI and Gemini services so both providers build searches the same way.

export type ClassifierTaxonomyEntry = {
  id: string;
  label: string;
  description?: string;
  blueprintFields?: string[];
  subtopics?: Array<{ id: string; label: string; description?: string }>;
};

export type QueryEntities = Partial<Record<
  'person' | 'company' | 'product' | 'event' | 'concept' | 'title' | 'place' | 'city' | 'state' |
  'county' | 'condition' | 'drug' | 'law' | 'caseName',
  string
>>;

export type QueryUnderstanding = {
  subject: string;
  questionType: string;
  entities: QueryEntities;
  alternatives: string[];
  searchQueries: string[];
  relevantSubtopics: string[];
  ambiguityNote: string;
  timeSensitive: boolean;
};

export const buildClassifierPrompt = (input: {
  topic: string;
  taxonomySummary: ClassifierTaxonomyEntry[];
  hintVerticalIds?: string[];
  contextText?: string;
  currentDate: string;
}) => {
  const summaryLines = input.taxonomySummary.map((v) => {
    const desc = v.description ? ` - ${v.description}` : '';
    const fields = Array.isArray(v.blueprintFields) && v.blueprintFields.length > 0
      ? `\n      fields: ${v.blueprintFields.join(', ')}`
      : '';
    const subs = Array.isArray(v.subtopics) && v.subtopics.length > 0
      ? `\n      subtopics: ${v.subtopics.map((s) => `${v.id}:${s.id} (${s.label}${s.description ? `: ${s.description}` : ''})`).join('; ')}`
      : '';
    return `    ${v.id} (${v.label})${desc}${fields}${subs}`;
  }).join('\n');
  const hints = Array.isArray(input.hintVerticalIds) && input.hintVerticalIds.length > 0
    ? input.hintVerticalIds.join(', ')
    : 'none';

  return `
    User request: "${input.topic}"
    Current date: ${input.currentDate}
    Keyword hints (weak, often wrong): ${hints}

    Available verticals (kinds of research subject) and their subtopics:
${summaryLines}

    Optional context from a preliminary search:
    ${input.contextText || 'none'}

    You plan web research for the request above. Do four things.

    1. Understand the request.
       - subject: the main thing being researched, as a short search phrase (a name or noun phrase,
         never the whole question). Example: "When did the James Webb Space Telescope launch?" ->
         "James Webb Space Telescope".
       - entities: the named things in the request, by kind. Use only keys that apply:
         person, company, product, event, concept, title (book/film/etc.), place, city, state
         (2-letter code for US states), county, condition, drug, law, caseName.
       - alternatives: for comparisons, every item being compared (including the subject).
       - questionType: one of fact, how_to, comparison, buying, local_business, current_events,
         person, company, place, topic_overview, ambiguous.
       - timeSensitive: true if the answer depends on recent events or current prices/availability.
       - ambiguityNote: if the request could mean clearly different things, name the readings;
         otherwise "".

    2. Classify into verticals by what the subject IS and what the user wants to know.
       - "product" means something a person or business can buy (device, software, app, service).
         Government programs, spacecraft, scientific instruments, missions, landmarks and
         historical objects are NOT products.
       - "event" is for things that happened (launches, disasters, elections, incidents).
       - "general_discovery" fits plain factual questions that no other vertical's fields describe.
       - Weights sum to 1. Use several verticals only when the request truly spans them.

    3. relevantSubtopics: list the "verticalId:subtopicId" entries whose searches would plausibly
       find information that answers THIS request. Leave out subtopics that cannot help (for a
       question about a space telescope's launch date, marketplace listings, MSRP, CVEs, 911 calls
       and dispatch logs cannot help). You may list subtopics from any vertical.

    4. searchQueries: 4-8 precise web search queries that would directly answer the request.
       Use the subject and specific terms, not the full question text. Cover each part of a
       multi-part question. For time-sensitive requests include the current year or month.
       For local requests include the city and state.

    Return JSON only, with this shape:
    {
      "subject": string,
      "questionType": string,
      "entities": { "<kind>": string },
      "alternatives": string[],
      "timeSensitive": boolean,
      "ambiguityNote": string,
      "verticals": [{ "id": string, "weight": number, "reason": string }],
      "relevantSubtopics": string[],
      "searchQueries": string[],
      "isUncertain": boolean,
      "confidence": number
    }
  `;
};

const str = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

const ENTITY_KEYS: Array<keyof QueryEntities> = [
  'person', 'company', 'product', 'event', 'concept', 'title', 'place', 'city', 'state', 'county',
  'condition', 'drug', 'law', 'caseName'
];

/** Normalize the classifier's raw JSON. Missing fields stay empty (callers log that loudly). */
export const parseQueryUnderstanding = (raw: any, topic: string): QueryUnderstanding => {
  const entitiesRaw = raw && typeof raw.entities === 'object' && raw.entities ? raw.entities : {};
  const entities: QueryEntities = {};
  for (const key of ENTITY_KEYS) {
    const value = Array.isArray(entitiesRaw[key]) ? str(entitiesRaw[key][0]) : str(entitiesRaw[key]);
    if (value) entities[key] = value;
  }
  const list = (value: unknown) =>
    Array.from(new Set((Array.isArray(value) ? value : []).map((v) => str(typeof v === 'object' && v ? (v as any).query : v)).filter(Boolean)));
  let subject = str(raw?.subject);
  // Guard: a "subject" that is the whole question is not a subject.
  if (subject && subject.length > 0 && subject.toLowerCase() === topic.trim().toLowerCase() && /\?\s*$/.test(topic.trim())) {
    subject = '';
  }
  return {
    subject,
    questionType: str(raw?.questionType) || 'unknown',
    entities,
    alternatives: list(raw?.alternatives),
    searchQueries: list(raw?.searchQueries),
    relevantSubtopics: list(raw?.relevantSubtopics).map((s) => s.replace(/\s+/g, '')),
    ambiguityNote: str(raw?.ambiguityNote),
    timeSensitive: raw?.timeSensitive === true
  };
};

/**
 * Best-effort subject when the classifier gave none: strip question words and trailing
 * punctuation. Used only with a visible warning in the run log.
 */
export const heuristicSubject = (topic: string) => {
  const cleaned = topic
    .trim()
    .replace(/[?!.]+$/g, '')
    .replace(/^(please\s+)?(tell me|find|research|look up|explain|what|when|where|who|which|why|how|is|are|was|were|does|do|did|can|could|should|would)\b\s*/i, '')
    .replace(/^(is|are|was|were|does|do|did|the|a|an)\b\s*/i, '')
    .trim();
  return cleaned || topic.trim();
};

/** Extract follow-up queries from whatever JSON shape the model returned. */
export const extractQueryList = (plan: any): string[] => {
  const out: string[] = [];
  const pick = (entry: any) => {
    if (typeof entry === 'string') return entry.trim();
    if (entry && typeof entry === 'object') {
      for (const key of ['query', 'google_query', 'search_query', 'searchQuery', 'q', 'text', 'value']) {
        if (typeof entry[key] === 'string' && entry[key].trim()) return entry[key].trim();
      }
    }
    return '';
  };
  const visit = (value: any, depth: number) => {
    if (depth > 3 || value === null || value === undefined) return;
    if (Array.isArray(value)) {
      value.forEach((entry) => {
        const q = pick(entry);
        if (q) out.push(q);
        else if (entry && typeof entry === 'object') visit(entry, depth + 1);
      });
      return;
    }
    if (typeof value === 'object') {
      Object.values(value).forEach((v) => {
        if (Array.isArray(v) || (v && typeof v === 'object')) visit(v, depth + 1);
      });
    }
  };
  if (plan && Array.isArray(plan.queries)) visit(plan.queries, 0);
  if (out.length === 0) visit(plan, 0);
  return Array.from(new Set(out));
};
