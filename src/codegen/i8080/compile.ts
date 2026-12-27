import type { CFunction, CNode, CProgram, CType, CVariable, InitializerValue, StructField } from "../../frontend/ast.ts";
import { initializerLeaves, type InitializerLeaf } from "../../frontend/initializer.ts";
import {
  INT, calledFunctionType, exprType, findField, foldConst, isByteType, isUnsignedType, memberStruct, pointee, sizeOf,
} from "../../frontend/types.ts";
import { collectReferencedNames, isExternDeclaration, someNode } from "../../frontend/walk.ts";
import { linkBuiltins } from "../../runtime/link.ts";

export type CompileResult = {
  readonly asm: string;
  readonly warnings: readonly string[];
};

// The system a program runs on: it decides where the built-in putchar / puts
// print and where a return from main goes.
export type Target = "cpm" | "rk86";

export function compileProgram(
  p: CProgram, options: { org?: number; target?: Target } = {},
): CompileResult {
  p = linkBuiltins(p);
  const out = new Emitter();
  const warnings: string[] = [];
  const org = options.org ?? 0x0100;
  const rk86 = options.target === "rk86";

  out.directive(`ORG ${toHex(org)}`);
  out.blank();

  const hasMain = p.functions.some((f) => f.name === "main" && f.body !== null);
  if (hasMain) {
    if (rk86) {
      // Programs are entered without a return address on the stack.
      out.instruction("CALL", "main");
      out.instruction("JMP", "0F86Ch");
    } else {
      out.instruction("JMP", "main");
    }
    out.blank();
  }

  for (const f of p.functions) out.recordFunction(f);
  for (const g of p.globals) out.declareGlobal(g);

  const userFuncNames = new Set(p.functions.filter((f) => f.body !== null).map((f) => f.name));
  for (const f of p.functions) {
    if (f.body === null) continue;
    compileFunction(out, f, warnings);
    out.blank();
  }

  for (const name of collectReferencedNames({ functions: [], globals: p.globals })) out.noteReference(name);
  const helpers = rk86 ? { ...RUNTIME_HELPERS, ...RK86_CONSOLE_HELPERS } : RUNTIME_HELPERS;
  out.emitRuntimeHelpers(userFuncNames, helpers);
  out.emitStaticStack();
  out.emitGlobalsStorage(warnings);
  out.directive("END");
  return { asm: out.render(), warnings };
}

function compileFunction(out: Emitter, f: CFunction, warnings: string[]): void {
  out.beginFunction(f);
  out.label(asmSymbol(f.name));

  // Prologue: save the "last int param in HL" into its static-stack slot so that
  // subsequent uses can load it via LHLD.
  const lastParam = findLastIntParam(f);
  if (lastParam !== null) {
    out.instruction("SHLD", paramAddr(f.name, lastParam));
  }

  compileNode(out, f.body!, warnings);
  if (!out.lastWasReturn()) out.instruction("RET");
  out.endFunction();
}

function findLastIntParam(f: CFunction): number | null {
  for (let i = f.params.length - 1; i >= 0; i--) {
    if (isIntLike(f.params[i]!.type)) return i + 1; // 1-based
  }
  return null;
}

function paramAddr(func: string, n: number): string { return `__a_${n}_${func.toLowerCase()}`; }
function frameAddr(func: string): string { return `__s_${func.toLowerCase()}`; }

// HIGH and LOW are operators of asm8080, in any case, and cannot be labels.
function asmSymbol(name: string): string { return /^(high|low)$/i.test(name) ? `__n_${name}` : name; }

function compileNode(out: Emitter, n: CNode, warnings: string[]): void {
  switch (n.kind) {
    case "block":
      for (const s of n.stmts) compileNode(out, s, warnings);
      return;
    case "return":
      if (n.value !== null) {
        compileExpression(out, n.value, warnings);
        convertHL(out, exprType(n.value), out.currentReturnType());
      }
      out.instruction("RET");
      return;
    case "asm":
      out.raw(indentAsmBlock(n.text));
      return;
    case "assign":
    case "compound":
      compileAssign(out, n, false, warnings);
      return;
    case "init":
      compileLocalInit(out, n.variable, n.value, warnings);
      return;
    case "if": {
      compileExpression(out, n.cond, warnings);
      const elseLabel = out.freshLabel("else");
      const endLabel = out.freshLabel("endif");
      out.instruction("MOV", "A,H");
      out.instruction("ORA", "L");
      out.instruction("JZ", n.else ? elseLabel : endLabel);
      compileNode(out, n.then, warnings);
      if (n.else) {
        out.instruction("JMP", endLabel);
        out.label(elseLabel);
        compileNode(out, n.else, warnings);
      }
      out.label(endLabel);
      return;
    }
    case "while": {
      const loopLabel = out.freshLabel("while");
      const endLabel = out.freshLabel("endwhile");
      out.beginLoop(loopLabel, endLabel);
      out.label(loopLabel);
      compileExpression(out, n.cond, warnings);
      out.instruction("MOV", "A,H");
      out.instruction("ORA", "L");
      out.instruction("JZ", endLabel);
      compileNode(out, n.body, warnings);
      out.instruction("JMP", loopLabel);
      out.label(endLabel);
      out.endLoop();
      return;
    }
    case "do": {
      const loopLabel = out.freshLabel("do");
      const contLabel = out.freshLabel("docont");
      const endLabel = out.freshLabel("enddo");
      out.beginLoop(contLabel, endLabel);
      out.label(loopLabel);
      compileNode(out, n.body, warnings);
      out.label(contLabel);
      compileExpression(out, n.cond, warnings);
      out.instruction("MOV", "A,H");
      out.instruction("ORA", "L");
      out.instruction("JNZ", loopLabel);
      out.label(endLabel);
      out.endLoop();
      return;
    }
    case "for": {
      const loopLabel = out.freshLabel("for");
      const contLabel = out.freshLabel("forcont");
      const endLabel = out.freshLabel("endfor");
      if (n.init) compileNode(out, n.init, warnings);
      out.beginLoop(contLabel, endLabel);
      out.label(loopLabel);
      if (n.cond) {
        compileExpression(out, n.cond, warnings);
        out.instruction("MOV", "A,H");
        out.instruction("ORA", "L");
        out.instruction("JZ", endLabel);
      }
      compileNode(out, n.body, warnings);
      out.label(contLabel);
      if (n.step) compileNode(out, n.step, warnings);
      out.instruction("JMP", loopLabel);
      out.label(endLabel);
      out.endLoop();
      return;
    }
    case "break": {
      const l = out.currentLoopEnd();
      if (l === null) { warnings.push("break outside loop"); return; }
      out.instruction("JMP", l);
      return;
    }
    case "continue": {
      const l = out.currentLoopCont();
      if (l === null) { warnings.push("continue outside loop"); return; }
      out.instruction("JMP", l);
      return;
    }
    case "switch":
      compileSwitch(out, n, warnings);
      return;
    case "label":
      out.label(`.Lu_${n.name}`);
      return;
    case "goto":
      out.instruction("JMP", `.Lu_${n.label}`);
      return;
    case "case":
    case "default":
      // Handled inside compileSwitch's body walk; bare cases outside of
      // a switch are a C error.
      warnings.push(`${n.kind} outside of a switch`);
      return;
    default:
      if (isExpressionKind(n.kind)) { compileExpression(out, n, warnings); return; }
      warnings.push(`unhandled statement kind '${n.kind}'`);
      return;
  }
}

