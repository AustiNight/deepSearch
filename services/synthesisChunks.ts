// Fitting the evidence into the report writer's input limit WITHOUT cutting any of it.
//
// When everything gathered in a run is longer than the model accepts in one request, the evidence
// is split into parts (whole findings where possible, never dropping text), each part is condensed
// into evidence notes by the same model, and the report is written from all the notes. If the
// provider still refuses a request as too long, the part is split again. Nothing is truncated; a
// part that cannot be read at all is reported loudly (log + report), never skipped in silence.

import { plural } from "./plural";

// Maximum INPUT tokens per request, from the model pages (checked 2026-12-11):
//   https://developers.openai.com/api/docs/models/gpt-6.2-sol  "1,050,000 context window", "Maximum input tokens: 922,000"
//   https://developers.openai.com/api/docs/models/gpt-6-luna   same figures
// A model that is not listed is sent the whole input first; if the provider refuses it as too
// long, the input is split then.
export const OPENAI_MAX_INPUT_TOKENS: Record<string, number> = {
  "gpt-6.2-sol": 922_000,
  "gpt-6-luna": 922_000
};

/** Rough characters per token for English text with many URLs (no tokenizer in the browser). */
export const CHARS_PER_TOKEN_ESTIMATE = 3.5;
/** Share of the input limit a single request is planned to use (the rest covers the estimate's error). */
export const INPUT_LIMIT_PLANNED_SHARE = 0.9;
/** Below this a part is not split further; a refusal at this size is reported as unreadable. */
export const MIN_PART_CHARS = 2_000;

export const estimateTokens = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN_ESTIMATE);

export const maxInputTokensFor = (model: string): number | null => {
  const m = (model || "").trim().toLowerCase();
  if (OPENAI_MAX_INPUT_TOKENS[m]) return OPENAI_MAX_INPUT_TOKENS[m];
  const key = Object.keys(OPENAI_MAX_INPUT_TOKENS).sort((a, b) => b.length - a.length).find((k) => m.startsWith(`${k}-`));
  return key ? OPENAI_MAX_INPUT_TOKENS[key] : null;
};

/** Characters one request may carry for this model, or null when its limit is not known. */
export const plannedInputChars = (model: string, maxInputTokensOverride?: number): number | null => {
  const limit = maxInputTokensOverride ?? maxInputTokensFor(model);
  return limit ? Math.floor(limit * INPUT_LIMIT_PLANNED_SHARE * CHARS_PER_TOKEN_ESTIMATE) : null;
};

export const isContextLengthError = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /context_length_exceeded|exceeds the context window|maximum context length|input (is )?too long|too many (input )?tokens/i.test(message);
};

export type EvidenceBlock = { label: string; text: string };
export type EvidencePart = { labels: string[]; text: string };

