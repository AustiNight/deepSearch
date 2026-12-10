// Text of a PDF for the claim check. Every page is read; nothing is capped. A PDF that cannot be read
// fully says why, loudly: the result carries a status and the problems found, and the claim ledger
// shows them as "PDF partly read: <reason>" or as the specific reason it could not be read
// (password-protected, no text layer / scanned images, damaged file).
//
// pdf.js runs in the browser (the claim check runs there; the Worker proxy only streams the bytes).
// Tests in Node pass the pdf.js legacy build through setPdfjsLoader.

export type PdfLine = { page: number; text: string };

export type PdfReadStatus =
  /** every page read and every page has text */
  | "read"
  /** some pages read; problems says which pages and why */
  | "partial"
  /** opened, but no page has a text layer (scanned images) */
  | "no_text"
  /** needs a password to open */
  | "encrypted"
  /** not a valid PDF, or too damaged to open */
  | "damaged"
  /** the PDF reader itself failed (could not load, unexpected error) */
  | "failed";

export type PdfReadResult = {
  status: PdfReadStatus;
  pageCount: number;
  /** pages whose text was read (text layer present, no error) */
  pagesRead: number;
  /** one string per page, in order; "" for a page with no text or a page that failed */
  pages: string[];
  /** every line of every page, with its page number */
  lines: PdfLine[];
  /** each problem, plain words ("page 4 has no text layer (likely a scanned image)") */
  problems: string[];
  /** one-line summary for the ledger and the log */
  note: string;
};

type PdfjsTextItem = { str?: string; hasEOL?: boolean };
type PdfjsPage = { getTextContent: (params?: Record<string, unknown>) => Promise<{ items: PdfjsTextItem[] }>; cleanup?: () => void };
type PdfjsDocument = { numPages: number; getPage: (n: number) => Promise<PdfjsPage>; destroy?: () => Promise<void> };
export type PdfjsLib = {
  getDocument: (src: Record<string, unknown>) => { promise: Promise<PdfjsDocument>; destroy?: () => Promise<void> };
};
export type PdfjsSetup = { lib: PdfjsLib; options?: Record<string, unknown> };

let loader: (() => Promise<PdfjsSetup>) | null = null;
let loaded: Promise<PdfjsSetup> | null = null;

/** Tests (Node) pass the pdf.js legacy build here. The browser default loads pdfjsBrowser.ts. */
export const setPdfjsLoader = (fn: () => Promise<PdfjsSetup>) => {
  loader = fn;
  loaded = null;
};

const loadPdfjs = () => {
  if (!loaded) {
    const fn = loader || (async () => {
      const mod = await import("./pdfjsBrowser");
      return { lib: mod.lib as unknown as PdfjsLib, options: mod.options };
    });
    loaded = fn().catch((error) => {
      loaded = null;
      throw error;
    });
  }
  return loaded;
};

/** PDF files start with "%PDF-" (the spec allows up to 1024 bytes of junk before it). */
export const isPdfBytes = (bytes: Uint8Array) => {
  const head = bytes.subarray(0, Math.min(bytes.length, 1024));
  for (let i = 0; i + 4 < head.length; i += 1) {
    if (head[i] === 0x25 && head[i + 1] === 0x50 && head[i + 2] === 0x44 && head[i + 3] === 0x46 && head[i + 4] === 0x2d) return true;
  }
  return false;
};

/** Lines of one page from pdf.js text items. Items on one line are joined with a space where needed. */
export const pageLinesFromItems = (items: PdfjsTextItem[]): string[] => {
  const lines: string[] = [];
  let current = "";
  for (const item of items) {
    const str = typeof item.str === "string" ? item.str : "";
    if (str) {
      if (current && !/\s$/.test(current) && !/^\s/.test(str)) current += " ";
      current += str;
    }
    if (item.hasEOL) {
      lines.push(current);
      current = "";
    }
  }
  if (current) lines.push(current);
  return lines.map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
};

const listPages = (pages: number[]) => {
  if (pages.length <= 1) return `page ${pages[0]}`;
  // runs: 3, 4, 5, 9 -> "pages 3-5, 9"
  const runs: string[] = [];
  let start = pages[0];
  let prev = pages[0];
  for (const p of [...pages.slice(1), Number.NaN]) {
    if (p === prev + 1) { prev = p; continue; }
    runs.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = p;
    prev = p;
  }
  return `pages ${runs.join(", ")}`;
};