function formatOperands(operands: string): string {
  // Add a space after every comma that doesn't already have one, so operand
  // pairs read as `H, msg` instead of `H,msg`. Runs only over the operand
  // portion of codegen-emitted instructions, so commas inside user-written
  // inline-asm (emitted via out.raw) are left alone.
  return operands.replace(/,\s*/g, ", ");
}

function indentAsmBlock(text: string): string {
  // Inline-asm bodies come through verbatim — prepend 4 spaces to each
  // non-blank line so they align with the rest of the emitted asm.
  // Labels (bareword ending in `:`) stay flush-left to match the codegen's
  // own label placement.
  return text
    .split("\n")
    .map((line) => {
      const trimmed = line.trimStart();
      if (trimmed === "") return "";
      if (/^[A-Za-z_.][A-Za-z_.0-9]*:\s*$/.test(trimmed)) return trimmed;
      return "    " + trimmed;
    })
    .join("\n");
}

function isExpressionKind(k: CNode["kind"]): boolean {
  return (
    k === "const" || k === "var" || k === "binary" || k === "unary" ||
    k === "call" || k === "load" || k === "assign" || k === "compound" || k === "member" ||
    k === "ternary" || k === "cast"
  );
}

function compileExpression(out: Emitter, n: CNode, warnings: string[]): void {
  // Leaves the 16-bit result in HL.
  const folded = foldConst(n);
  if (folded !== null) {
    out.instruction("LXI", `H,${toWord(folded)}`);
    return;
  }
  switch (n.kind) {
    case "const":
      if (typeof n.value === "string") out.instruction("LXI", `H,${out.internString(n.value)}`);
      return;
    case "var": {
      const addr = variableAddress(out, n.name, n.resolved);
      const type = exprType(n);
      // Arrays and functions decay to pointers: load the address, not the contents.
      if (type.kind === "array" || type.kind === "function") {
        out.instruction("LXI", `H,${addr}`);
        return;
      }
      if (isByteType(type)) {
        out.instruction("LDA", addr);
        extendA(out, type);
        return;
      }
      out.instruction("LHLD", addr);
      return;
    }
    case "binary":
      if (n.op === "logand" || n.op === "logor") {
        compileShortCircuit(out, n.op, n.lhs, n.rhs, warnings);
        return;
      }
      compileBinary(out, n.op, n.lhs, n.rhs, warnings);
      return;
    case "unary":
      compileUnary(out, n.op, n.arg, warnings);
      return;
    case "cast":
      compileExpression(out, n.arg, warnings);
      convertHL(out, exprType(n.arg), n.type);
      return;
    case "call":
      compileCall(out, n, warnings);
      return;
    case "member":
      compileMemberRead(out, n, warnings);
      return;
    case "ternary": {
      const elseLabel = out.freshLabel("telse");
      const endLabel = out.freshLabel("tend");
      compileExpression(out, n.cond, warnings);
      out.instruction("MOV", "A,H"); out.instruction("ORA", "L");
      out.instruction("JZ", elseLabel);
      compileExpression(out, n.then, warnings);
      out.instruction("JMP", endLabel);
      out.label(elseLabel);
      compileExpression(out, n.else, warnings);
      out.label(endLabel);
      return;
    }
    case "assign":
    case "compound":
      compileAssign(out, n, true, warnings);
      return;
    default:
      warnings.push(`unhandled expression kind '${n.kind}'`);
      out.instruction("LXI", "H,0");
      return;
  }
}

// `used`: whether HL must hold the value of the assignment afterwards.
function compileAssign(
  out: Emitter, n: Extract<CNode, { kind: "assign" | "compound" }>, used: boolean, warnings: string[],
): void {
  const { target } = n;
  const type = exprType(target);
  const value: CNode = n.kind === "assign"
    ? n.value
    : { kind: "binary", pos: n.pos, op: n.op, lhs: target, rhs: n.value };
  // Struct-by-value: copy all bytes from source lvalue to target lvalue.
  const structSize = assignedStructSize(target, value);
  if (structSize !== null) {
    compileStructCopy(out, target, value, structSize, warnings);
    return;
  }

  if (target.kind === "var") {
    compileExpression(out, value, warnings);
    storeAt(out, variableAddress(out, target.name, target.resolved), type);
    if (used) convertHL(out, exprType(value), type);
    return;
  }

  if (target.kind !== "member" && !(target.kind === "unary" && target.op === "deref")) {
    warnings.push(`unsupported assignment target: ${target.kind}`);
    return;
  }
  // The address is computed once: a[f()] += 1 calls f a single time.
  compileAddrOf(out, target, warnings);
  out.instruction("PUSH", "H");
  if (n.kind === "compound") {
    loadFromHL(out, type);
    compileOperation(out, n.op, target, n.value, warnings);
  } else {
    compileExpression(out, value, warnings);
  }
  out.instruction("POP", "D");
  out.instruction("XCHG"); // HL = address, DE = value
  out.instruction("MOV", "M,E");
  if (!isByteType(type)) {
    out.instruction("INX", "H");
    out.instruction("MOV", "M,D");
  }
  if (used) {
    out.instruction("XCHG");
    convertHL(out, exprType(value), type);
  }
}

function storeAt(out: Emitter, addr: string, type: CType): void {
  if (isByteType(type)) {
    out.instruction("MOV", "A,L");
    out.instruction("STA", addr);
  } else {
    out.instruction("SHLD", addr);
  }
}

// Load the value of type `type` that HL points at. Arrays, structs and
// functions stand for their address.
function loadFromHL(out: Emitter, type: CType): void {
  if (type.kind === "array" || type.kind === "struct" || type.kind === "function") return;
  if (isByteType(type)) {
    out.instruction("MOV", "A,M");
    extendA(out, type);
    return;
  }
  out.instruction("MOV", "E,M");
  out.instruction("INX", "H");
  out.instruction("MOV", "D,M");
  out.instruction("XCHG");
}

function compileBinary(
  out: Emitter,
  op: string,
  lhs: CNode,
  rhs: CNode,
  warnings: string[],
): void {
  if (op === "comma") {
    compileExpression(out, lhs, warnings);
    compileExpression(out, rhs, warnings);
    return;
  }
  // Keep the pointer on the left, so `1 + p` scales like `p + 1`.
  if (op === "add" && !pointee(exprType(lhs)) && pointee(exprType(rhs))) [lhs, rhs] = [rhs, lhs];
  compileExpression(out, lhs, warnings);
  compileOperation(out, op, lhs, rhs, warnings);
}

