// Compile, assemble and simulate a program inside a test.

import { asm } from "asm8080";
import { MemoryFileSystem } from "../../src/frontend/fs.ts";
import { Preprocessor } from "../../src/frontend/preprocessor.ts";
import { Lex } from "../../src/frontend/lex.ts";
import { Parser } from "../../src/frontend/parser.ts";
import { compileProgram, type CompileResult } from "../../src/codegen/i8080/compile.ts";
import { simulate, type SimResult } from "./sim8080.ts";

export type Mode = "global" | "stack";
export const MODES: readonly Mode[] = ["global", "stack"];

export function compile(source: string, defaultMode: Mode = "global"): CompileResult {
  const pp = new Preprocessor({ fs: new MemoryFileSystem({ "/a.c": source }) });
  pp.openFile("/a.c");
  const program = new Parser(new Lex(pp), { defaultMode }).parseProgram();
  return compileProgram(program, { org: 0x0100 });
}

// Fails on any warning, except those that `allowed` matches.
export function execute(source: string, defaultMode: Mode = "global", allowed?: RegExp): SimResult {
  const { asm: text, warnings: all } = compile(source, defaultMode);
  const warnings = all.filter((w) => !allowed?.test(w));
  if (warnings.length > 0) throw new Error(warnings.join("\n"));
  // Memory starts dirty, so anything left uninitialized shows up.
  const memory = new Uint8Array(65536).fill(0xa5);
  for (const s of asm(text)) memory.set(s.data, s.start);
  return simulate(memory, 0x0100, 5_000_000);
}

// What an `int main` returns.
export function run(source: string, defaultMode: Mode = "global", allowed?: RegExp): number {
  const { hl } = execute(source, defaultMode, allowed);
  return hl > 0x7fff ? hl - 0x10000 : hl;
}

// What a `long main` returns.
export function runLong(source: string, defaultMode: Mode = "global"): bigint {
  const { hl, de } = execute(source, defaultMode);
  return BigInt.asIntN(32, (BigInt(de) << 16n) | BigInt(hl));
}