/** Split one over-long text into pieces of at most `budget` characters, at line ends where it can, else at spaces. Every character is kept. */
export const splitText = (text: string, budget: number): string[] => {
  if (text.length <= budget) return [text];
  const pieces: string[] = [];
  let current = "";
  const push = (segment: string) => {
    if (current.length + segment.length > budget && current) {
      pieces.push(current);
      current = "";
    }
    if (segment.length <= budget) {
      current += segment;
      return;
    }
    // one line longer than a whole part: cut at the last space before the budget
    let rest = segment;
    while (rest.length > budget) {
      let cut = rest.lastIndexOf(" ", budget);
      if (cut < budget * 0.5) cut = budget;
      pieces.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    current = rest;
  };
  for (const line of text.split(/(?<=\n)/)) push(line);
  if (current) pieces.push(current);
  return pieces;
};

const SEPARATOR = "\n====================\n";

/** Pack blocks into parts of at most `budget` characters, in order. Whole blocks where they fit; a block longer than a part is split. */
export const packBlocks = (blocks: EvidenceBlock[], budget: number): EvidencePart[] => {
  const parts: EvidencePart[] = [];
  let current: EvidencePart | null = null;
  const add = (label: string, text: string) => {
    if (current && current.text.length + SEPARATOR.length + text.length <= budget) {
      current.text += SEPARATOR + text;
      if (!current.labels.includes(label)) current.labels.push(label);
      return;
    }
    current = { labels: [label], text };
    parts.push(current);
  };
  for (const block of blocks) {
    if (block.text.length <= budget) {
      add(block.label, block.text);
      continue;
    }
    const pieces = splitText(block.text, Math.max(1, budget - 200));
    pieces.forEach((piece, i) => add(block.label, `(${block.label}, piece ${i + 1} of ${pieces.length})\n${piece}`));
  }
  return parts;
};

export type SynthesisInfo = {
  model: string;
  /** characters of evidence gathered (the writer's whole input) and the estimated tokens */
  inputChars: number;
  estimatedInputTokens: number;
  /** the model's maximum input tokens, when known */
  maxInputTokens: number | null;
  /** false: everything went to the writer in one request */
  chunked: boolean;
  /** how many condensing passes ran, and how many parts in all */
  passes: number;
  parts: number;
  /** requests the provider refused as too long (each was split and sent again) */
  contextRefusals: number;
  /** parts whose evidence did NOT reach the report (shown in the report) */
  lostParts: Array<{ labels: string[]; chars: number; reason: string }>;
};

type Log = (message: string, level?: "info" | "warning" | "error") => void;

const isAbort = (error: unknown) => (error as any)?.name === "AbortError";

/**
 * Write from all the evidence. `writeFinal` gets the whole input when it fits; otherwise the
 * evidence is condensed part by part (`digest`) until it does. Requests the provider refuses as
 * too long are split and sent again.
 */
export const writeFromAllEvidence = async <T>(opts: {
  model: string;
  blocks: EvidenceBlock[];
  /** characters one request may carry (null: unknown; send everything first) */
  budgetChars: number | null;
  /** characters of instructions that go with the evidence in the final request */
  finalOverheadChars: number;
  maxInputTokens: number | null;
  writeFinal: (input: string, condensed: { parts: number; passes: number } | null) => Promise<T>;
  digest: (part: EvidencePart, index: number, total: number, pass: number) => Promise<string>;
  log?: Log;
}): Promise<{ result: T; info: SynthesisInfo }> => {
  const log: Log = opts.log || (() => {});
  const totalOf = (blocks: EvidenceBlock[]) => blocks.reduce((sum, b) => sum + b.text.length, 0) + Math.max(0, blocks.length - 1) * SEPARATOR.length;
  const DIGEST_OVERHEAD = 2_500;
  let blocks = opts.blocks;
  let budget = opts.budgetChars === null ? Number.POSITIVE_INFINITY : Math.max(MIN_PART_CHARS, opts.budgetChars - opts.finalOverheadChars);
  const inputChars = totalOf(blocks);
  const info: SynthesisInfo = {
    model: opts.model,
    inputChars,
    estimatedInputTokens: Math.ceil((inputChars + opts.finalOverheadChars) / CHARS_PER_TOKEN_ESTIMATE),
    maxInputTokens: opts.maxInputTokens,
    chunked: false,
    passes: 0,
    parts: 0,
    contextRefusals: 0,
    lostParts: []
  };

  const digestPart = async (part: EvidencePart, index: number, total: number, pass: number): Promise<string> => {
    try {
      const notes = await opts.digest(part, index, total, pass);
      if (!notes.trim()) throw new Error("the model returned no notes for this part");
      return notes;
    } catch (error) {
      if (isAbort(error)) throw error;
      if (isContextLengthError(error) && part.text.length > MIN_PART_CHARS) {
        info.contextRefusals += 1;
        const halves = packBlocks([{ label: part.labels.join(", "), text: part.text }], Math.ceil(part.text.length / 2) + 300);
        log(`SYNTHESIS: the provider refused part ${index + 1} of ${total} (${part.text.length.toLocaleString()} characters) as too long for ${opts.model}; splitting it into ${halves.length} and sending each again. No evidence is dropped.`, "warning");
        const notes: string[] = [];
        for (const half of halves) notes.push(await digestPart({ labels: part.labels, text: half.text }, index, total, pass));
        return notes.join("\n");
      }
      const reason = error instanceof Error ? error.message : String(error);
      info.lostParts.push({ labels: part.labels, chars: part.text.length, reason });
      log(`SYNTHESIS EVIDENCE NOT READ: part ${index + 1} of ${total} (${part.text.length.toLocaleString()} characters; from ${part.labels.join(", ")}) could not be condensed: ${reason}. Its evidence is NOT in the report; the report says so.`, "error");
      return `[EVIDENCE NOT READ: ${part.text.length.toLocaleString()} characters from ${part.labels.join(", ")} could not be processed (${reason}). Say in the report that this evidence is missing.]`;
    }
  };

  for (;;) {
    const total = totalOf(blocks);
    if (total <= budget) {
      log(`SYNTHESIS: writer input is ${total.toLocaleString()} characters of evidence (about ${Math.ceil(total / CHARS_PER_TOKEN_ESTIMATE).toLocaleString()} tokens by estimate), sent to ${opts.model} in one request${info.chunked ? ` after condensing in ${info.parts} ${plural(info.parts, 'part')}` : ""}.`, "info");
      try {
        const result = await opts.writeFinal(blocks.map((b) => b.text).join(SEPARATOR), info.chunked ? { parts: info.parts, passes: info.passes } : null);
        return { result, info };
      } catch (error) {
        if (isAbort(error) || !isContextLengthError(error)) throw error;
        info.contextRefusals += 1;
        if (total <= MIN_PART_CHARS) throw error;
        budget = Math.max(MIN_PART_CHARS, Math.floor(total / 2));
        log(`SYNTHESIS: the provider refused the writer's input (${total.toLocaleString()} characters, about ${Math.ceil(total / CHARS_PER_TOKEN_ESTIMATE).toLocaleString()} tokens by estimate) as too long for ${opts.model}. Nothing is cut: the evidence is split into parts of at most ${budget.toLocaleString()} characters, each part is condensed into notes, and the report is written from all the notes.`, "warning");
      }
    }
    info.chunked = true;
    info.passes += 1;
    const parts = packBlocks(blocks, Math.max(MIN_PART_CHARS, budget - DIGEST_OVERHEAD));
    info.parts += parts.length;
    log(`SYNTHESIS IN PARTS (pass ${info.passes}): ${total.toLocaleString()} characters of evidence (about ${Math.ceil(total / CHARS_PER_TOKEN_ESTIMATE).toLocaleString()} tokens) is more than one request to ${opts.model} can carry${opts.maxInputTokens ? ` (maximum input ${opts.maxInputTokens.toLocaleString()} tokens)` : ""}. Split into ${parts.length} ${plural(parts.length, 'part')}; every part is read in full and condensed into evidence notes, then the report is written from all the notes. Nothing is truncated.`, "warning");
    const lostBefore = info.lostParts.length;
    const notes = await Promise.all(parts.map((part, i) => digestPart(part, i, parts.length, info.passes)));
    if (info.lostParts.length - lostBefore >= parts.length) {
      throw new Error(`Synthesis failed: none of the ${parts.length} evidence parts could be read (${info.lostParts[info.lostParts.length - 1]?.reason || "unknown error"}).`);
    }
    const next: EvidenceBlock[] = notes.map((text, i) => ({
      label: `evidence notes ${i + 1}/${parts.length}`,
      text: `EVIDENCE NOTES, PART ${i + 1} OF ${parts.length} (condensed from: ${parts[i].labels.join("; ")})\n${text}`
    }));
    const nextTotal = totalOf(next);
    log(`SYNTHESIS IN PARTS (pass ${info.passes}): ${parts.length} ${plural(parts.length, 'part')} condensed from ${total.toLocaleString()} to ${nextTotal.toLocaleString()} characters.`, "info");
    if (nextTotal >= total) {
      throw new Error(`Synthesis failed: condensing the evidence did not make it shorter (${total.toLocaleString()} -> ${nextTotal.toLocaleString()} characters), so it cannot be fitted into ${opts.model}'s input limit. Nothing was truncated; no report was written from partial evidence.`);
    }
    blocks = next;
  }
};

/** The report section that says how the evidence reached the writer when it did not fit in one request. */
export const synthesisReportSection = (info: SynthesisInfo) => {
  const lines = [
    `The evidence gathered in this run (${info.inputChars.toLocaleString()} characters, about ${info.estimatedInputTokens.toLocaleString()} tokens) was more than the writing model (${info.model}${info.maxInputTokens ? `, maximum input ${info.maxInputTokens.toLocaleString()} tokens` : ""}) accepts in one request. Nothing was truncated: the evidence was split into ${info.parts} ${plural(info.parts, 'part')} over ${info.passes} pass${info.passes === 1 ? "" : "es"}, each part was read in full and condensed into evidence notes, and this report was written from all the notes.`
  ];
  if (info.contextRefusals > 0) lines.push(`The provider refused ${info.contextRefusals} request${info.contextRefusals === 1 ? "" : "s"} as too long; each was split and sent again.`);
  if (info.lostParts.length > 0) {
    lines.push(`EVIDENCE MISSING FROM THIS REPORT: ${info.lostParts.length} part${info.lostParts.length === 1 ? "" : "s"} could not be read, so what ${info.lostParts.length === 1 ? "it holds" : "they hold"} is not reflected above:`);
    info.lostParts.forEach((p) => lines.push(`- ${p.chars.toLocaleString()} characters from ${p.labels.join(", ")}: ${p.reason}`));
  }
  return { title: info.lostParts.length > 0 ? "How This Report Was Written (evidence missing)" : "How This Report Was Written", content: lines.map((line) => (line.startsWith("- ") ? line : `\n${line}\n`)).join("\n").trim(), sources: [] as string[] };
};

// ---------- Reading all the evidence for a judgement that is made per part (red-team critique) ----------

export type PartsReadInfo = {
  /** what read the evidence, for the log and the report (e.g. "red-team critique after round 2") */
  what: string;
  model: string;
  inputChars: number;
  estimatedInputTokens: number;
  maxInputTokens: number | null;
  /** false: everything went in one request */
  chunked: boolean;
  /** requests that read a part (a part the provider refused and that was split counts once per piece) */
  parts: number;
  /** requests the provider refused as too long (each was split and sent again) */
  contextRefusals: number;
  /** parts that could NOT be read (shown in the log and the report) */
  lostParts: Array<{ labels: string[]; chars: number; reason: string }>;
};

/**
 * Give ALL the evidence to a step that judges it: one request when it fits (`whole`); otherwise the
 * evidence is split into parts at finding and paragraph boundaries and every part is judged on its
 * own (`part`). A request the provider refuses as too long is halved and sent again. Nothing is
 * truncated; a part that cannot be read at all is reported loudly and returned in `info.lostParts`.
 * The caller combines the per-part results.
 */
export const readAllEvidenceInParts = async <R>(opts: {
  /** log prefix in capitals, e.g. "RED TEAM" */
  tag: string;
  what: string;
  model: string;
  blocks: EvidenceBlock[];
  /** characters one request may carry (null: unknown; send everything first) */
  budgetChars: number | null;
  /** characters of instructions that go with the evidence in each request */
  overheadChars: number;
  maxInputTokens: number | null;
  whole: (input: string) => Promise<R>;
  part: (part: EvidencePart, index: number, total: number) => Promise<R>;
  log?: Log;
}): Promise<{ whole: R | null; parts: Array<{ labels: string[]; chars: number; result: R }>; info: PartsReadInfo }> => {
  const log: Log = opts.log || (() => {});
  const { tag, model } = opts;
  const total = opts.blocks.reduce((sum, b) => sum + b.text.length, 0) + Math.max(0, opts.blocks.length - 1) * SEPARATOR.length;
  const tokens = (chars: number) => Math.ceil(chars / CHARS_PER_TOKEN_ESTIMATE).toLocaleString();
  let budget = opts.budgetChars === null ? Number.POSITIVE_INFINITY : Math.max(MIN_PART_CHARS, opts.budgetChars - opts.overheadChars);
  const info: PartsReadInfo = {
    what: opts.what,
    model,
    inputChars: total,
    estimatedInputTokens: Math.ceil((total + opts.overheadChars) / CHARS_PER_TOKEN_ESTIMATE),
    maxInputTokens: opts.maxInputTokens,
    chunked: false,
    parts: 0,
    contextRefusals: 0,
    lostParts: []
  };

  if (total <= budget) {
    log(`${tag}: input is ${total.toLocaleString()} characters of findings (about ${tokens(total)} tokens by estimate), sent to ${model} in one request.`, "info");
    try {
      return { whole: await opts.whole(opts.blocks.map((b) => b.text).join(SEPARATOR)), parts: [], info };
    } catch (error) {
      if (isAbort(error) || !isContextLengthError(error) || total <= MIN_PART_CHARS) throw error;
      info.contextRefusals += 1;
      budget = Math.max(MIN_PART_CHARS, Math.floor(total / 2));
      log(`${tag}: the provider refused the input (${total.toLocaleString()} characters, about ${tokens(total)} tokens by estimate) as too long for ${model}. Nothing is cut: the findings are split into parts of at most ${budget.toLocaleString()} characters and every part is read in full.`, "warning");
    }
  }

  info.chunked = true;
  const parts = packBlocks(opts.blocks, budget);
  log(`${tag} IN PARTS: ${total.toLocaleString()} characters of findings (about ${tokens(total)} tokens) is more than one request to ${model} can carry${opts.maxInputTokens ? ` (maximum input ${opts.maxInputTokens.toLocaleString()} tokens)` : ""}. Split into ${parts.length} part${parts.length === 1 ? "" : "s"} at finding and paragraph boundaries; every part is read in full and the results are combined. Nothing is truncated.`, "warning");

  const read: Array<{ labels: string[]; chars: number; result: R }> = [];
  const readPart = async (part: EvidencePart, index: number): Promise<void> => {
    try {
      const result = await opts.part(part, index, parts.length);
      info.parts += 1;
      read.push({ labels: part.labels, chars: part.text.length, result });
    } catch (error) {
      if (isAbort(error)) throw error;
      if (isContextLengthError(error) && part.text.length > MIN_PART_CHARS) {
        info.contextRefusals += 1;
        const halves = packBlocks([{ label: part.labels.join(", "), text: part.text }], Math.ceil(part.text.length / 2) + 300);
        log(`${tag}: the provider refused part ${index + 1} of ${parts.length} (${part.text.length.toLocaleString()} characters) as too long for ${model}; splitting it into ${halves.length} and sending each again. No evidence is dropped.`, "warning");
        for (const half of halves) await readPart({ labels: part.labels, text: half.text }, index);
        return;
      }
      const reason = error instanceof Error ? error.message : String(error);
      info.lostParts.push({ labels: part.labels, chars: part.text.length, reason });
      log(`${tag} EVIDENCE NOT READ: part ${index + 1} of ${parts.length} (${part.text.length.toLocaleString()} characters; from ${part.labels.join(", ")}) could not be read: ${reason}. It is NOT covered by this step; the report says so.`, "error");
    }
  };
  await Promise.all(parts.map((part, i) => readPart(part, i)));
  if (read.length === 0) {
    throw new Error(`none of the ${parts.length} ${plural(parts.length, 'part')} of the findings could be read (${info.lostParts[info.lostParts.length - 1]?.reason || "unknown error"})`);
  }
  return { whole: null, parts: read, info };
};

/** The report section that says how the red team read the findings when they did not fit in one request. */
export const partsReadReportSection = (infos: PartsReadInfo[]) => {
  const lost = infos.reduce((sum, info) => sum + info.lostParts.length, 0);
  const lines: string[] = [];
  for (const info of infos) {
    lines.push(`The ${info.what} had ${info.inputChars.toLocaleString()} characters of findings to read (about ${info.estimatedInputTokens.toLocaleString()} tokens), more than the model (${info.model}${info.maxInputTokens ? `, maximum input ${info.maxInputTokens.toLocaleString()} tokens` : ""}) accepts in one request. Nothing was truncated: the findings were read in ${info.parts} part${info.parts === 1 ? "" : "s"}, each in full, and the critiques of the parts were combined into one.${info.contextRefusals > 0 ? ` The provider refused ${info.contextRefusals} request${info.contextRefusals === 1 ? "" : "s"} as too long; each was split and sent again.` : ""}`);
    if (info.lostParts.length > 0) {
      lines.push(`FINDINGS THE RED TEAM DID NOT READ (${info.what}): ${info.lostParts.length} part${info.lostParts.length === 1 ? "" : "s"} could not be read, so gaps or conflicts in ${info.lostParts.length === 1 ? "it" : "them"} were not looked for:`);
      info.lostParts.forEach((p) => lines.push(`- ${p.chars.toLocaleString()} characters from ${p.labels.join(", ")}: ${p.reason}`));
    }
  }
  return { title: lost > 0 ? "How The Red Team Read The Findings (some not read)" : "How The Red Team Read The Findings", content: lines.map((line) => (line.startsWith("- ") ? line : `\n${line}\n`)).join("\n").trim(), sources: [] as string[] };
};