// Apply `op` with the value of LHS already in HL: push it, compute RHS→HL,
// pop DE, op (HL op= DE with LHS in DE).
function compileOperation(out: Emitter, op: string, lhs: CNode, rhs: CNode, warnings: string[]): void {
  const elementSize = sizeOf(pointee(exprType(lhs)) ?? { kind: "base", base: "void" });
  const isPointerDifference = op === "sub" && pointee(exprType(rhs)) !== null;

  out.instruction("PUSH", "H");
  compileExpression(out, rhs, warnings);
  if ((op === "add" || op === "sub") && elementSize > 1 && !isPointerDifference) scaleHL(out, elementSize);
  out.instruction("POP", "D");
  const signed = !isUnsignedOperand(lhs) && !isUnsignedOperand(rhs);
  switch (op) {
    case "add": out.instruction("DAD", "D"); return;
    case "sub": {
      // HL = DE - HL: A = -HL + 1, then DAD D
      out.instruction("MOV", "A,H"); out.instruction("CMA"); out.instruction("MOV", "H,A");
      out.instruction("MOV", "A,L"); out.instruction("CMA"); out.instruction("MOV", "L,A");
      out.instruction("INX", "H");
      out.instruction("DAD", "D");
      if (isPointerDifference && elementSize > 1) {
        out.instruction("LXI", `D,${elementSize}`);
        callHelper(out, "__o_div_i16");
      }
      return;
    }
    case "mul":
      callHelper(out, "__o_mul_u16");
      return;
    case "div":
    case "mod":
      // Need dividend in HL, divisor in DE; currently DE=LHS, HL=RHS → XCHG to swap.
      out.instruction("XCHG");
      callHelper(out, signed ? "__o_div_i16" : "__o_div_u16");
      if (op === "mod") out.instruction("XCHG"); // remainder is in DE, move to HL
      return;
    case "shl":
      // HL = DE << HL (only low byte of HL matters for shift amount).
      callHelper(out, "__o_shl_u16");
      return;
    case "shr":
      // The shift count does not affect signedness.
      callHelper(out, isUnsignedOperand(lhs) ? "__o_shr_u16" : "__o_shr_i16");
      return;
    case "eq": case "ne": case "lt": case "le": case "gt": case "ge":
      compileCompare(out, op, signed);
      return;
    case "and": case "or": case "xor":
      compileBitwise16(out, op);
      return;
    // logand/logor are handled before compileBinary via compileShortCircuit.
    default:
      warnings.push(`unhandled binary op '${op}'`);
      out.instruction("LXI", "H,0");
      return;
  }
}

function compileShortCircuit(out: Emitter, op: "logand" | "logor", lhs: CNode, rhs: CNode, warnings: string[]): void {
  const falseLabel = out.freshLabel(op === "logand" ? "land0" : "lor0");
  const trueLabel = out.freshLabel(op === "logand" ? "land1" : "lor1");
  const endLabel = out.freshLabel("lend");
  // Evaluate LHS.
  compileExpression(out, lhs, warnings);
  out.instruction("MOV", "A,H"); out.instruction("ORA", "L");
  if (op === "logand") {
    out.instruction("JZ", falseLabel); // if LHS == 0, result = 0
  } else {
    out.instruction("JNZ", trueLabel); // if LHS != 0, result = 1
  }
  // Evaluate RHS.
  compileExpression(out, rhs, warnings);
  out.instruction("MOV", "A,H"); out.instruction("ORA", "L");
  if (op === "logand") {
    out.instruction("JZ", falseLabel); // if RHS == 0, result = 0
    out.instruction("LXI", "H,1");
    out.instruction("JMP", endLabel);
    out.label(falseLabel);
    out.instruction("LXI", "H,0");
  } else {
    out.instruction("JNZ", trueLabel); // if RHS != 0, result = 1
    out.instruction("LXI", "H,0");
    out.instruction("JMP", endLabel);
    out.label(trueLabel);
    out.instruction("LXI", "H,1");
  }
  out.label(endLabel);
}

function compileCompare(out: Emitter, op: string, signed: boolean): void {
  // At this point DE = LHS, HL = RHS. We want HL = (DE op HL) ? 1 : 0.
  if (signed && op !== "eq" && op !== "ne") {
    // Flipping both sign bits turns a signed comparison into an unsigned one.
    out.instruction("LXI", "B,32768");
    out.instruction("DAD", "B"); out.instruction("XCHG");
    out.instruction("DAD", "B"); out.instruction("XCHG");
  }
  switch (op) {
    case "eq":
    case "ne": {
      // XOR low bytes, stash; XOR high bytes; OR → Z iff fully equal.
      out.instruction("MOV", "A,E"); out.instruction("XRA", "L");
      out.instruction("MOV", "L,A");
      out.instruction("MOV", "A,D"); out.instruction("XRA", "H");
      out.instruction("ORA", "L");
      setBoolFromFlag(out, op === "eq" ? "JZ" : "JNZ");
      return;
    }
    case "lt":
    case "ge": {
      // DE < HL ⇔ DE - HL borrows.
      out.instruction("MOV", "A,E"); out.instruction("SUB", "L");
      out.instruction("MOV", "A,D"); out.instruction("SBB", "H");
      setBoolFromFlag(out, op === "lt" ? "JC" : "JNC");
      return;
    }
    case "le":
    case "gt": {
      // DE > HL ⇔ HL < DE.
      out.instruction("MOV", "A,L"); out.instruction("SUB", "E");
      out.instruction("MOV", "A,H"); out.instruction("SBB", "D");
      setBoolFromFlag(out, op === "gt" ? "JC" : "JNC");
      return;
    }
  }
}

function setBoolFromFlag(out: Emitter, jumpWhenTrue: string): void {
  const t = out.freshLabel("cmpT");
  const e = out.freshLabel("cmpE");
  out.instruction(jumpWhenTrue, t);
  out.instruction("LXI", "H,0");
  out.instruction("JMP", e);
  out.label(t);
  out.instruction("LXI", "H,1");
  out.label(e);
}

function compileBitwise16(out: Emitter, op: "and" | "or" | "xor"): void {
  // HL op= DE (byte-wise)
  const byteOp = op === "and" ? "ANA" : op === "or" ? "ORA" : "XRA";
  out.instruction("MOV", "A,L"); out.instruction(byteOp, "E"); out.instruction("MOV", "L,A");
  out.instruction("MOV", "A,H"); out.instruction(byteOp, "D"); out.instruction("MOV", "H,A");
}

