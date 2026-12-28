// Reads the format strings of printf and sprintf calls: which parts of printf
// the program needs, and what is wrong with the calls.

import type { CNode, CProgram } from "../frontend/ast.ts";
import { calledName } from "../frontend/check.ts";
import { exprType, isWideType, sizeOf } from "../frontend/types.ts";
import { childNodes, initializerExprs, valueIsUnused } from "../frontend/walk.ts";
import { PRINTF_FEATURES, type PrintfFeature } from "./printf.ts";

// Position of the format among the arguments.
const FORMAT_INDEX: Readonly<Record<string, number>> = { printf: 0, sprintf: 1 };

export type PrintfUse = { readonly features: ReadonlySet<PrintfFeature>; readonly warnings: readonly string[] };

// `builtin`: those of printf and sprintf that the program does not define.
export function printfUse(program: CProgram, builtin: ReadonlySet<string>): PrintfUse {
  const features = new Set<PrintfFeature>();
  const warnings: string[] = [];

  const visitCall = (name: string, call: Extract<CNode, { kind: "call" }>): void => {
    const index = FORMAT_INDEX[name]!;
    const format = call.args[index];
    const texts = format ? literals(format) : null;
    if (texts === null) {
      // The format is known only when the program runs.
      PRINTF_FEATURES.filter((f) => f !== "RESULT").forEach((f) => features.add(f));
      return;
    }
    for (const text of texts) {
      const specs = parseFormat(text);
      for (const spec of specs) spec.features?.forEach((f) => features.add(f));
      const problem = findProblem(specs, call.args.slice(index + 1));
      if (problem) warnings.push(`${call.pos.file}:${call.pos.line}:${call.pos.column}: ${name}: ${problem}`);
    }
  };
  const visit = (n: CNode, unused = false): void => {
    if (n.kind === "var" && builtin.has(n.name) && n.name in FORMAT_INDEX) PRINTF_FEATURES.forEach((f) => features.add(f)); // called by pointer
    const name = n.kind === "call" ? calledName(n) : null;
    if (n.kind !== "call" || name === null || !builtin.has(name) || !(name in FORMAT_INDEX)) {
      for (const child of childNodes(n)) visit(child, valueIsUnused(n, child, unused));
      return;
    }
    if (name === "printf" && !unused) features.add("RESULT");
    visitCall(name, n);
    for (const arg of n.args) visit(arg);
  };
  for (const f of program.functions) if (f.body) visit(f.body, true);
  for (const g of program.globals) if (g.initializer) for (const e of initializerExprs(g.initializer)) visit(e);
  return { features, warnings };
}

// The strings that an expression may be, or null if that is not known.
function literals(n: CNode): string[] | null {
  if (n.kind === "const") return typeof n.value === "string" ? [n.value] : null;
  if (n.kind === "cast") return literals(n.arg);
  if (n.kind !== "ternary") return null;
  const then = literals(n.then);
  const otherwise = literals(n.else);
  return then && otherwise && [...then, ...otherwise];
}

// `features` is null for what printf does not support.
type Spec = { readonly text: string; readonly long: boolean; readonly features: readonly PrintfFeature[] | null };

function parseFormat(format: string): Spec[] {
  const specs: Spec[] = [];
  for (const [text, flags, width, modifier, letter] of format.matchAll(/%([-+ #0]*)([\d.*]*)([hlLqjzt]*)([^]?)/g)) {
    if (text === "%%") continue;
    const long = modifier === "l";
    const supported = /^[-0]*$/.test(flags!) && /^\d*$/.test(width!) &&
      (modifier === "" ? /^[diuxXsc]$/ : /^l[diuxX]$/).test(modifier + letter!);
    const features: PrintfFeature[] = [];
    if (letter === "i") features.push("I");
    if (letter === "u" && !long) features.push("UNSIGNED");
    if (letter === "x" || letter === "X") features.push("HEX");
    if (long) features.push("LONG");
    if (flags || width) features.push("WIDTH");
    specs.push({ text, long, features: supported ? features : null });
  }
  return specs;
}

function findProblem(specs: readonly Spec[], args: readonly CNode[]): string | null {
  // printf does not take an argument for what it does not support, so nothing
  // can be said about the rest.
  const unsupported = specs.find(({ features }) => features === null);
  if (unsupported) return `'${unsupported.text}' is not supported and is printed as it is`;
  if (specs.length !== args.length) {
    return `the format takes ${specs.length} argument${specs.length === 1 ? "" : "s"}, but ${args.length} given`;
  }
  for (const [i, { text, long }] of specs.entries()) {
    const type = exprType(args[i]!);
    const size = isWideType(type) ? sizeOf(type) : 2;
    if (size !== (long ? 4 : 2)) return `'${text}' takes ${long ? 4 : 2} bytes, but argument ${i + 1} has ${size}`;
  }
  return null;
}
