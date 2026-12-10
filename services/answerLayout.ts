// Answer layout by question type. The planner's questionType decides the report's shape, so a
// fact question gets direct answers, a local-business question gets a business table, and only
// comparison and buying questions get a comparison table. Shared by the OpenAI and Gemini paths.

export type AnswerContext = {
  questionType?: string;
  subject?: string;
  alternatives?: string[];
  timeSensitive?: boolean;
  ambiguityNote?: string;
  addressLike?: boolean;
};

const LAYOUTS: Record<string, string> = {
  fact: [
    '- **Direct Answer**: one sub-heading (### ) for EACH part of the question. Under each: the answer in the first sentence, its inline citation, and the source date ("as of <date>" or "undated").',
    '- **How Sure Is This**: where sources agree, where they differ (name both sources), and what is an estimate rather than a final figure.',
    '- **Background**: only context that helps read the answers. No comparison table unless the question compares numbers.'
  ].join('\n'),
  how_to: [
    '- **Answer**: the short version (what to do).',
    '- **Steps**: a numbered list; each step cites the official documentation or a primary source.',
    '- **Requirements and Versions**: prerequisites, versions and platforms the steps apply to.',
    '- **Pitfalls**: known problems and how to avoid them.'
  ].join('\n'),
  comparison: [
    '- **Bottom Line**: which option fits which need.',
    '- **Comparison Table**: a Markdown table with one column per option ({alternatives}) and one row per criterion that matters for the question, every cell cited.',
    '- **Differences That Matter**: a short section per key criterion.',
    '- **Where Sources Disagree**.'
  ].join('\n'),
  buying: [
    '- **Bottom Line**: recommendation by need and budget.',
    '- **Options Table**: a Markdown table (option, price with date checked, key specs, strengths, weaknesses, safety/recall notes), every cell cited.',
    '- **Recalls, Safety and Reliability**: official recall/complaint records first.',
    '- **What Was Not Verified**.'
  ].join('\n'),
  local_business: [
    '- **Answer**: the businesses that fit the request, in one sentence.',
    '- **Business Table**: a Markdown table with columns Name | Address | Phone | Hours | Rating (review count) | Source | Date checked. One row per business. Write "not found" in a cell rather than guessing.',
    '- **Notes per Business**: anything that changes the choice (specialties, registrations, complaints), cited.',
    '- **Could Not Verify**: details that no source confirmed.'
  ].join('\n'),
  current_events: [
    '- **What Happened / What Was Decided** (as of the newest source date): the outcomes, each cited with its date.',
    '- **What Is Disputed**: claims sources disagree on, with both sources named.',
    '- **Timeline**: dated events in order.',
    '- **Reactions and Criticism**: who said what, cited.'
  ].join('\n'),
  person: [
    '- **Profile**: who the person is, in two sentences.',
    '- **Key Facts Table**: role, organization, location, dates, each cited.',
    '- **Record**: sections for career, public records and coverage, cited.',
    '- **Identity Caveats**: possible same-name confusion.'
  ].join('\n'),
  company: [
    '- **Profile**: what the company is and does.',
    '- **Key Facts Table**: legal name, registration, headquarters, leadership, size, financials with dates, each cited.',
    '- **Sections**: operations, filings, legal/regulatory record, news.'
  ].join('\n'),
  place: [
    '- **Overview**: what and where the place is.',
    '- **Key Facts Table**: location, population/size, governance, key dates, each cited.',
    '- **Sections** for the aspects the question asks about.'
  ].join('\n'),
  topic_overview: [
    '- **Executive Brief**: the bottom line.',
    '- **Sections** for each dimension of the topic.',
    '- **Consensus & Conflicts**: where sources agree and disagree.'
  ].join('\n'),
  ambiguous: [
    '- **Which Meaning**: state the readings of the request ({ambiguity}).',
    '- One top-level section per reading, each answered on its own sources.'
  ].join('\n')
};

export const resolveQuestionType = (ctx: AnswerContext) => {
  const type = String(ctx.questionType || '').trim();
  return LAYOUTS[type] ? type : 'topic_overview';
};

export const buildAnswerLayout = (ctx: AnswerContext) => {
  const type = resolveQuestionType(ctx);
  const layout = LAYOUTS[type]
    .replace('{alternatives}', (ctx.alternatives || []).join(', ') || 'each option')
    .replace('{ambiguity}', ctx.ambiguityNote || 'the possible meanings');
  const lines = [
    `QUESTION TYPE: ${type}${ctx.questionType && ctx.questionType !== type ? ` (planner said "${ctx.questionType}")` : ''}${ctx.subject ? ` · subject "${ctx.subject}"` : ''}`,
    'STRUCTURE (use these section titles, in this order):',
    layout,
    '- **Disputed or Not Confirmed**: include this section whenever any claim was disputed between sources or could not be confirmed; name both sources for each.',
    '- **Master Bibliography**: the distinct URLs referenced.'
  ];
  if (ctx.timeSensitive) {
    lines.push('TIME-SENSITIVE: prefer the newest dated sources; when sources conflict, the newer one wins unless it is less authoritative; say "as of <date>".');
  }
  return lines.join('\n');
};
