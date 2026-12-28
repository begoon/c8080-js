// Expression typing and constant folding, shared by the parser (array bounds,
// enum values, sizeof) and the codegen (signedness, load width, pointer
// scaling).

import type { BaseType, BinaryOp, CNode, CType, StructField } from "./ast.ts";

type StructType = Extract<CType, { kind: "struct" }>;

export const INT: CType = { kind: "base", base: "int" };
export const UINT: CType = { kind: "base", base: "uint" };
export const ULONG: CType = { kind: "base", base: "ulong" };
export const CHAR: CType = { kind: "base", base: "char" };

const BASE_SIZES: Record<BaseType, number> = {
  void: 0, bool: 1, char: 1, schar: 1, uchar: 1,
  short: 2, ushort: 2, int: 2, uint: 2,
  long: 4, ulong: 4, llong: 8, ullong: 8,
  float: 4, double: 8,
};

// Usual arithmetic conversions: the operand with the higher rank wins.
const RANK: readonly BaseType[] = ["int", "uint", "long", "ulong", "llong", "ullong", "float", "double"];

const UNSIGNED = new Set<BaseType>(["bool", "uchar", "ushort", "uint", "ulong", "ullong"]);

export function sizeOf(t: CType): number {
  switch (t.kind) {
    case "base": return BASE_SIZES[t.base];
    case "pointer": return 2;
    case "array": return sizeOf(t.of) * (t.length ?? 0);
    case "struct": return t.size;
    case "function": return 0;
  }
}

export function isByteType(t: CType): boolean {
  return t.kind === "base" && BASE_SIZES[t.base] === 1;
}

// Conversion to _Bool tests for zero instead of dropping the upper bits.
export function isBoolType(t: CType): boolean {
  return t.kind === "base" && t.base === "bool";
}

// Integers that take 32 bits to compute with.
export function isWideType(t: CType): boolean {
  return t.kind === "base" && (t.base === "long" || t.base === "ulong" || t.base === "llong" || t.base === "ullong");
}

export function isUnsignedType(t: CType): boolean {
  return t.kind === "base" ? UNSIGNED.has(t.base) : true;
}

const TEXT: CType = { kind: "pointer", to: CHAR };

// Functions that the compiler provides, for programs that do not declare them.
const BUILTIN_FUNCTIONS: ReadonlyMap<string, CType> = new Map([
  ["putchar", { kind: "function", ret: INT, params: [INT] }],
  ["puts", { kind: "function", ret: INT, params: [TEXT] }],
  ["printf", { kind: "function", ret: INT, params: [TEXT] }],
  ["sprintf", { kind: "function", ret: INT, params: [TEXT, TEXT] }],
]);

export function builtinFunctionType(name: string): CType | null {
  return BUILTIN_FUNCTIONS.get(name) ?? null;
}

// Arrays and functions used as values become pointers.
export function decay(t: CType): CType {
  if (t.kind === "array") return { kind: "pointer", to: t.of };
  if (t.kind === "function") return { kind: "pointer", to: t };
  return t;
}

export function pointee(t: CType): CType | null {
  const d = decay(t);
  return d.kind === "pointer" ? d.to : null;
}

// Integer promotion: everything narrower than int fits in a signed int,
// except unsigned short, which is as wide as int here.
export function promote(t: CType): CType {
  if (t.kind !== "base") return t;
  if (t.base === "ushort") return UINT;
  return RANK.includes(t.base) ? t : INT;
}

export function commonType(a: CType, b: CType): CType {
  const x = promote(decay(a));
  const y = promote(decay(b));
  if (x.kind !== "base") return x;
  if (y.kind !== "base") return y;
  return RANK.indexOf(x.base) >= RANK.indexOf(y.base) ? x : y;
}

// Type in which the operands of `op` are computed.
export function operandType(op: BinaryOp, lhs: CNode, rhs: CNode): CType {
  if (op === "shl" || op === "shr") return promote(exprType(lhs));
  const common = commonType(exprType(lhs), exprType(rhs));
  // A large constant has a larger type than needed: in `u < 40000` it is a
  // long, in `ul < 3000000000` a long long.
  if (!isWideType(common)) return common;
  const areUnsigned = (bits: number): boolean => isUnsignedValue(lhs, bits) && isUnsignedValue(rhs, bits);
  if (isCompare(op) && areUnsigned(16)) return UINT;
  return (isCompare(op) || op === "div" || op === "mod") && areUnsigned(32) ? ULONG : common;
}