function compileUnary(out: Emitter, op: string, arg: CNode, warnings: string[]): void {
  if (op === "deref") { compileDeref(out, arg, warnings); return; }
  if (op === "addr") { compileAddrOf(out, arg, warnings); return; }
  if (op === "preinc" || op === "predec" || op === "postinc" || op === "postdec") {
    compileIncDec(out, op, arg, warnings);
    return;
  }
  compileExpression(out, arg, warnings);
  switch (op) {
    case "neg":
      out.instruction("MOV", "A,H"); out.instruction("CMA"); out.instruction("MOV", "H,A");
      out.instruction("MOV", "A,L"); out.instruction("CMA"); out.instruction("MOV", "L,A");
      out.instruction("INX", "H");
      return;
    case "bnot":
      out.instruction("MOV", "A,H"); out.instruction("CMA"); out.instruction("MOV", "H,A");
      out.instruction("MOV", "A,L"); out.instruction("CMA"); out.instruction("MOV", "L,A");
      return;
    case "not": {
      out.instruction("MOV", "A,H"); out.instruction("ORA", "L");
      const t = out.freshLabel("notT");
      const e = out.freshLabel("notE");
      out.instruction("JZ", t);
      out.instruction("LXI", "H,0");
      out.instruction("JMP", e);
      out.label(t);
      out.instruction("LXI", "H,1");
      out.label(e);
      return;
    }
    default:
      warnings.push(`unhandled unary op '${op}'`);
      out.instruction("LXI", "H,0");
      return;
  }
}

function computeMemberAddress(out: Emitter, n: Extract<CNode, { kind: "member" }>, warnings: string[]): StructField | null {
  // Leaves the member's address in HL. Returns the field definition (for size info) or null on error.
  const struct = memberStruct(n);
  const field = struct && findField(struct, n.field);
  if (!field) { warnings.push(`cannot resolve field '${n.field}'`); out.instruction("LXI", "H,0"); return null; }

  if (n.arrow) {
    // object is a pointer to struct; load the pointer value (HL).
    compileExpression(out, n.object, warnings);
  } else {
    // object is a struct value; get its address via &object.
    compileAddrOf(out, n.object, warnings);
  }
  if (field.offset > 0) {
    out.instruction("LXI", `D,${field.offset}`);
    out.instruction("DAD", "D");
  }
  return field;
}

function compileMemberRead(out: Emitter, n: Extract<CNode, { kind: "member" }>, warnings: string[]): void {
  const field = computeMemberAddress(out, n, warnings);
  if (field) loadFromHL(out, field.type);
}

function compileAddrOf(out: Emitter, n: CNode, warnings: string[]): void {
  if (n.kind === "var") {
    const addr = variableAddress(out, n.name, n.resolved);
    out.instruction("LXI", `H,${addr}`);
    return;
  }
  if (n.kind === "unary" && n.op === "deref") {
    compileExpression(out, n.arg, warnings); // the deref's arg already IS the address
    return;
  }
  if (n.kind === "member") {
    computeMemberAddress(out, n, warnings);
    return;
  }
  // Upstream accepts &(&function) as a no-op.
  if (n.kind === "unary" && n.op === "addr" && exprType(n.arg).kind === "function") {
    compileAddrOf(out, n.arg, warnings);
    return;
  }
  warnings.push(`cannot take address of ${n.kind}`);
  out.instruction("LXI", "H,0");
}

function assignedStructSize(target: CNode, value: CNode): number | null {
  const t = exprType(target);
  const v = exprType(value);
  if (t.kind !== "struct" || v.kind !== "struct" || t.size === 0) return null;
  // Tolerate differently-named struct types with matching size (rare) — C
  // disallows it but we don't track tag identity beyond size here.
  return t.size;
}

function compileStructCopy(
  out: Emitter, target: CNode, value: CNode, size: number, warnings: string[],
): void {
  // Compute src address → stash; compute dst address → XCHG; then byte-copy.
  compileAddrOf(out, value, warnings);
  out.instruction("PUSH", "H");
  compileAddrOf(out, target, warnings);
  out.instruction("XCHG");          // DE = dst
  out.instruction("POP", "H");      // HL = src
  copyBytes(out, size);
}

// Copy `size` bytes from (HL) to (DE); both step forward.
function copyBytes(out: Emitter, size: number): void {
  repeat(out, "scpy", size, () => {
    out.instruction("MOV", "A,M");
    out.instruction("STAX", "D");
    out.instruction("INX", "H");
    out.instruction("INX", "D");
  });
}

// Loop `count` times. The counter is B, or BC above 256.
function repeat(out: Emitter, label: string, count: number, body: () => void): void {
  const wide = count > 256;
  if (wide) out.instruction("LXI", `B,${count}`);
  else out.instruction("MVI", `B,${count & 0xff}`);
  const loop = out.freshLabel(label);
  out.label(loop);
  body();
  if (wide) {
    out.instruction("DCX", "B");
    out.instruction("MOV", "A,B");
    out.instruction("ORA", "C");
  } else {
    out.instruction("DCR", "B");
  }
  out.instruction("JNZ", loop);
}

// Local array or struct: copy the constant part from an image, clear the rest,
// then store the elements that have to be computed.
function compileLocalInit(out: Emitter, v: CVariable, init: InitializerValue, warnings: string[]): void {
  const size = sizeOf(v.type);
  const addr = variableAddress(out, v.name, v);
  const leaves = initializerLeaves(v.type, init);
  const isConstant = ({ expr }: InitializerLeaf): boolean =>
    foldConst(expr) !== null || (expr.kind === "const" && typeof expr.value === "string");
  const image = leaves.filter((leaf) => isConstant(leaf) && foldConst(leaf.expr) !== 0n);
  const last = image.at(-1);
  const copied = last ? last.offset + sizeOf(last.type) : 0;

  if (copied > 0) {
    out.instruction("LXI", `H,${out.internImage(image)}`);
    out.instruction("LXI", `D,${addr}`);
    copyBytes(out, copied);
  }
  if (size > copied) {
    out.instruction("LXI", `H,${addr}+${copied}`);
    repeat(out, "zero", size - copied, () => {
      out.instruction("MVI", "M,0");
      out.instruction("INX", "H");
    });
  }
  for (const leaf of leaves) {
    if (isConstant(leaf)) continue;
    const place = `${addr}+${leaf.offset}`;
    if (leaf.type.kind === "struct") {
      compileAddrOf(out, leaf.expr, warnings);
      out.instruction("LXI", `D,${place}`);
      copyBytes(out, leaf.type.size);
      continue;
    }
    compileExpression(out, leaf.expr, warnings);
    storeAt(out, place, leaf.type);
  }
}

