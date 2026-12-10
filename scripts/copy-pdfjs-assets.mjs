// Copies the pdf.js character maps, standard font data and image decoders (wasm) into dist/pdfjs/ so the claim check can
// read PDFs that use them (CJK text, non-embedded fonts). Runs after `vite build` (postbuild).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = path.join(root, "node_modules", "pdfjs-dist");
const out = path.join(root, "dist", "pdfjs");

for (const dir of ["cmaps", "standard_fonts", "wasm"]) {
  const src = path.join(pkg, dir);
  if (!fs.existsSync(src)) {
    console.error(`copy-pdfjs-assets: ${src} is missing; PDFs that need ${dir} will be read without them`);
    process.exitCode = 1;
    continue;
  }
  fs.mkdirSync(path.join(out, dir), { recursive: true });
  fs.cpSync(src, path.join(out, dir), { recursive: true, force: true });
  console.log(`copy-pdfjs-assets: ${dir} -> dist/pdfjs/${dir} (${fs.readdirSync(src).length} files)`);
}