const errorName = (error: unknown) => (error && typeof error === "object" && "name" in error ? String((error as any).name) : "");
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Read the text of every page. Never throws: problems come back in the result.
 * `declaredBytes` is the size the server announced; when fewer bytes arrived the download was cut off
 * and the result says so.
 */
export const extractPdfText = async (bytes: Uint8Array, opts: { declaredBytes?: number } = {}): Promise<PdfReadResult> => {
  const problems: string[] = [];
  const empty = (status: PdfReadStatus, note: string, pageCount = 0): PdfReadResult => ({ status, pageCount, pagesRead: 0, pages: [], lines: [], problems: [...problems, note], note });
  if (opts.declaredBytes && opts.declaredBytes > bytes.length) {
    problems.push(`download cut off: ${bytes.length} of ${opts.declaredBytes} bytes arrived`);
  }

  let setup: PdfjsSetup;
  try {
    setup = await loadPdfjs();
  } catch (error) {
    const note = `PDF reader (pdf.js) could not be loaded: ${errorMessage(error)}`;
    console.error(`[claim check] ${note}`);
    return empty("failed", note);
  }

  let doc: PdfjsDocument;
  // pdf.js may transfer (detach) the buffer it is given, so hand it a copy.
  const task = setup.lib.getDocument({ ...(setup.options || {}), data: bytes.slice(), isEvalSupported: false, stopAtErrors: false });
  try {
    doc = await task.promise;
  } catch (error) {
    try { await task.destroy?.(); } catch { /* ignore */ }
    const name = errorName(error);
    const message = errorMessage(error);
    if (name === "PasswordException" || /password/i.test(message)) {
      return empty("encrypted", "PDF is password-protected (encrypted); its text cannot be read without the password");
    }
    if (name === "InvalidPDFException" || /invalid pdf|bad xref|xref/i.test(message)) {
      const cut = problems.find((p) => p.startsWith("download cut off"));
      return empty("damaged", cut ? `PDF could not be opened because the ${cut}` : `PDF is damaged or not a valid PDF (${message})`);
    }
    return empty("failed", `PDF could not be opened (${name || "error"}: ${message})`);
  }

  const pageCount = doc.numPages;
  const pages: string[] = [];
  const lines: PdfLine[] = [];
  const noText: number[] = [];
  const failed: Array<{ page: number; message: string }> = [];
  for (let n = 1; n <= pageCount; n += 1) {
    try {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      const pageLines = pageLinesFromItems(content.items || []);
      page.cleanup?.();
      if (pageLines.join("").replace(/\s/g, "").length === 0) {
        noText.push(n);
        pages.push("");
        continue;
      }
      pages.push(pageLines.join("\n"));
      pageLines.forEach((text) => lines.push({ page: n, text }));
    } catch (error) {
      failed.push({ page: n, message: errorMessage(error) });
      pages.push("");
    }
  }
  try { await doc.destroy?.(); } catch { /* ignore */ }

  const pagesRead = pageCount - noText.length - failed.length;
  if (failed.length > 0) problems.push(`${listPages(failed.map((f) => f.page))} could not be read (${Array.from(new Set(failed.map((f) => f.message))).join("; ")})`);

  if (pagesRead === 0 && failed.length === 0) {
    const note = `PDF has no text layer on any of its ${pageCount} page${pageCount === 1 ? "" : "s"} (scanned images); it cannot be read without OCR`;
    return { status: "no_text", pageCount, pagesRead: 0, pages, lines, problems: [...problems, note], note };
  }
  if (noText.length > 0) problems.push(`${listPages(noText)} ${noText.length === 1 ? "has" : "have"} no text layer (likely scanned images)`);

  if (pagesRead === 0) {
    const note = `PDF could not be read: ${problems.join("; ")}`;
    console.error(`[claim check] ${note}`);
    return { status: "failed", pageCount, pagesRead, pages, lines, problems, note };
  }
  if (problems.length > 0) {
    const note = `PDF partly read: ${pagesRead} of ${pageCount} pages read; ${problems.join("; ")}`;
    console.warn(`[claim check] ${note}`);
    return { status: "partial", pageCount, pagesRead, pages, lines, problems, note };
  }
  return { status: "read", pageCount, pagesRead, pages, lines, problems, note: `PDF read: all ${pageCount} page${pageCount === 1 ? "" : "s"}` };
};
