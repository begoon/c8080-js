import { AsmError } from "asm8080";
import type { CNode, CProgram, InitializerValue } from "../src/frontend/ast.ts";
import type { Preprocessor } from "../src/frontend/preprocessor.ts";
import { childNodes } from "../src/frontend/walk.ts";

// Finds the source line that an assembler or linker complaint is about: the
// compiler gives those by name or as generated assembler, not by line.

// The source with comments and strings blanked, so the lines stay in place.
const code = (source: string): string =>
  source.replace(/\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, (s) => s.replace(/[^\n]/g, " "));

// The first line with this identifier, 1-based.
export function lineOfName(source: string, name: string): number | null {
  const word = new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`);
  const i = code(source).split("\n").findIndex((s) => word.test(s));
  return i < 0 ? null : i + 1;
}

// The line of an asm block that became this line of the generated assembler.
export function lineOfAsm(source: string, asm: string): number | null {
  const squeeze = (s: string) => s.replace(/(;|\/\/).*/, "").replace(/\s+/g, "").toLowerCase();
  const wanted = squeeze(asm);
  if (!wanted) return null;
  const i = source.split("\n").findIndex((s) => squeeze(s.replace(/^.*\b(?:__)?asm\b[^{(]*[{(]/, "").replace(/[})]\s*;?\s*$/, "")) === wanted);
  return i < 0 ? null : i + 1;
}

// A line inside the text: an unexpected end is on the last line with anything on it.
export function clampLine(source: string, line: number): number {
  const last = source.trimEnd().split("\n").length;
  return Math.min(Math.max(line, 1), last);
}

// The first use of a name that has no declaration in scope.
function lineOfUndeclared(program: CProgram, file: string, name: string): number | null {
  let line: number | null = null;
  const visit = (n: CNode): void => {
    if (n.kind === "var" && n.name === name && n.resolved === null && n.pos.file === file) line = Math.min(line ?? Infinity, n.pos.line);
    childNodes(n).forEach(visit);
  };
  const visitInitializer = (init: InitializerValue): void => {
    if (init.kind === "expr") visit(init.expr);
    else init.items.forEach(visitInitializer);
  };
  for (const f of program.functions) if (f.body) visit(f.body);
  for (const g of program.globals) if (g.initializer) visitInitializer(g.initializer);
  return line;
}

// The line of the program to mark for an error of the assembler pass, which is
// where a name that is not defined shows up.
export function assemblerErrorLine(source: string, file: string, program: CProgram, e: unknown): number | null {
  if (!(e instanceof AsmError)) return null;
  const name = /^unknown symbol: (\w+)$/.exec(e.message)?.[1];
  return lineOfAsm(source, e.source)
    ?? (name ? lineOfUndeclared(program, file, name) ?? lineOfName(source, name) : null);
}

// The line of the program to mark for an error of the compiler. An error in the
// text of a macro is marked where the program calls the macro.
export function compilerErrorLine(source: string, file: string, pp: Preprocessor, e: unknown): number | null {
  const at = e as { fileName?: string; line?: number };
  if (at.fileName === undefined || at.line === undefined) return null;
  return clampLine(source, at.fileName === file ? at.line : pp.fileLine ?? Infinity);
}
