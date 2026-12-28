// AST traversal shared by the CLI's __link resolution, the embedded-runtime
// linker and the codegen.

import type { CNode, CProgram, CVariable, InitializerValue } from "./ast.ts";

export function childNodes(n: CNode): CNode[] {
  switch (n.kind) {
    case "block": return [...n.stmts];
    case "if": return n.else ? [n.cond, n.then, n.else] : [n.cond, n.then];
    case "while": return [n.cond, n.body];
    case "do": return [n.body, n.cond];
    case "for": return [n.init, n.cond, n.step, n.body].filter((x): x is CNode => x !== null);
    case "return": return n.value ? [n.value] : [];
    case "assign": case "compound": return [n.target, n.value];
    case "init": return initializerExprs(n.value);
    case "unary": return [n.arg];
    case "cast": return [n.arg];
    case "binary": return [n.lhs, n.rhs];
    case "ternary": return [n.cond, n.then, n.else];
    case "call": return [n.target, ...n.args];
    case "member": return [n.object];
    case "switch": return [n.expr, n.body];
    case "case": return [n.value];
    case "load": return [n.target];
    case "pushPop": return [...n.regs, n.body];
    default: return [];
  }
}

// Whether nothing uses the value of `child`, a child node of `n`; `unused` says
// the same about `n` itself.
export function valueIsUnused(n: CNode, child: CNode, unused: boolean): boolean {
  switch (n.kind) {
    case "block": return true;
    case "if": case "while": case "do": return child !== n.cond;
    case "for": return child !== n.cond;
    case "switch": return child !== n.expr;
    case "pushPop": return child === n.body;
    case "binary": return n.op === "comma" && (child === n.lhs || unused);
    case "ternary": return child !== n.cond && unused;
    case "cast": return unused || (n.type.kind === "base" && n.type.base === "void");
    default: return false;
  }
}

export function initializerExprs(init: InitializerValue): CNode[] {
  return init.kind === "expr" ? [init.expr] : init.items.flatMap(initializerExprs);
}

export function someNode(n: CNode, predicate: (n: CNode) => boolean): boolean {
  return predicate(n) || childNodes(n).some((c) => someNode(c, predicate));
}

// Every name a program refers to: called functions, functions whose address is
// taken, and variables — in bodies as well as in global initializers.
export function collectReferencedNames(program: Pick<CProgram, "functions" | "globals">): Set<string> {
  const names = new Set<string>();
  const visit = (n: CNode): void => {
    if (n.kind === "var") names.add(n.name);
    childNodes(n).forEach(visit);
  };
  for (const f of program.functions) if (f.body) visit(f.body);
  for (const g of program.globals) if (g.initializer) initializerExprs(g.initializer).forEach(visit);
  return names;
}

export function isExternDeclaration(v: CVariable): boolean {
  return v.storage === "extern" && v.initializer === null;
}
