// Errors for valid C that the compiler would otherwise translate into a
// program with wrong results.

import type { CFunction, CNode, CProgram, SrcPos } from "./ast.ts";
import { ParserError } from "./lex.ts";
import { exprType } from "./types.ts";
import { childNodes } from "./walk.ts";

type Call = Extract<CNode, { kind: "call" }>;

export function checkProgram(program: CProgram): void {
  const defined = program.functions.filter((f) => f.body !== null);
  for (const f of defined) checkStructParameters(f);
  checkRecursion(defined);
}

function checkStructParameters(f: CFunction): void {
  for (const p of f.params) {
    if (p.type.kind === "struct") fail(p.pos, `struct parameter '${p.name}' by value is not supported, pass a pointer`);
  }
  for (const { args } of callsIn(f.body!)) {
    for (const arg of args) {
      if (exprType(arg).kind === "struct") fail(arg.pos, "struct argument by value is not supported, pass a pointer");
    }
  }
}

// The frame of a __global function is static, so a call that comes back to the
// function while it is running overwrites its parameters and locals. Calls
// through pointers are not seen here.
function checkRecursion(functions: readonly CFunction[]): void {
  const calls = new Map(functions.map((f) => [f.name, directCalls(f)]));
  for (const f of functions) {
    if (f.storage !== "global" || f.params.length + f.locals.length === 0) continue;
    const cycle = findCycle(f.name, calls);
    if (cycle === null) continue;
    const path = [f.name, ...cycle.map(({ name }) => name)].join(" -> ");
    fail(cycle[0]!.pos, `recursion in __global function '${f.name}' (${path}), declare it __stack or compile with -S`);
  }
}

type DirectCall = { readonly name: string; readonly pos: SrcPos };

// The shortest chain of calls that leads from a function back to it.
function findCycle(start: string, calls: ReadonlyMap<string, readonly DirectCall[]>): DirectCall[] | null {
  const seen = new Set<string>();
  const queue: DirectCall[][] = [[]];
  for (const path of queue) {
    for (const call of calls.get(path.at(-1)?.name ?? start) ?? []) {
      if (call.name === start) return [...path, call];
      if (seen.has(call.name)) continue;
      seen.add(call.name);
      queue.push([...path, call]);
    }
  }
  return null;
}

function directCalls(f: CFunction): DirectCall[] {
  return callsIn(f.body!).flatMap((call) => {
    const name = calledName(call);
    return name === null ? [] : [{ name, pos: call.pos }];
  });
}

// The function that a call names; null for a call through a pointer. f(),
// (*f)() and (&f)() are the same call.
export function calledName(call: Call): string | null {
  let target = call.target;
  while (target.kind === "unary" && (target.op === "deref" || target.op === "addr")) target = target.arg;
  if (target.kind !== "var") return null;
  return target.resolved === null || target.resolved.type.kind === "function" ? target.name : null;
}

function callsIn(n: CNode): Call[] {
  const inner = childNodes(n).flatMap(callsIn);
  return n.kind === "call" ? [n, ...inner] : inner;
}

function fail(pos: SrcPos, message: string): never {
  throw new ParserError(message, pos.file, pos.line, pos.column);
}