function compileIncDec(out: Emitter, op: string, arg: CNode, warnings: string[]): void {
  const isPre = op === "preinc" || op === "predec";
  const isInc = op === "preinc" || op === "postinc";
  const type = exprType(arg);
  // ++/-- on a pointer scales by pointee size.
  const step = type.kind === "pointer" ? Math.max(sizeOf(type.to), 1) : 1;

  // For a var: load, mutate, store; result in HL.
  if (arg.kind === "var") {
    const addr = variableAddress(out, arg.name, arg.resolved);
    if (isByteType(type)) {
      out.instruction("LDA", addr);
      if (!isPre) extendA(out, type);
      if (!isPre && !isUnsignedType(type)) out.instruction("LDA", addr); // extendA used A
      out.instruction(isInc ? "INR" : "DCR", "A");
      out.instruction("STA", addr);
      if (isPre) extendA(out, type);
      return;
    }
    out.instruction("LHLD", addr);
    if (!isPre) out.instruction("PUSH", "H");
    for (let i = 0; i < step; i++) out.instruction(isInc ? "INX" : "DCX", "H");
    out.instruction("SHLD", addr);
    if (!isPre) out.instruction("POP", "H");
    return;
  }

  compileAddrOf(out, arg, warnings);
  // Load, mutate, store. Leave value in HL (old for post, new for pre).
  if (isByteType(type)) {
    out.instruction("MOV", "A,M");
    if (!isPre) out.instruction("PUSH", "PSW"); // save old value
    out.instruction(isInc ? "INR" : "DCR", "A");
    out.instruction("MOV", "M,A");
    if (!isPre) out.instruction("POP", "PSW"); // restore old
    extendA(out, type);
    return;
  }
  // Word: value is 16 bits at [addr, addr+1].
  out.instruction("MOV", "E,M");
  out.instruction("INX", "H");
  out.instruction("MOV", "D,M");
  if (!isPre) out.instruction("PUSH", "D"); // save old value
  for (let i = 0; i < step; i++) out.instruction(isInc ? "INX" : "DCX", "D");
  // Store back, high byte first: HL still points at it.
  out.instruction("MOV", "M,D");
  out.instruction("DCX", "H");
  out.instruction("MOV", "M,E");
  if (isPre) out.instruction("XCHG");
  else out.instruction("POP", "H");
}

function compileDeref(out: Emitter, arg: CNode, warnings: string[]): void {
  compileExpression(out, arg, warnings); // HL = address
  loadFromHL(out, pointee(exprType(arg)) ?? INT);
}

// Widen the byte in A to a 16-bit value in HL. Plain `char` is signed.
function extendA(out: Emitter, type: CType): void {
  out.instruction("MOV", "L,A");
  if (isUnsignedType(type)) {
    out.instruction("MVI", "H,0");
    return;
  }
  out.instruction("RAL");      // carry = sign
  out.instruction("SBB", "A"); // 0 or 0FFh
  out.instruction("MOV", "H,A");
}

// Narrow HL to a byte type. Conversions between wider types keep all 16 bits.
function convertHL(out: Emitter, from: CType, to: CType): void {
  if (!isByteType(to)) return;
  if (isByteType(from) && isUnsignedType(from) === isUnsignedType(to)) return;
  out.instruction("MOV", "A,L");
  extendA(out, to);
}

// Whether an operand makes a 16-bit operation unsigned. Constants above
// INT_MAX are typed `long` in C, but only 16 bits are computed here.
function isUnsignedOperand(n: CNode): boolean {
  const type = exprType(n);
  if (type.kind === "base" && sizeOf(type) < 2) return false; // promoted to int
  if (isUnsignedType(type)) return true;
  const value = foldConst(n);
  return value !== null && value > 0x7fffn;
}

function callHelper(out: Emitter, name: string): void {
  out.instruction("CALL", name);
  out.noteReference(name);
}

function scaleHL(out: Emitter, size: number): void {
  // Power-of-two: shift left.
  let log = 0;
  let s = size;
  while (s > 1 && (s & 1) === 0) { log++; s >>= 1; }
  if (s === 1) {
    for (let i = 0; i < log; i++) out.instruction("DAD", "H");
    return;
  }
  // Non-power-of-two: multiply by size.
  out.instruction("LXI", `D,${size}`);
  callHelper(out, "__o_mul_u16");
}

function compileSwitch(out: Emitter, n: Extract<CNode, { kind: "switch" }>, warnings: string[]): void {
  // Gather case values and default marker. Bodies can have any statements
  // interleaved with case/default markers.
  const stmts = n.body.kind === "block" ? n.body.stmts : [n.body];
  const cases: Array<{ value: bigint; label: string; idx: number }> = [];
  let defaultIdx = -1;
  let defaultLabel: string | null = null;
  for (let i = 0; i < stmts.length; i++) {
    const s = stmts[i]!;
    if (s.kind === "case") {
      const v = foldConst(s.value);
      if (v === null) { warnings.push(`non-constant case value`); continue; }
      cases.push({ value: v, label: out.freshLabel(`case`), idx: i });
    } else if (s.kind === "default") {
      defaultIdx = i;
      defaultLabel = out.freshLabel("default");
    }
  }
  const endLabel = out.freshLabel("endsw");

  // Dispatcher.
  compileExpression(out, n.expr, warnings);
  for (const c of cases) {
    // 16-bit compare: HL vs c.value.
    const lo = Number(c.value & 0xffn);
    const hi = Number((c.value >> 8n) & 0xffn);
    out.instruction("MOV", "A,L"); out.instruction("CPI", `${lo}`);
    const skip = out.freshLabel("swskip");
    out.instruction("JNZ", skip);
    out.instruction("MOV", "A,H"); out.instruction("CPI", `${hi}`);
    out.instruction("JZ", c.label);
    out.label(skip);
  }
  out.instruction("JMP", defaultLabel ?? endLabel);

  // Body emission with labels at case/default positions.
  out.beginLoop(endLabel, endLabel); // break exits the switch
  for (let i = 0; i < stmts.length; i++) {
    const s = stmts[i]!;
    if (s.kind === "case") {
      const c = cases.find((cc) => cc.idx === i);
      if (c) out.label(c.label);
      continue;
    }
    if (s.kind === "default") {
      if (defaultLabel) out.label(defaultLabel);
      continue;
    }
    compileNode(out, s, warnings);
  }
  out.endLoop();
  out.label(endLabel);
  void defaultIdx;
}

function compileCall(out: Emitter, n: Extract<CNode, { kind: "call" }>, warnings: string[]): void {
  // f(), (*f)() and (&f)() all call f directly.
  let target = n.target;
  while (target.kind === "unary" && (target.op === "deref" || target.op === "addr")) target = target.arg;
  if (target.kind !== "var" || (target.resolved !== null && target.resolved.type.kind !== "function")) {
    compileIndirectCall(out, n, warnings);
    return;
  }

  const name = target.name;
  out.noteReference(name);
  const callee = out.findFunction(name);

  // __stack: the callee's static frame is saved before the call (recursion
  // corrupts it otherwise) and restored after.
  const frame = callee?.storage === "stack" ? frameLayout(callee) : null;
  const savedWords = frame ? Array.from({ length: frame.size / 2 }, (_, i) => `${frameAddr(name)}+${i * 2}`) : [];
  for (const addr of savedWords) {
    out.instruction("LHLD", addr);
    out.instruction("PUSH", "H");
  }

  compileArguments(out, name, callee, n.args, warnings);
  out.instruction("CALL", asmSymbol(name));

  if (savedWords.length > 0) {
    out.instruction("XCHG"); // DE = retval
    for (const addr of savedWords.reverse()) {
      out.instruction("POP", "H");
      out.instruction("SHLD", addr);
    }
    out.instruction("XCHG"); // HL = retval
  }
}

