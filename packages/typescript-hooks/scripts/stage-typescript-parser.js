import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { constants, brotliCompressSync } from "node:zlib";

const [destination] = process.argv.slice(2);
if (!destination) throw new Error("A destination for the TypeScript parser is required");

const compilerManifest = new URL(import.meta.resolve("typescript/package.json"));
const wasmManifest = new URL(import.meta.resolve("@typescript/typescript-wasip1-wasm/package.json"));
const { version } = JSON.parse(readFileSync(compilerManifest, "utf8"));
if (JSON.parse(readFileSync(wasmManifest, "utf8")).version !== version) {
  throw new Error(`The TypeScript parser must match compiler version ${version}`);
}

const wasm = readFileSync(new URL(import.meta.resolve("@typescript/typescript-wasip1-wasm/lib/tsc.wasm")));
const compressed = brotliCompressSync(wasm, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });
const license = readFileSync(new URL("LICENSE", wasmManifest), "utf8");
const notice = readFileSync(new URL("NOTICE.txt", wasmManifest), "utf8");

mkdirSync(destination, { recursive: true });
writeFileSync(path.join(destination, "typescript-parser.wasm.br"), compressed);
const thirdPartyNotices = `${license.trimEnd()}\n\n${notice.trimEnd()}\n`.replace(/[ \t]+$/gm, "");
writeFileSync(path.join(destination, "typescript-parser.third-party.txt"), thirdPartyNotices);