function isUnsignedValue(n: CNode, bits: number): boolean {
  const value = foldConst(n);
  if (value !== null) return value === BigInt.asUintN(bits, value);
  const type = exprType(n);
  return isUnsignedType(type) && sizeOf(type) * 8 <= bits;
}

export function isCompare(op: BinaryOp): boolean {
  return op === "eq" || op === "ne" || op === "lt" || op === "le" || op === "gt" || op === "ge";
}

// Whether the low `bits` bits of the result depend only on those of the operands.
export function keepsLowBits(op: BinaryOp, rhs: CNode, bits: number): boolean {
  if (op === "shl") {
    const count = foldConst(rhs);
    return count !== null && count >= 0n && count < bits;
  }
  return op === "add" || op === "sub" || op === "mul" || op === "and" || op === "or" || op === "xor";
}

export function findField(struct: StructType, name: string): StructField | null {
  return struct.fields?.find((f) => f.name === name) ?? null;
}

export function memberStruct(n: Extract<CNode, { kind: "member" }>): StructType | null {
  const object = exprType(n.object);
  const t = n.arrow ? pointee(object) : object;
  return t?.kind === "struct" ? t : null;
}

export function calledFunctionType(target: CNode): Extract<CType, { kind: "function" }> | null {
  const t = exprType(target);
  const f = t.kind === "pointer" ? t.to : t;
  return f.kind === "function" ? f : null;
}

export function exprType(n: CNode): CType {
  switch (n.kind) {
    case "const": return n.type;
    case "var": return n.resolved?.type ?? INT;
    case "cast": return n.type;
    case "assign": case "compound": return exprType(n.target);
    case "call": return calledFunctionType(n.target)?.ret ?? INT;
    case "ternary": return commonType(exprType(n.then), exprType(n.else));
    case "member": {
      const struct = memberStruct(n);
      return (struct && findField(struct, n.field)?.type) ?? INT;
    }
    case "unary": {
      const t = exprType(n.arg);
      switch (n.op) {
        // Dereferencing a function pointer yields the function itself.
        case "deref": return t.kind === "function" ? t : pointee(t) ?? INT;
        case "addr": return { kind: "pointer", to: t };
        case "not": return INT;
        case "neg": case "bnot": return promote(t);
        default: return t;
      }
    }
    case "binary": {
      const l = exprType(n.lhs);
      const r = exprType(n.rhs);
      switch (n.op) {
        case "eq": case "ne": case "lt": case "le": case "gt": case "ge":
        case "logand": case "logor": return INT;
        case "comma": return r;
        case "shl": case "shr": return promote(l);
        case "sub":
          if (pointee(l) && pointee(r)) return INT;
          return commonType(l, r);
        default: return commonType(l, r);
      }
    }
    default: return INT;
  }
}

// Convert `v` to the value it has once stored in type `t`.
export function wrapToType(v: bigint, t: CType): bigint {
  if (isBoolType(t)) return bool(v !== 0n);
  const bits = sizeOf(t) * 8;
  if (bits === 0 || (t.kind !== "base" && t.kind !== "pointer")) return v;
  return isUnsignedType(t) ? BigInt.asUintN(bits, v) : BigInt.asIntN(bits, v);
}

const bool = (b: boolean): bigint => (b ? 1n : 0n);

export function foldConst(n: CNode): bigint | null {
  switch (n.kind) {
    case "const": return typeof n.value === "bigint" ? n.value : null;
    case "cast": {
      const v = foldConst(n.arg);
      return v === null ? null : wrapToType(v, n.type);
    }
    case "unary": {
      const v = foldConst(n.arg);
      if (v === null) return null;
      switch (n.op) {
        case "neg": return wrapToType(-v, exprType(n));
        case "bnot": return wrapToType(~v, exprType(n));
        case "not": return bool(v === 0n);
        default: return null;
      }
    }
    case "ternary": {
      const cond = foldConst(n.cond);
      if (cond === null) return null;
      const v = foldConst(cond !== 0n ? n.then : n.else);
      return v === null ? null : wrapToType(v, exprType(n));
    }
    case "binary": return foldBinary(n);
    default: return null;
  }
}

