// A: a claim whose value is a paraphrase is confirmed when the cited page carries the sentence the
//    extractor quoted (in close to the same words, with the same numbers).
// B: opinions and criticisms are attributed views ("X said Y" with the source): shown on the page or
//    not, never disputed against each other, and never sent to a neutral search.
import assert from "node:assert/strict";

import { ClaimLedger, findQuotedSentence, pageWindows, sentenceWords, htmlToText } from "../services/claimLedger.ts";

const pageHtml = `<html><body>
<h1>COP31 ends in Antalya</h1>
<p>Ministers adopted the Belém Adaptation Indicators, a set of 59 indicators to track progress on adaptation.</p>
<p>Developed countries agreed to mobilise $250 billion a year for climate finance by 2035.</p>
<p>UN climate chief Simon Stiell said the failure to agree a cover decision was a "missed opportunity" for the world.</p>
<p>Climate Action Network called the finance outcome "a betrayal of the most vulnerable".</p>
<p>${"Other coverage of the summit continued through the night. ".repeat(6)}</p>
</body></html>`;
const page = { ok: true, text: htmlToText(pageHtml) };
const url = "https://news.example/cop31";
const otherUrl = "https://blog.example/cop31";

// --- A: quoted-sentence check ---
{
  assert.deepEqual(sentenceWords("The 59 indicators were adopted by the parties."), ["59", "indicators", "adopted", "parties"]);

  const ledger = new ClaimLedger(async () => page);
  // the value is a paraphrase ("fifty-nine adaptation metrics") that is not on the page word for word
  const paraphrase = ledger.add({
    entity: "Belém Adaptation Indicators", attribute: "number adopted", value: "59 adaptation metrics adopted",
    sourceUrl: url, sentence: "Ministers adopted the Belém Adaptation Indicators, a set of 59 indicators to track adaptation progress."
  });
  // same sentence shape, but the figure differs from the page ($300bn vs $250bn): never confirmed by the sentence
  const wrongNumber = ledger.add({
    entity: "Climate finance goal", attribute: "annual amount by 2035", value: "$300 billion a year",
    sourceUrl: url, sentence: "Developed countries agreed to mobilise $300 billion a year for climate finance by 2035."
  });
  // a sentence the page does not carry
  const unrelated = ledger.add({
    entity: "Loss and damage fund", attribute: "new pledges", value: "$1.2 billion in new pledges",
    sourceUrl: url, sentence: "Donors announced fresh pledges to the loss and damage fund totalling more than a billion dollars."
  });
  // too short to tell anything
  const short = ledger.add({ entity: "COP31", attribute: "host city", value: "the Turkish resort city", sourceUrl: url, sentence: "Antalya hosted." });
  await Promise.all([paraphrase, wrongNumber, unrelated, short].map((c) => ledger.verify(c)));

  assert.equal(paraphrase.status, "confirmed", "paraphrased value confirmed by the quoted sentence");
  assert.equal(paraphrase.confirmedBy, "sentence");
  assert.match(paraphrase.evidence, /Ministers adopted the Belém Adaptation Indicators, a set of 59 indicators/);
  assert.match(paraphrase.evidence, /\(matches the quoted source sentence: \d+ of \d+ words\)$/);
  assert.equal(wrongNumber.status, "unconfirmed", "a sentence with a different figure does not confirm the value");
  assert.equal(wrongNumber.checkNote, "the cited page does not state this value");
  assert.equal(unrelated.status, "unconfirmed");
  assert.equal(short.status, "unconfirmed", "quoted sentences under 4 content words are not used");
  assert.equal(ledger.stats.confirmedBySentence, 1);
  assert.match(ledger.summaryForReport(), /1 by the quoted source sentence/);

  // the exact-value path still comes first
  const exactLedger = new ClaimLedger(async () => page);
  const exact = exactLedger.add({ entity: "Climate finance goal", attribute: "annual amount", value: "$250 billion", sourceUrl: url, sentence: "Developed countries agreed to mobilise $250 billion a year for climate finance by 2035." });
  await exactLedger.verify(exact);
  assert.equal(exact.confirmedBy, "value");
  assert.ok(!/quoted source sentence/.test(exact.evidence));
}

{
  // PDF pages: the quoted sentence may wrap across lines; the evidence names the PDF page
  const lines = [
    { page: 1, text: "Summary of outcomes" },
    { page: 2, text: "Parties requested the Standing Committee on Finance to prepare" },
    { page: 2, text: "a report on doubling adaptation finance for consideration at CMA 9." }
  ];
  const windows = pageWindows({ text: "", pdf: { lines, pageCount: 2 } });
  const hit = findQuotedSentence(windows, { sentence: "Parties asked the Standing Committee on Finance to prepare a report on doubling adaptation finance for CMA 9.", value: "report on doubling adaptation finance" });
  assert.ok(hit, "wrapped PDF sentence matched");
  assert.equal(hit.page, 2);
  assert.equal(findQuotedSentence(windows, { sentence: "Parties asked the Standing Committee on Finance to prepare a report for CMA 10.", value: "CMA 10" }), null, "the value's number must be in the matching lines");
}

