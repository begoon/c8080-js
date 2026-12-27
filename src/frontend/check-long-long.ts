// Warnings for `long long`, which is stored in 8 bytes but computed in 32 bits.
// Silent where the lost upper half makes no difference, such as
// `unsigned long x = y + 3000000000`: a decimal constant of this size is a long
// long in C.

import type { CFunction, CNode, CProgram, CType, InitializerValue, SrcPos } from "./ast.ts";
import { initializerLeaves } from "./initializer.ts";
import {
  calledFunctionType, exprType, foldConst, isBoolType, isUnsignedType, isWideType, keepsLowBits, operandType, sizeOf,
} from "./types.ts";
import { childNodes } from "./walk.ts";

export function longLongWarnings(program: CProgram): string[] {
  const constants: string[] = [];
  const operations: SrcPos[] = [];

  // `low`: only the low 32 bits of the value are used.
  const visit = (n: CNode, low: boolean, f: CFunction | null): void => {
    const go = (child: CNode, childLow = false): void => visit(child, childLow, f);
    const type = exprType(n);
    const value = foldConst(n);
    if (value !== null) {
      if (!low && isLongLong(type) && value !== wrapTo32(value, type)) {
        constants.push(`${at(n.pos)}: ${value} does not fit in the 32 bits in which long long is computed`);
      }
      return;
    }
    switch (n.kind) {
      case "cast":
        go(n.arg, keepsOnlyLow(n.type) || (isLongLong(n.type) && low));
        return;
      case "assign":
        go(n.target);
        go(n.value, keepsOnlyLow(type));
        return;
      case "init":
        visitInitializer(n.variable.type, n.value, f);
        return;
      case "return": {
        const returned = f?.type.kind === "function" ? f.type.ret : f?.type;
        if (n.value) go(n.value, returned !== undefined && keepsOnlyLow(returned));
        return;
      }
      case "call": {
        const params = calledFunctionType(n.target)?.params ?? [];
        go(n.target);
        n.args.forEach((arg, i) => go(arg, params[i] !== undefined && keepsOnlyLow(params[i])));
        return;
      }
      case "ternary":
        go(n.cond);
        go(n.then, low);
        go(n.else, low);
        return;
      case "unary": {
        const lowOperand = low && (n.op === "neg" || n.op === "bnot");
        const changes = n.op !== "addr" && n.op !== "deref" && n.op !== "not";
        if (changes && isLongLong(type) && !lowOperand) operations.push(n.pos);
        go(n.arg, lowOperand);
        return;
      }
      case "binary": case "compound": {
        const [lhs, rhs] = n.kind === "binary" ? [n.lhs, n.rhs] : [n.target, n.value];
        if (n.op === "comma" || n.op === "logand" || n.op === "logor") {
          go(lhs);
          go(rhs, low && n.op === "comma");
          return;
        }
        const operands = operandType(n.op, lhs, rhs);
        const resultLow = n.kind === "binary" ? low : keepsOnlyLow(type);
        const shift = n.op === "shl" || n.op === "shr";
        // The operands are computed in 32 bits without loss, or the loss is not seen.
        const lowOperands = isLongLong(operands) ? resultLow && keepsLowBits(n.op, rhs, 32) : true;
        const wideResult = isLongLong(type) && !resultLow;
        if (!lowOperands || (wideResult && !shift && !isLongLong(operands))) operations.push(n.pos);
        go(lhs, lowOperands);
        go(rhs, lowOperands && !shift);
        return;
      }
      default:
        childNodes(n).forEach((child) => go(child));
    }
  };

  const visitInitializer = (type: CType, init: InitializerValue, f: CFunction | null): void => {
    for (const leaf of initializerLeaves(type, init)) visit(leaf.expr, keepsOnlyLow(leaf.type), f);
  };

  for (const g of program.globals) if (g.initializer) visitInitializer(g.type, g.initializer, null);
  for (const f of program.functions) if (f.body) visit(f.body, false, f);

  const [first, ...rest] = operations;
  if (!first) return constants;
  const more = rest.length > 0 ? ` (and in ${rest.length} more ${rest.length > 1 ? "places" : "place"})` : "";
  return [...constants, `${at(first)}: long long is computed in 32 bits, larger results are wrong${more}`];
}

function isLongLong(t: CType): boolean {
  return isWideType(t) && sizeOf(t) === 8;
}

// Conversion to this type drops everything above 32 bits; _Bool tests it.
function keepsOnlyLow(t: CType): boolean {
  return (t.kind === "base" && sizeOf(t) <= 4 && !isBoolType(t)) || t.kind === "pointer";
}

// The value that is left of a long long after computing it in 32 bits.
function wrapTo32(value: bigint, type: CType): bigint {
  return isUnsignedType(type) ? BigInt.asUintN(32, value) : BigInt.asIntN(32, value);
}

const at = (pos: SrcPos): string => `${pos.file}:${pos.line}:${pos.column}`;
