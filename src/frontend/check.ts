// Errors for valid C that the compiler would otherwise translate into a
// program with wrong results, and warnings where that is only possible.

import type { CFunction, CNode, CProgram, SrcPos } from "./ast.ts";
import { ParserError } from "./lex.ts";
import { exprType } from "./types.ts";
import { childNodes, initializerExprs } from "./walk.ts";

type Call = Extract<CNode, { kind: "call" }>;

// Returns the warnings.
export function checkProgram(program: CProgram): string[] {
  const defined = program.functions.filter((f) => f.body !== null);
  for (const f of defined) checkStructParameters(f);
  checkUndeclaredFunctions(program);
  checkRecursion(defined);
  return pointerRecursion(defined, addressTakenFunctions(program));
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

// A function used before its declaration would be read as an int variable.
// Calls and `&function` do not depend on the type.
function checkUndeclaredFunctions(program: CProgram): void {
  const names = new Set(program.functions.map(({ name }) => name));
  const visit = (n: CNode): void => {
    if (n.kind === "var" && n.resolved === null && names.has(n.name)) {
      fail(n.pos, `function '${n.name}' is used as a pointer before it is declared`);
    }
    if (n.kind === "call" && calledName(n) !== null) n.args.forEach(visit);
    else if (n.kind !== "unary" || n.op !== "addr" || n.arg.kind !== "var") childNodes(n).forEach(visit);
  };
  for (const f of program.functions) if (f.body) visit(f.body);
  for (const g of program.globals) if (g.initializer) initializerExprs(g.initializer).forEach(visit);
}

// The frame of a __global function is static, so a call that comes back to the
// function while it is running overwrites its parameters and locals.
function checkRecursion(functions: readonly CFunction[]): void {
  const calls = new Map(functions.map((f) => [f.name, directCalls(f)]));
  for (const f of functions.filter(hasStaticFrame)) {
    const cycle = findCycle(f.name, calls);
    if (cycle === null) continue;
    const path = [f.name, ...cycle.map(({ name }) => name)].join(" -> ");
    fail(cycle[0]!.pos, `recursion in __global function '${f.name}' (${path}), declare it __stack or compile with -S`);
  }
}

// The same for calls through pointers. Such a call may reach any function whose
// address is taken and that has as many parameters, so this can only warn.
function pointerRecursion(functions: readonly CFunction[], targets: readonly CFunction[]): string[] {
  const calls = new Map(functions.map((f) => [f.name, callsIn(f.body!).flatMap((call): DirectCall[] => {
    const name = calledName(call);
    if (name !== null) return [{ name, pos: call.pos }];
    return targets.filter((t) => t.params.length === call.args.length).map((t) => ({ name: t.name, pos: call.pos }));
  })]));
  return functions.filter(hasStaticFrame).flatMap((f) => {
    const cycle = findCycle(f.name, calls);
    if (cycle === null) return [];
    const { file, line, column } = cycle[0]!.pos;
    const path = [f.name, ...cycle.map(({ name }) => name)].join(" -> ");
    return [`${file}:${line}:${column}: __global function '${f.name}' may be called through a pointer while it is running (${path}), declare it __stack if so`];
  });
}

function hasStaticFrame(f: CFunction): boolean {
  return f.storage === "global" && f.params.length + f.locals.length > 0;
}

// Defined functions that the program uses other than by calling them.
export function addressTakenFunctions(program: CProgram): CFunction[] {
  const names = new Set<string>();
  const visit = (n: CNode): void => {
    if (n.kind === "var" && (n.resolved === null || n.resolved.type.kind === "function")) names.add(n.name);
    if (n.kind === "call" && calledName(n) !== null) n.args.forEach(visit);
    else childNodes(n).forEach(visit);
  };
  for (const f of program.functions) if (f.body) visit(f.body);
  for (const g of program.globals) if (g.initializer) initializerExprs(g.initializer).forEach(visit);
  return program.functions.filter((f) => f.body !== null && names.has(f.name));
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