function foldBinary(n: Extract<CNode, { kind: "binary" }>): bigint | null {
  let l = foldConst(n.lhs);
  let r = foldConst(n.rhs);
  if (l === null || r === null) return null;
  const type = exprType(n);
  if (n.op === "shl" || n.op === "shr") {
    if (r < 0n || r >= 64n) return null;
    return wrapToType(n.op === "shl" ? l << r : wrapToType(l, type) >> r, type);
  }
  if (n.op === "logand") return bool(l !== 0n && r !== 0n);
  if (n.op === "logor") return bool(l !== 0n || r !== 0n);

  const operandType = commonType(exprType(n.lhs), exprType(n.rhs));
  l = wrapToType(l, operandType);
  r = wrapToType(r, operandType);
  switch (n.op) {
    case "add": return pointerArithmetic(n) ? null : wrapToType(l + r, type);
    case "sub": return pointerArithmetic(n) ? null : wrapToType(l - r, type);
    case "mul": return wrapToType(l * r, type);
    case "div": return r === 0n ? null : wrapToType(l / r, type);
    case "mod": return r === 0n ? null : wrapToType(l % r, type);
    case "and": return wrapToType(l & r, type);
    case "or": return wrapToType(l | r, type);
    case "xor": return wrapToType(l ^ r, type);
    case "eq": return bool(l === r);
    case "ne": return bool(l !== r);
    case "lt": return bool(l < r);
    case "le": return bool(l <= r);
    case "gt": return bool(l > r);
    case "ge": return bool(l >= r);
    default: return null;
  }
}

function pointerArithmetic(n: Extract<CNode, { kind: "binary" }>): boolean {
  return pointee(exprType(n.lhs)) !== null || pointee(exprType(n.rhs)) !== null;
}

export function sizeOfExpr(n: CNode): number {
  if (n.kind === "const" && typeof n.value === "string") return n.value.length + 1;
  return Math.max(sizeOf(exprType(n)), 1);
}

const MAX_UINT64 = 0xffff_ffff_ffff_ffffn;
const INT_MAX = 0x7fffn;
const UINT_MAX = 0xffffn;
const LONG_MAX = 0x7fff_ffffn;
const ULONG_MAX = 0xffff_ffffn;

// Type of an integer literal, following upstream's CLex::CalculateIntegerType.
// Returns null when the suffix is not one of the U / L / LL combinations.
export function integerLiteral(text: string, value: bigint, suffix: string): { type: CType; value: bigint } | null {
  const s = suffix.toLowerCase();
  const longs = [...s].filter((c) => c === "l").length;
  const unsigned = s.includes("u");
  if (!/^[ul]*$/.test(s) || longs > 2 || s.length - longs > 1) return null;
  const v = value > MAX_UINT64 ? MAX_UINT64 : value;
  return { type: { kind: "base", base: literalBase(text.startsWith("0"), v, unsigned, longs) }, value: v };
}

function literalBase(octalOrHex: boolean, v: bigint, unsigned: boolean, longs: number): BaseType {
  if (octalOrHex) {
    if (v > ULONG_MAX) return v > MAX_UINT64 >> 1n || unsigned ? "ullong" : "llong";
    if (v > LONG_MAX || longs === 2) return unsigned ? "ullong" : "llong";
    if (v > UINT_MAX || longs === 1) return unsigned ? "ulong" : "long";
    return v > INT_MAX || unsigned ? "uint" : "int";
  }
  if (unsigned) {
    if (v > ULONG_MAX || longs === 2) return "ullong";
    return v > UINT_MAX || longs === 1 ? "ulong" : "uint";
  }
  if (v > MAX_UINT64 >> 1n) return "ullong";
  if (v > LONG_MAX || longs === 2) return "llong";
  return v > INT_MAX || longs === 1 ? "long" : "int";
}