// Evaluate the arguments and leave them where the callee expects them: the last
// declared one in HL, the others in their static slots.
function compileArguments(
  out: Emitter, name: string, callee: CFunction | undefined, args: readonly CNode[], warnings: string[],
): void {
  const declared = callee?.variadic ? callee.params.length : args.length;
  // Extra variadic args go into a contiguous global `__va_args` buffer (word per slot).
  const extras = args.slice(declared).map((arg, i) => ({ arg, slot: vaArgAddr(i) }));
  const fixed = args.slice(0, declared).map((arg, i) => ({ arg, slot: paramAddr(name, i + 1) }));
  const stored = [...extras, ...fixed.slice(0, -1)];
  const last = fixed.at(-1);

  // Slots are shared between calls, so evaluating a later argument may overwrite
  // one already stored (`add(1, add(2, 3))`) or read it (`gcd(b, a % b)` inside
  // gcd). In those cases keep the values on the CPU stack until all are ready.
  const later = [...stored.slice(1), ...(last ? [last] : [])];
  const conflicts = later.length > 0 && stored.length > 0 &&
    (out.isCurrentFunction(name) || later.some(({ arg }) => someNode(arg, (c) => c.kind === "call")));

  for (const { arg, slot } of stored) {
    compileExpression(out, arg, warnings);
    if (conflicts) out.instruction("PUSH", "H");
    else out.instruction("SHLD", slot);
  }
  if (last) compileExpression(out, last.arg, warnings);
  if (conflicts) {
    out.instruction("XCHG"); // DE = last argument
    for (const { slot } of stored.reverse()) {
      out.instruction("POP", "H");
      out.instruction("SHLD", slot);
    }
    out.instruction("XCHG");
  }
}

// Call through a pointer. The slots of all arguments but the last belong to a
// callee that is unknown here, so at most one argument (in HL) can be passed.
function compileIndirectCall(out: Emitter, n: Extract<CNode, { kind: "call" }>, warnings: string[]): void {
  if (calledFunctionType(n.target) === null) warnings.push("called object is not a function or function pointer");
  if (n.args.length > 1) {
    warnings.push("calls by pointer support at most one argument");
    out.instruction("LXI", "H,0");
    return;
  }
  compileExpression(out, n.target, warnings);
  const arg = n.args[0];
  if (arg) {
    out.instruction("PUSH", "H");
    compileExpression(out, arg, warnings);
    out.instruction("POP", "D");
  } else {
    out.instruction("XCHG");
  }
  callHelper(out, "__o_call_de");
}

function vaArgAddr(idx: number): string { return `__va_args+${idx * 2}`; }

function variableAddress(out: Emitter, name: string, v: CVariable | null): string {
  out.noteReference(name);
  // Unresolved names could be a global variable we'll emit storage for later.
  if (v === null || v.type.kind === "function") return asmSymbol(name);
  return out.findVariableStorage(name, v);
}

function isIntLike(t: CType): boolean {
  if (t.kind === "base") {
    return t.base === "int" || t.base === "uint" || t.base === "short" || t.base === "ushort" ||
      t.base === "char" || t.base === "schar" || t.base === "uchar" || t.base === "bool";
  }
  if (t.kind === "pointer") return true; // 16-bit
  return false;
}

function toHex(n: number): string { return `${n.toString(16).toUpperCase()}h`; }
// Constants keep their sign where it fits, wider ones are cut to 16 bits.
function toWord(n: bigint): string {
  return (n >= -0x8000n && n <= 0xffffn ? n : BigInt.asUintN(16, n)).toString();
}

// Offsets inside a function's static frame. Params are always 2 bytes
// (int/pointer) per c8080's calling convention, locals use their real size.
// __stack frames are padded, because callers save them as words.
function frameLayout(f: CFunction): { localOffsets: number[]; size: number } {
  let size = f.params.length * 2;
  const localOffsets = f.locals.map((l) => {
    const offset = size;
    size += Math.max(sizeOf(l.type), 1);
    return offset;
  });
  if (f.storage === "stack" && size % 2 !== 0) size++;
  return { localOffsets, size };
}

class Emitter {
  private readonly lines: string[] = [];
  private lastInstruction = "";
  private labelCounter = 0;
  private readonly loopStack: Array<{ cont: string; end: string }> = [];
  private readonly strings = new Map<string, string>();
  private currentFunction: CFunction | null = null;
  private readonly compiledFunctions: CFunction[] = [];
  private readonly globalVars = new Map<string, CVariable>();

  directive(text: string): void { this.lines.push(`    ${text}`); this.lastInstruction = ""; }
  directiveRaw(text: string): void { this.lines.push(`    ${text}`); this.lastInstruction = ""; }
  blank(): void { this.lines.push(""); }
  label(name: string): void { this.lines.push(`${name}:`); this.lastInstruction = ""; }
  instruction(op: string, operands?: string): void {
    const formatted = operands ? formatOperands(operands) : undefined;
    this.lines.push(formatted ? `    ${op.padEnd(6)}${formatted}` : `    ${op}`);
    this.lastInstruction = op.toUpperCase();
  }
  raw(text: string): void { this.lines.push(text); this.lastInstruction = ""; }
  lastWasReturn(): boolean { return this.lastInstruction === "RET"; }
  render(): string { return this.lines.join("\n") + "\n"; }

  freshLabel(prefix: string): string {
    this.labelCounter++;
    return `.L${prefix}${this.labelCounter}`;
  }

  beginLoop(cont: string, end: string): void { this.loopStack.push({ cont, end }); }
  endLoop(): void { this.loopStack.pop(); }
  currentLoopEnd(): string | null { return this.loopStack[this.loopStack.length - 1]?.end ?? null; }
  currentLoopCont(): string | null { return this.loopStack[this.loopStack.length - 1]?.cont ?? null; }

  beginFunction(f: CFunction): void {
    this.currentFunction = f;
    this.compiledFunctions.push(f);
  }
  endFunction(): void { this.currentFunction = null; }
  isCurrentFunction(name: string): boolean { return this.currentFunction?.name === name; }
  currentReturnType(): CType {
    const t = this.currentFunction!.type;
    return t.kind === "function" ? t.ret : t;
  }

  // Names used by the emitted code: runtime helpers, functions, variables.
  private readonly references = new Set<string>();
  noteReference(name: string): void { this.references.add(name); }

  private readonly declaredFunctions = new Map<string, CFunction>();
  recordFunction(f: CFunction): void {
    // Prefer declarations with a body; otherwise keep the first seen.
    const existing = this.declaredFunctions.get(f.name);
    if (!existing || (f.body !== null && existing.body === null)) {
      this.declaredFunctions.set(f.name, f);
    }
  }
  findFunction(name: string): CFunction | undefined { return this.declaredFunctions.get(name); }

  emitRuntimeHelpers(userDefined: ReadonlySet<string>, helpers: Readonly<Record<string, string>>): void {
    // Helpers can call other helpers; the set grows while it is iterated.
    for (const name of this.references) {
      if (userDefined.has(name)) continue;
      const helper = helpers[name];
      if (!helper) continue;
      for (const [, callee] of helper.matchAll(/CALL\s+(__o_\w+)/g)) this.noteReference(callee!);
      this.blank();
      this.raw(helper.trimEnd());
    }
  }

