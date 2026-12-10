// PDF reading in the claim check: every page is read, claims are confirmed from PDF text with the page
// number, and PDFs that cannot be read (fully) say exactly why.
// Fixtures: scripts/fixtures/pdf (built by make-fixtures.py; gao-jwst-pages.pdf is 3 real pages of
// GAO-22-105212, a US government work).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ClaimLedger, findConfirmingLines, readFetchedPage } from "../services/claimLedger.ts";
import { extractPdfText, isPdfBytes, pageLinesFromItems, setPdfjsLoader } from "../services/pdfText.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = (name) => new Uint8Array(fs.readFileSync(path.join(root, "scripts", "fixtures", "pdf", name)));
const pdfjsDir = path.join(root, "node_modules", "pdfjs-dist");
setPdfjsLoader(async () => ({
  lib: await import("pdfjs-dist/legacy/build/pdf.mjs"),
  options: { cMapUrl: `${pdfjsDir}/cmaps/`, cMapPacked: true, standardFontDataUrl: `${pdfjsDir}/standard_fonts/` }
}));

// pdf.js warns about missing font data in Node; keep the test output readable.
const realWarn = console.warn;
const warnings = [];
console.warn = (...args) => { warnings.push(args.join(" ")); };

const ledgerFor = (pages) => new ClaimLedger(async (url) => {
  const entry = pages[url];
  if (!entry) return { ok: false, text: "", note: "HTTP 404" };
  return readFetchedPage(entry.bytes, entry.contentType || "application/pdf", entry.declaredBytes);
});

// --- helpers ---
assert.equal(isPdfBytes(new TextEncoder().encode("%PDF-1.7\n...")), true);
assert.equal(isPdfBytes(new TextEncoder().encode("<html>%PDF-</html>")), true, "header may follow a little junk");
assert.equal(isPdfBytes(new TextEncoder().encode("<html><body>hello</body></html>")), false);
assert.deepEqual(
  pageLinesFromItems([{ str: "JWST", hasEOL: false }, { str: "June 2018", hasEOL: false }, { str: "9,867.7", hasEOL: true }, { str: "Next", hasEOL: true }]),
  ["JWST June 2018 9,867.7", "Next"]
);

// --- multi-page: every page is read; the value on page 3 is found and the page is named ---
{
  const result = await extractPdfText(fixture("multipage.pdf"));
  assert.equal(result.status, "read");
  assert.equal(result.pageCount, 3);
  assert.equal(result.pagesRead, 3);
  assert.equal(result.pages.length, 3);
  assert.match(result.pages[2], /\$8\.8 billion/);
  assert.ok(result.lines.every((l) => l.page >= 1 && l.page <= 3));

  const url = "https://example.gov/assessment.pdf";
  const ledger = ledgerFor({ [url]: { bytes: fixture("multipage.pdf") }, [url + "#x"]: { bytes: fixture("multipage.pdf") } });
  const cost = ledger.add({ entity: "James Webb Space Telescope", attribute: "total development cost", value: "$8.8 billion", sourceUrl: url, sentence: "s" });
  const table = ledger.add({ entity: "JWST", attribute: "latest life-cycle cost", value: "$9,867.7 million", sourceUrl: url, sentence: "s" });
  const launch = ledger.add({ entity: "James Webb Space Telescope", attribute: "launch date", value: "25 December 2021", sourceUrl: url, sentence: "s" });
  const wrong = ledger.add({ entity: "James Webb Space Telescope", attribute: "total development cost", value: "$12 billion", sourceUrl: url + "#x", sentence: "s" });
  await Promise.all([cost, table, launch, wrong].map((c) => ledger.verify(c)));

  assert.equal(cost.status, "confirmed", "claim confirmed from PDF text");
  assert.equal(cost.confirmedFromPdf, true);
  assert.match(cost.evidence, /\$8\.8 billion/);
  assert.match(cost.evidence, /\(PDF page 3 of 3\)$/, "evidence names the PDF page");
  assert.equal(table.status, "confirmed", "table row takes its unit from the page caption (dollars in millions)");
  assert.match(table.evidence, /9,867\.7 \(PDF page 3 of 3\)/);
  assert.equal(launch.status, "confirmed");
  assert.match(launch.evidence, /PDF page 2 of 3/);
  assert.equal(wrong.status, "unconfirmed");
  assert.equal(wrong.checkNote, "the cited PDF does not state this value (all 3 pages read)");
  assert.equal(ledger.stats.confirmedFromPdf, 3);
  assert.equal(ledger.stats.pdfsRead, 2, "two URLs (one with #x), each read in full");
  assert.equal(ledger.stats.pdfPagesRead, 6);
  const summary = ledger.summaryForReport();
  assert.match(summary, /2 of them from PDF text/, "the $8.8bn claim sits in a disputed group (the #x source says $12bn)");
  assert.match(summary, /DISPUTED[\s\S]*\$12 billion/);
  assert.ok(!/PDF NOT FULLY READ/.test(summary));
}

