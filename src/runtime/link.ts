// Demand-links compiler-embedded runtime sources (e.g. the mini printf) into a
// program. Called after __link walking so user-provided definitions always win.

import type { CProgram } from "../frontend/ast.ts";
import { Lex } from "../frontend/lex.ts";
import { MemoryFileSystem } from "../frontend/fs.ts";
import { Preprocessor } from "../frontend/preprocessor.ts";
import { Parser } from "../frontend/parser.ts";
import { collectReferencedNames } from "../frontend/walk.ts";
import { printfUse } from "./printf-format.ts";
import { printfSource } from "./printf.ts";

const PRINTF_NAMES = ["printf", "sprintf", "__printf_core", "__printf_putchar", "__printf_putint"];

export function linkBuiltins(program: CProgram): { program: CProgram; warnings: readonly string[] } {
  const defined = new Set(program.functions.filter((f) => f.body !== null).map((f) => f.name));
  const called = collectReferencedNames(program);
  const missing = new Set(PRINTF_NAMES.filter((name) => called.has(name) && !defined.has(name)));
  if (missing.size === 0) return { program, warnings: [] };

  const { features, warnings } = printfUse(program, missing);
  const runtime = parseEmbedded(printfSource(features));
  return {
    program: {
      ...program,
      functions: [...program.functions, ...runtime.functions.filter((f) => !defined.has(f.name))], // user override wins
      globals: [...program.globals, ...runtime.globals],
    },
    warnings,
  };
}

function parseEmbedded(source: string): CProgram {
  const fs = new MemoryFileSystem({ "/__builtin.c": source });
  const pp = new Preprocessor({ fs });
  pp.openFile("/__builtin.c");
  return new Parser(new Lex(pp)).parseProgram();
}