  findVariableStorage(name: string, v: CVariable): string {
    const f = this.currentFunction;
    if (f !== null) {
      // By identity: an inner block may declare another variable of this name.
      const paramIdx = f.params.indexOf(v);
      if (paramIdx >= 0) return paramAddr(f.name, paramIdx + 1);
      const localIdx = f.locals.indexOf(v);
      if (localIdx >= 0) return localAddr(f.name, localIdx);
    }
    if (!this.globalVars.has(name)) this.globalVars.set(name, v);
    return asmSymbol(name);
  }

  declareGlobal(v: CVariable): void {
    // An extern declaration never replaces the definition.
    if (this.globalVars.has(v.name) && isExternDeclaration(v)) return;
    this.globalVars.set(v.name, v);
  }

  internString(s: string): string {
    const existing = this.strings.get(s);
    if (existing !== undefined) return existing;
    const label = `__str${this.strings.size}`;
    this.strings.set(s, label);
    return label;
  }

  // Constant part of a local initializer, stored in the program.
  private readonly images: Array<readonly InitializerLeaf[]> = [];
  internImage(leaves: readonly InitializerLeaf[]): string {
    this.images.push(leaves);
    return imageLabel(this.images.length - 1);
  }

  emitStaticStack(): void {
    if (this.compiledFunctions.length === 0 && this.strings.size === 0) return;
    this.blank();
    this.label("__static_stack");
    let offset = 0;
    for (const f of this.compiledFunctions) {
      const { localOffsets, size } = frameLayout(f);
      if (size > 0) this.directive(`DS   ${size}  ; ${f.name}`);
      this.lines.push(`${frameAddr(f.name)}: EQU __static_stack+${offset}`);
      for (let i = 0; i < f.params.length; i++) {
        this.lines.push(`${paramAddr(f.name, i + 1)}: EQU ${frameAddr(f.name)}+${i * 2}`);
      }
      localOffsets.forEach((o, i) => this.lines.push(`${localAddr(f.name, i)}: EQU ${frameAddr(f.name)}+${o}`));
      offset += size;
    }
  }

  // Functions and variables placed with __address(...).
  private emitFixedAddress(name: string, address: string): void {
    if (this.references.has(name)) this.lines.push(`${asmSymbol(name)}: EQU ${address}`);
  }

  emitGlobalsStorage(warnings: string[]): void {
    this.blank();
    for (const f of this.declaredFunctions.values()) {
      if (f.body === null && f.address !== null) this.emitFixedAddress(f.name, f.address);
    }
    for (const [name, v] of this.globalVars) {
      if (v.address !== null) { this.emitFixedAddress(name, v.address); continue; }
      this.label(asmSymbol(name));
      if (v.initializer !== null) {
        if (initializerLeaves(v.type, v.initializer).some(({ type, expr }) => !isStaticValue(type, expr))) {
          warnings.push(`${v.pos.file}:${v.pos.line}: initializer element is not constant`);
        }
        emitInitializerData(this, v.type, v.initializer);
      } else {
        const size = Math.max(sizeOf(v.type), 1);
        this.directive(`DS   ${size}`);
      }
    }
    this.images.forEach((leaves, i) => {
      this.label(imageLabel(i));
      let emitted = 0;
      for (const { offset, type, expr } of leaves) {
        if (offset > emitted) this.directive(`DS   ${offset - emitted}`);
        emitInitializerData(this, type, { kind: "expr", expr });
        emitted = offset + sizeOf(type);
      }
    });
    for (const [text, label] of this.strings) {
      this.label(label);
      this.directive(`DB   ${encodeDbString(text)}, 0`);
    }
  }
}

function imageLabel(idx: number): string { return `__init${idx}`; }

function localAddr(func: string, idx: number): string {
  return `__l_${idx}_${func.toLowerCase()}`;
}

const RUNTIME_HELPERS: Record<string, string> = {
  __o_mul_u16: `
__o_mul_u16:
    MOV   B,H
    MOV   C,L
    LXI   H,0
    MVI   A,16
.Lmulloop:
    DAD   H
    XCHG
    DAD   H
    XCHG
    JNC   .Lmulskip
    DAD   B
.Lmulskip:
    DCR   A
    JNZ   .Lmulloop
    RET
`,
  __o_div_u16: `
__o_div_u16:
    MOV   B,D
    MOV   C,E
    LXI   D,0
    MVI   A,16
    STA   __o_div_cnt
.Ldivloop:
    DAD   H
    MOV   A,E
    RAL
    MOV   E,A
    MOV   A,D
    RAL
    MOV   D,A
    MOV   A,E
    SUB   C
    MOV   E,A
    MOV   A,D
    SBB   B
    MOV   D,A
    JC    .Ldivrestore
    INR   L
    JMP   .Ldivnext
.Ldivrestore:
    MOV   A,E
    ADD   C
    MOV   E,A
    MOV   A,D
    ADC   B
    MOV   D,A
.Ldivnext:
    LDA   __o_div_cnt
    DCR   A
    STA   __o_div_cnt
    JNZ   .Ldivloop
    RET

__o_div_cnt:
    DS    1
`,
  __o_shl_u16: `
__o_shl_u16:
    MOV   A,L
    ANI   0Fh
    XCHG
    RZ
    MOV   B,A
.Lshlloop:
    DAD   H
    DCR   B
    JNZ   .Lshlloop
    RET
`,
  __o_shr_u16: `
__o_shr_u16:
    MOV   A,L
    ANI   0Fh
    XCHG
    RZ
    MOV   B,A
.Lshrloop:
    MOV   A,H
    ORA   A
    RAR
    MOV   H,A
    MOV   A,L
    RAR
    MOV   L,A
    DCR   B
    JNZ   .Lshrloop
    RET
`,
  __o_shr_i16: `
__o_shr_i16:
    MOV   A,L
    ANI   0Fh
    XCHG
    RZ
    MOV   B,A
.Lsarloop:
    MOV   A,H
    RAL
    MOV   A,H
    RAR
    MOV   H,A
    MOV   A,L
    RAR
    MOV   L,A
    DCR   B
    JNZ   .Lsarloop
    RET
`,
  // HL / DE → HL, remainder in DE. The quotient truncates toward zero and the
  // remainder takes the sign of the dividend.
  __o_div_i16: `
__o_div_i16:
    MOV   A,H
    XRA   D
    PUSH  PSW
    MOV   A,H
    ORA   A
    PUSH  PSW
    CM    __o_neg_i16
    XCHG
    MOV   A,H
    ORA   A
    CM    __o_neg_i16
    XCHG
    CALL  __o_div_u16
    XCHG
    POP   PSW
    CM    __o_neg_i16
    XCHG
    POP   PSW
    CM    __o_neg_i16
    RET

__o_neg_i16:
    MOV   A,H
    CMA
    MOV   H,A
    MOV   A,L
    CMA
    MOV   L,A
    INX   H
    RET
`,
  __o_call_de: `
__o_call_de:
    PUSH  D
    RET
`,
  putchar: `
putchar:
    MOV   E,L
    MVI   C,2
    CALL  5
    RET
`,
  puts: `
puts:
    SHLD  __rt_puts_p
.Lputsloop:
    LHLD  __rt_puts_p
    MOV   A,M
    ORA   A
    JZ    .Lputsdone
    MOV   E,A
    MVI   C,2
    PUSH  H
    CALL  5
    POP   H
    INX   H
    SHLD  __rt_puts_p
    JMP   .Lputsloop
.Lputsdone:
    RET

__rt_puts_p:
    DS    2
`,
};