// --- a caption unit never stands in for the number itself ---
assert.equal(
  findConfirmingLines([{ page: 1, text: "Cost table (dollars in millions)" }, { page: 1, text: "Other things" }, { page: 1, text: "Notes" }, { page: 1, text: "more" }], { entity: "cost table", attribute: "cost", value: "$5 million" }),
  null
);


// --- real PDF: pages of the GAO JWST assessment (GAO-22-105212) ---
{
  const url = "https://www.gao.gov/assets/gao-22-105212.pdf";
  const ledger = ledgerFor({ [url]: { bytes: fixture("gao-jwst-pages.pdf") } });
  const lifecycle = ledger.add({ entity: "JWST", attribute: "latest life-cycle cost estimate", value: "$9,867.7 million", sourceUrl: url, sentence: "s", answersQuestion: true });
  const orbit = ledger.add({ entity: "JWST", attribute: "orbit distance from Earth", value: "about 1 million miles", sourceUrl: url, sentence: "s" });
  const delayCost = ledger.add({ entity: "JWST", attribute: "cost of the launch delay", value: "$115 million", sourceUrl: url, sentence: "s" });
  await Promise.all([lifecycle, orbit, delayCost].map((c) => ledger.verify(c)));
  assert.equal(lifecycle.status, "confirmed", `GAO table row confirms the life-cycle cost: ${lifecycle.checkNote || ""}`);
  assert.match(lifecycle.evidence, /9,867\.7/);
  assert.match(lifecycle.evidence, /PDF page [23] of 3/);
  assert.equal(orbit.status, "confirmed");
  assert.match(orbit.evidence, /1 million miles.*PDF page 1 of 3/);
  assert.equal(delayCost.status, "confirmed", "a sentence that wraps across lines is matched");
  assert.match(delayCost.evidence, /\$115/);
}

// --- partly read: a page without a text layer is named; confirmed claims carry the note ---
{
  const url = "https://example.gov/mixed.pdf";
  const ledger = ledgerFor({ [url]: { bytes: fixture("mixed.pdf") } });
  const cost = ledger.add({ entity: "James Webb Space Telescope", attribute: "total development cost", value: "$8.8 billion", sourceUrl: url, sentence: "s" });
  const launch = ledger.add({ entity: "James Webb Space Telescope", attribute: "launch date", value: "25 December 2021", sourceUrl: url, sentence: "s" });
  await Promise.all([cost, launch].map((c) => ledger.verify(c)));
  assert.equal(cost.status, "confirmed");
  assert.equal(cost.pageNote, "PDF partly read: 2 of 3 pages read; page 2 has no text layer (likely scanned images)");
  assert.equal(launch.status, "unconfirmed", "the launch date sits on the image-only page");
  assert.equal(launch.checkNote, "the cited PDF does not state this value in the 2 of 3 pages that could be read");
  assert.match(launch.pageNote, /^PDF partly read: /);
  assert.equal(ledger.stats.pdfsPartlyRead, 1);
  const summary = ledger.summaryForReport();
  assert.match(summary, /PDF NOT FULLY READ: https:\/\/example\.gov\/mixed\.pdf: PDF partly read: 2 of 3 pages read; page 2 has no text layer/);
  assert.match(summary, /\| PDF partly read: /, "each claim line shows the partial read");
  assert.deepEqual(ledger.pdfReports().map((p) => p.status), ["partial"]);
  assert.ok(warnings.some((w) => /PDF partly read/.test(w)), "partial reads are logged");
}

