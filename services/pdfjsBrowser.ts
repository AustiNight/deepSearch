// pdf.js for the browser: the worker script, character maps, standard font data and image decoders
// are served from this site (copied to dist/pdfjs/ at build time by scripts/copy-pdfjs-assets.mjs).
//
// useWorkerFetch: the app's same-origin guard (services/sameOriginGuard.ts) blocks every main-thread
// fetch outside /api/. pdf.js would otherwise fetch character maps and font data on the main thread,
// be refused, and read some PDFs (CJK text, non-embedded fonts) without them. Fetching them inside the
// pdf.js worker keeps the guard as it is and the assets reachable.
import * as pdfjs from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

const siteUrl = (path: string) => new URL(path, window.location.origin).href;

export const lib = pdfjs;
export const options = {
  cMapUrl: siteUrl("/pdfjs/cmaps/"),
  cMapPacked: true,
  standardFontDataUrl: siteUrl("/pdfjs/standard_fonts/"),
  wasmUrl: siteUrl("/pdfjs/wasm/"),
  useWorkerFetch: true
};