// --- B: attributed views ---
{
  const pages = {
    [url]: page,
    [otherUrl]: { ok: true, text: htmlToText(`<p>Simon Stiell, the UN climate chief, said the outcome was "a solid step forward" on adaptation. ${"Filler about the talks. ".repeat(12)}</p>`) }
  };
  const ledger = new ClaimLedger(async (u) => pages[u] || { ok: false, text: "", note: "HTTP 404" });
  const add = (raw) => {
    const claim = ledger.add(raw);
    claim.answersQuestion = true;
    return claim;
  };
  const stiell = add({ kind: "view", speaker: "Simon Stiell, UNFCCC", entity: "COP31 outcome", attribute: "assessment", value: "a missed opportunity", sourceUrl: url, sentence: "UN climate chief Simon Stiell said the failure to agree a cover decision was a missed opportunity for the world." });
  // a different view of the same thing from another source: not a dispute
  const stiell2 = add({ kind: "view", speaker: "Simon Stiell", entity: "COP31 outcome", attribute: "assessment", value: "a solid step forward", sourceUrl: otherUrl, sentence: "Simon Stiell said the outcome was a solid step forward on adaptation." });
  const can = add({ kind: "view", speaker: "Climate Action Network", entity: "COP31 finance outcome", attribute: "criticism", value: "a betrayal of the most vulnerable", sourceUrl: url, sentence: "Climate Action Network called the finance outcome a betrayal of the most vulnerable." });
  // the page has the words but never names this speaker
  const wrongSpeaker = add({ kind: "view", speaker: "Greenpeace", entity: "COP31 finance outcome", attribute: "criticism", value: "a betrayal of the most vulnerable", sourceUrl: url, sentence: "Greenpeace called the finance outcome a betrayal of the most vulnerable." });
  const unseen = add({ kind: "view", speaker: "Ralph Regenvanu", entity: "carbon capture language", attribute: "position", value: "a dangerous distraction", sourceUrl: url, sentence: "Vanuatu's Ralph Regenvanu called the carbon capture language a dangerous distraction from phasing out fossil fuels." });
  // facts in the same ledger still dispute and still get searched
  const factA = add({ entity: "Climate finance goal", attribute: "annual amount", value: "$250 billion", sourceUrl: url, sentence: "x" });
  const factB = add({ entity: "Climate finance goal", attribute: "annual amount", value: "$400 billion", sourceUrl: otherUrl, sentence: "x" });
  const all = [stiell, stiell2, can, wrongSpeaker, unseen, factA, factB];
  await Promise.all(all.map((c) => ledger.verify(c)));

  assert.equal(stiell.kind, "view");
  assert.equal(stiell.status, "confirmed", "view shown on the page with its speaker named");
  assert.equal(stiell2.status, "confirmed");
  assert.equal(can.status, "confirmed");
  assert.equal(wrongSpeaker.status, "unconfirmed");
  assert.equal(wrongSpeaker.checkNote, "the cited page has this view but does not name Greenpeace");
  assert.equal(unseen.status, "unconfirmed");
  assert.deepEqual(stiell.conflictsWith || [], [], "two views of the same thing are not a dispute");
  assert.equal(ledger.disputed().length, 1, "only the facts ($250bn vs $400bn) are disputed");
  assert.equal(ledger.disputed()[0][0].entity, "Climate finance goal");
  assert.equal(ledger.stats.attributedViews, 5);
  assert.equal(ledger.stats.viewsShownOnPage, 3);

  // no neutral search for any view, shown on the page or not
  const plan = ledger.planNeutralChecks(all);
  assert.deepEqual(plan.views.map((c) => c.speaker).sort(), ["Greenpeace", "Ralph Regenvanu"]);
  assert.ok(plan.toSearch.every((c) => c.kind !== "view"), "views never go to neutral searches");
  assert.deepEqual(plan.toSearch.map((c) => c.value), ["$400 billion"], "the unconfirmed fact that answers the question is searched");
  assert.equal(unseen.checkNote, "the cited page does not state this value; attributed view, reported as said by Ralph Regenvanu, no verification search");

  const summary = ledger.summaryForReport();
  assert.match(summary, /7 claims: 2 facts, 5 attributed views/);
  assert.match(summary, /ATTRIBUTED VIEWS \(opinions, criticisms/);
  assert.match(summary, /- Simon Stiell, UNFCCC on COP31 outcome: a missed opportunity \| source https:\/\/news\.example\/cop31 \| shown on the cited page: "UN climate chief Simon Stiell said/);
  assert.match(summary, /- Ralph Regenvanu on carbon capture language: a dangerous distraction \| source https:\/\/news\.example\/cop31 \| not shown on the cited page \(the cited page does not state this value; attributed view/);
  const viewsPart = summary.slice(summary.indexOf("ATTRIBUTED VIEWS"));
  const factsPart = summary.slice(0, summary.indexOf("ATTRIBUTED VIEWS"));
  assert.ok(!/missed opportunity/.test(factsPart), "views are not listed among facts");
  assert.ok(/betrayal/.test(viewsPart));
}

// --- raw claims without kind are facts (older extractor output) ---
{
  const ledger = new ClaimLedger(async () => page);
  const c = ledger.add({ entity: "x", attribute: "y", value: "z", sourceUrl: url });
  assert.equal(c.kind, "fact");
}

console.log("claim-sentence-views tests passed");
