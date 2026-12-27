// Demand-links compiler-embedded runtime sources (e.g. the mini printf) into a
// program. Called after __link walking so user-provided definitions always win.

import type { CProgram } from "../frontend/ast.ts";
import { Lex } from "../frontend/lex.ts";
import { MemoryFileSystem } from "../frontend/fs.ts";
import { Preprocessor } from "../frontend/preprocessor.ts";
import { Parser } from "../frontend/parser.ts";
import { exprType, isWideType } from "../frontend/types.ts";
import { collectReferencedNames, someNode } from "../frontend/walk.ts";
import { PRINTF_SOURCE } from "./printf.ts";

type EmbeddedSource = { readonly provides: readonly string[]; readonly source: string };

const EMBEDDED_SOURCES: readonly EmbeddedSource[] = [
  { provides: ["printf", "sprintf", "__printf_core", "__printf_putchar", "__printf_putint"], source: PRINTF_SOURCE },
];

export function linkBuiltins(program: CProgram): CProgram {
  const defined = new Set(program.functions.filter((f) => f.body !== null).map((f) => f.name));
  const called = collectReferencedNames(program);
  const extraFns = [...program.functions];
  const extraGlobals = [...program.globals];
  for (const { provides, source } of EMBEDDED_SOURCES) {
    const needs = provides.some((n) => called.has(n) && !defined.has(n));
    if (!needs) continue;
    const sub = parseEmbedded(passesLong(program) ? `#define __PRINTF_LONG\n${source}` : source);
    for (const f of sub.functions) {
      if (defined.has(f.name)) continue; // user override wins
      extraFns.push(f);
      if (f.body !== null) defined.add(f.name);
      // Calls inside the runtime may pull in more helpers (none right now, but
      // keep the frontier expanding).
      for (const n of collectReferencedNames({ functions: [f], globals: [] })) called.add(n);
    }
    for (const g of sub.globals) extraGlobals.push(g);
  }
  return { ...program, functions: extraFns, globals: extraGlobals };
}

// Whether printf or sprintf is called with a long somewhere.
function passesLong(program: CProgram): boolean {
  return program.functions.some((f) => f.body !== null && someNode(f.body, (n) =>
    n.kind === "call" && n.target.kind === "var" && (n.target.name === "printf" || n.target.name === "sprintf") &&
    n.args.some((arg) => isWideType(exprType(arg)))));
}

function parseEmbedded(source: string): CProgram {
  const fs = new MemoryFileSystem({ "/__builtin.c": source });
  const pp = new Preprocessor({ fs });
  pp.openFile("/__builtin.c");
  return new Parser(new Lex(pp)).parseProgram();
}