// --- unreadable PDFs are labeled with the real reason ---
{
  const pages = {
    "https://example.gov/scanned.pdf": { bytes: fixture("scanned.pdf") },
    "https://example.gov/locked.pdf": { bytes: fixture("encrypted.pdf") },
    "https://example.gov/broken.pdf": { bytes: new TextEncoder().encode("%PDF-1.4\nthis is not really a pdf\n") }
  };
  const ledger = ledgerFor(pages);
  const claims = Object.keys(pages).map((url) => ledger.add({ entity: "James Webb Space Telescope", attribute: "total development cost", value: "$8.8 billion", sourceUrl: url, sentence: "s" }));
  await Promise.all(claims.map((c) => ledger.verify(c)));
  const [scanned, locked, broken] = claims;
  assert.equal(scanned.status, "unconfirmed");
  assert.equal(scanned.checkNote, "cited page could not be read (PDF has no text layer on any of its 2 pages (scanned images); it cannot be read without OCR)");
  assert.equal(locked.checkNote, "cited page could not be read (PDF is password-protected (encrypted); its text cannot be read without the password)");
  assert.match(broken.checkNote, /^cited page could not be read \(PDF (is damaged or not a valid PDF|could not be opened)/);
  assert.ok(!claims.some((c) => /^cited page could not be read \(fetch failed\)$/.test(c.checkNote)), "no generic 'unreadable'");
  assert.equal(ledger.stats.pdfsUnreadable, 3);
  const statusOf = (name) => ledger.pdfReports().find((p) => p.url.endsWith(name)).status;
  assert.equal(statusOf("scanned.pdf"), "no_text");
  assert.equal(statusOf("locked.pdf"), "encrypted");
  assert.ok(["damaged", "failed"].includes(statusOf("broken.pdf")));
  const summary = ledger.summaryForReport();
  assert.match(summary, /PDF NOT FULLY READ: https:\/\/example\.gov\/locked\.pdf: PDF is password-protected/);
}

// --- a download that was cut off is reported, never silent ---
{
  const whole = fixture("multipage.pdf");
  const declared = await readFetchedPage(whole, "application/pdf", whole.length + 5000);
  assert.equal(declared.ok, true, "every page arrived, so the text is used");
  assert.equal(declared.pdf.status, "partial");
  assert.match(declared.note, /^PDF partly read: 3 of 3 pages read; download cut off: \d+ of \d+ bytes arrived$/);

  const half = whole.slice(0, Math.floor(whole.length / 2));
  const cut = await readFetchedPage(half, "application/pdf", whole.length);
  assert.notEqual(cut.pdf.status, "read");
  assert.match(cut.note, /cut off/, `cut-off download is named: ${cut.note}`);
}

// --- HTML still goes the old way ---
{
  const html = new TextEncoder().encode(`<html><body><p>${"Filler sentence about the telescope. ".repeat(10)}</p><p>The James Webb Space Telescope cost $8.8 billion to develop.</p></body></html>`);
  const page = await readFetchedPage(html, "text/html; charset=utf-8");
  assert.equal(page.ok, true);
  assert.equal(page.pdf, undefined);
  const ledger = new ClaimLedger(async () => page);
  const claim = ledger.add({ entity: "James Webb Space Telescope", attribute: "development cost", value: "$8.8 billion", sourceUrl: "https://example.org/a", sentence: "s" });
  await ledger.verify(claim);
  assert.equal(claim.status, "confirmed");
  assert.equal(claim.confirmedFromPdf, undefined);
  const latin = await readFetchedPage(new Uint8Array([...new TextEncoder().encode("<p>"), 0x43, 0x61, 0x66, 0xe9, ...new TextEncoder().encode(` ${"x ".repeat(120)}</p>`)]), "text/html; charset=iso-8859-1");
  assert.match(latin.text, /Café/, "page charset is honoured");
}

console.warn = realWarn;
console.log("pdf-text tests passed");