// The monitor's 0F809h prints C and only moves the cursor down on LF, so a
// newline goes out as CR LF.
const RK86_CONSOLE_HELPERS: Record<string, string> = {
  __o_rk86_putc: `
__o_rk86_putc:
    PUSH  H
    CPI   10
    JNZ   .Lrk86putc
    MVI   C,13
    CALL  0F809h
    MVI   A,10
.Lrk86putc:
    MOV   C,A
    CALL  0F809h
    POP   H
    RET
`,
  putchar: `
putchar:
    MOV   A,L
    CALL  __o_rk86_putc
    RET
`,
  puts: `
puts:
    MOV   A,M
    ORA   A
    RZ
    CALL  __o_rk86_putc
    INX   H
    JMP   puts
`,
};

function emitInitializerData(out: Emitter, type: CType, init: InitializerValue): void {
  if (init.kind === "expr") {
    let e = init.expr;
    while (e.kind === "cast" && !isByteType(e.type)) e = e.arg;
    // String literal initializing a char array: emit DB "text", 0.
    // Initializing a char* (or any pointer): emit a DW pointing to an interned copy.
    if (e.kind === "const" && typeof e.value === "string") {
      if (type.kind === "pointer") {
        const label = out.internString(e.value);
        out.directiveRaw(`DW   ${label}`);
        return;
      }
      // The terminating zero is dropped when only the characters fit.
      const declared = sizeOf(type);
      const data = `${e.value}\0`.slice(0, declared);
      out.directiveRaw(`DB   ${encodeDbString(data)}`);
      if (declared > data.length) out.directiveRaw(`DS   ${declared - data.length}`);
      return;
    }
    const symbol = addressConstant(e);
    if (symbol !== null && sizeOf(type) === 2) {
      out.directiveRaw(`DW   ${symbol}`);
      return;
    }
    const v = foldConst(e);
    if (v === null) {
      out.directiveRaw(`DS   ${Math.max(sizeOf(type), 1)}   ; non-constant initializer dropped`);
      return;
    }
    emitScalarBytes(out, type, v);
    return;
  }
  // List initializer.
  if (type.kind === "array") {
    let emitted = 0;
    for (const item of init.items) {
      emitInitializerData(out, type.of, item);
      emitted += Math.max(sizeOf(type.of), 1);
    }
    const total = Math.max(sizeOf(type), 1);
    if (total > emitted) out.directiveRaw(`DS   ${total - emitted}`);
    return;
  }
  if (type.kind === "struct" && type.fields) {
    // Walk fields in declared order; each one consumes one item. The rest is
    // zero-padded.
    let emitted = 0;
    const items = init.items;
    for (let i = 0; i < items.length; i++) {
      const f = type.fields[i]!;
      if (f.offset > emitted) {
        out.directiveRaw(`DS   ${f.offset - emitted}`);
        emitted = f.offset;
      }
      emitInitializerData(out, f.type, items[i]!);
      emitted += Math.max(sizeOf(f.type), 1);
    }
    if (type.size > emitted) out.directiveRaw(`DS   ${type.size - emitted}`);
    return;
  }
  // Fallback: emit each element as a bigint if constant.
  for (const item of init.items) {
    if (item.kind === "expr") {
      const v = foldConst(item.expr);
      if (v !== null) emitScalarBytes(out, { kind: "base", base: "int" }, v);
      else out.directiveRaw(`DW   0   ; non-const item`);
    }
  }
}

function isStaticValue(type: CType, e: CNode): boolean {
  while (e.kind === "cast" && !isByteType(e.type)) e = e.arg;
  return foldConst(e) !== null || (e.kind === "const" && typeof e.value === "string") ||
    (sizeOf(type) === 2 && addressConstant(e) !== null);
}

// Address an initializer denotes: `function`, `array`, `&name`, `&array[2]`,
// `array + 2`, `&name.field`.
function addressConstant(n: CNode): string | null {
  const a = pointerValue(n);
  if (a === null) return null;
  const symbol = asmSymbol(a.name);
  return a.offset === 0 ? symbol : `${symbol}${a.offset > 0 ? "+" : ""}${a.offset}`;
}

type StaticAddress = { readonly name: string; readonly offset: number };

function pointerValue(n: CNode): StaticAddress | null {
  if (n.kind === "unary" && n.op === "addr") return lvalueAddress(n.arg);
  if (n.kind === "cast") return isByteType(n.type) ? null : pointerValue(n.arg);
  if (n.kind === "binary" && (n.op === "add" || n.op === "sub")) {
    const swapped = n.op === "add" && !pointee(exprType(n.lhs));
    const [pointer, index] = swapped ? [n.rhs, n.lhs] : [n.lhs, n.rhs];
    const element = pointee(exprType(pointer));
    const base = pointerValue(pointer);
    const count = foldConst(index);
    if (!element || !base || count === null) return null;
    return { ...base, offset: base.offset + Number(count) * sizeOf(element) * (n.op === "sub" ? -1 : 1) };
  }
  const kind = exprType(n).kind;
  return kind === "function" || kind === "array" ? lvalueAddress(n) : null;
}

function lvalueAddress(n: CNode): StaticAddress | null {
  if (n.kind === "var") return { name: n.name, offset: 0 };
  if (n.kind === "unary" && n.op === "deref") return pointerValue(n.arg);
  if (n.kind === "unary" && n.op === "addr") return lvalueAddress(n.arg); // &(&function)
  if (n.kind !== "member") return null;
  const struct = memberStruct(n);
  const field = struct && findField(struct, n.field);
  const base = n.arrow ? pointerValue(n.object) : lvalueAddress(n.object);
  return field && base && { ...base, offset: base.offset + field.offset };
}

function emitScalarBytes(out: Emitter, type: CType, value: bigint): void {
  const size = Math.max(sizeOf(type), 1);
  if (size === 1) out.directiveRaw(`DB   ${(Number(value) & 0xff)}`);
  else if (size === 2) out.directiveRaw(`DW   ${Number(value) & 0xffff}`);
  else {
    // Multi-byte: split into bytes, little-endian.
    const parts: string[] = [];
    let v = value;
    for (let i = 0; i < size; i++) { parts.push(String(Number(v & 0xffn))); v = v >> 8n; }
    out.directiveRaw(`DB   ${parts.join(", ")}`);
  }
}

function encodeDbString(s: string): string {
  const parts: string[] = [];
  let buf = "";
  for (const ch of s) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x22 || code > 0x7e) {
      if (buf.length > 0) { parts.push(`"${buf}"`); buf = ""; }
      parts.push(code.toString());
    } else {
      buf += ch;
    }
  }
  if (buf.length > 0) parts.push(`"${buf}"`);
  if (parts.length === 0) parts.push("0");
  return parts.join(", ");
}
