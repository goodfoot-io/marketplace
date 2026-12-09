import { readFileSync } from "node:fs";
import { brotliDecompressSync } from "node:zlib";
import type { SourceFile } from "typescript/ast";
import { API } from "typescript/sync";
import { WasmTransport, instantiateWasmSync } from "typescript/wasm";

let parserModule: WebAssembly.Module | undefined;

/** Parse one file using the TypeScript reactor shipped alongside this hook. */
export function withTypeScriptSourceFile<T>(filePath: string, content: string, visit: (source: SourceFile) => T): T {
  parserModule ??= new WebAssembly.Module(
    brotliDecompressSync(readFileSync(new URL("./typescript-parser.wasm.br", import.meta.url))),
  );
  const api = new API({
    transport: new WasmTransport({ instance: instantiateWasmSync(parserModule), cwd: process.cwd() }),
  });
  try {
    const lease = api.createSourceFile(filePath, content);
    try {
      return visit(lease.sourceFile);
    } finally {
      lease.dispose();
    }
  } finally {
    api.close();
  }
}
