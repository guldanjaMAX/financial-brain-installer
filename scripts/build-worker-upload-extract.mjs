#!/usr/bin/env node

/** Build the dependency-heavy owner upload extractor into the raw Worker tree. */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, version as esbuildVersion } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = resolve(root, "worker", "build-src", "lib", "upload-extract.js");
const outputPath = resolve(root, "worker", "src", "lib", "upload-extract.js");
const source = readFileSync(sourcePath, "utf8");
const sourceHash = createHash("sha256").update(source).digest("hex");
const banner = [
  "// GENERATED FILE. Edit worker/build-src/lib/upload-extract.js instead.",
  `// Source SHA-256: ${sourceHash}; esbuild ${esbuildVersion}.`,
  "// Parser diagnostics may contain document data. Never change the global console.",
  "const console = Object.freeze({ log() {}, info() {}, warn() {}, error() {} });",
].join("\n");

// Check the parsed trailer and each actual local ZIP header, not arbitrary
// byte sequences in document data. Both libraries can otherwise proceed with
// plaintext when encryption metadata is malformed. A PDF with a usable lock
// goes on to the parser's own password check: a statement that opens without
// a password stays readable, and one that needs a password is refused there.
// Refuse a dependency change that bypasses either checked parser location.
const parserGuards = [
  {
    filter: /unpdf[\\/]dist[\\/]pdfjs\.mjs$/,
    anchor: 'warn$1(`XRef.parse - Invalid "Encrypt" reference: "${e}".`)}if(n instanceof F){',
    guarded: 'throw Error()}if(t.has("Encrypt")&&!(n instanceof F))throw Error();if(n instanceof F){',
  },
  {
    filter: /fflate[\\/]esm[\\/]browser\.js$/,
    anchor: 'if (l > i + 30 + fnl + es) {',
    guarded: 'if (l > i + 30 + fnl + es) { if (bf & 0x41) throw Error();',
  },
];
const applied = new Set();
const guardUploads = {
  name: "guard-encrypted-uploads",
  setup(builder) {
    for (const guard of parserGuards) {
      builder.onLoad({ filter: guard.filter }, ({ path }) => {
        const text = readFileSync(path, "utf8");
        if (text.split(guard.anchor).length !== 2) throw new Error("Review the changed upload parser");
        applied.add(guard);
        return { contents: text.replace(guard.anchor, () => guard.guarded), loader: "js" };
      });
    }
  },
};

const result = await build({
  entryPoints: [sourcePath],
  outfile: outputPath,
  write: false,
  bundle: true,
  plugins: [guardUploads],
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  legalComments: "eof",
  external: ["./ocr.js"],
  banner: { js: banner },
  metafile: true,
});

if (applied.size !== parserGuards.length) throw new Error("Missing upload parser guard");
if (result.outputFiles?.length !== 1) {
  throw new Error(`expected one generated Worker module, received ${result.outputFiles?.length || 0}`);
}
const generated = result.outputFiles[0].text;
const imports = Object.values(result.metafile?.outputs || {})
  .flatMap((output) => output.imports || [])
  .map((entry) => entry.path);
const unexpected = imports.filter((specifier) => specifier !== "./ocr.js");
if (unexpected.length) {
  throw new Error(`generated Worker extractor retained unexpected imports: ${[...new Set(unexpected)].join(", ")}`);
}

if (process.argv.includes("--check")) {
  let current = "";
  try { current = readFileSync(outputPath, "utf8"); } catch {}
  if (current !== generated) {
    console.error("worker/src/lib/upload-extract.js is stale; run npm run build:worker-upload");
    process.exit(1);
  }
  console.log(`Worker upload extractor is current (${generated.length} bytes, ${sourceHash.slice(0, 12)}).`);
} else {
  writeFileSync(outputPath, generated);
  console.log(`Wrote worker/src/lib/upload-extract.js (${generated.length} bytes, ${sourceHash.slice(0, 12)}).`);
}
