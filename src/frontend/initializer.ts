// Shape of initializers: brace elision, array lengths and element offsets.

import type { CNode, CType, InitializerValue } from "./ast.ts";
import { exprType, isByteType, sizeOf } from "./types.ts";

type StructType = Extract<CType, { kind: "struct" }>;
type InitializerList = Extract<InitializerValue, { kind: "list" }>;
type Fail = (message: string) => never;

// One scalar (or string, or whole struct) of an initializer and its place.
export type InitializerLeaf = { readonly offset: number; readonly type: CType; readonly expr: CNode };

// Rebuild `init` with exactly one nested list per array or struct of `type`,
// so `int m[2][2] = {1, 2, 3}` becomes `{{1, 2}, {3}}`.
export function normalizeInitializer(type: CType, init: InitializerValue, fail: Fail): InitializerValue {
  if (type.kind !== "array" && type.kind !== "struct") {
    if (init.kind === "expr") return init;
    if (init.items.length > 1) fail("excess elements in initializer");
    const [item] = init.items;
    return item ? normalizeInitializer(type, item, fail) : fail("empty scalar initializer");
  }
  if (init.kind === "expr") {
    if (type.kind === "array" && !isStringFor(type, init)) fail("invalid initializer");
    return init;
  }
  const [first] = init.items;
  if (init.items.length === 1 && first && isStringFor(type, first)) return first;

  const cursor = { items: init.items, next: 0 };
  const list = takeElements(type, cursor, fail);
  if (cursor.next < init.items.length) fail("excess elements in initializer");
  return list;
}

type Cursor = { readonly items: readonly InitializerValue[]; next: number };

function takeElements(type: CType, cursor: Cursor, fail: Fail): InitializerList {
  const elements: InitializerValue[] = [];
  const limit = type.kind === "array" ? type.length ?? Infinity : structFields(type, fail).length;
  while (elements.length < limit && cursor.next < cursor.items.length) {
    const item = cursor.items[cursor.next]!;
    const element = type.kind === "array" ? type.of : structFields(type, fail)[elements.length]!.type;
    if (item.kind === "list" || fitsWhole(element, item)) {
      cursor.next++;
      elements.push(normalizeInitializer(element, item, fail));
    } else {
      // Without its own braces an aggregate takes as many items as it needs.
      const before = cursor.next;
      elements.push(takeElements(element, cursor, fail));
      if (cursor.next === before) fail("invalid initializer");
    }
  }
  return { kind: "list", items: elements };
}

function fitsWhole(type: CType, item: Extract<InitializerValue, { kind: "expr" }>): boolean {
  if (type.kind === "array") return isStringFor(type, item);
  return type.kind !== "struct" || exprType(item.expr).kind === "struct";
}

function isStringFor(type: CType, init: InitializerValue): boolean {
  return type.kind === "array" && isByteType(type.of) &&
    init.kind === "expr" && init.expr.kind === "const" && typeof init.expr.value === "string";
}

function structFields(type: CType, fail: Fail): NonNullable<StructType["fields"]> {
  if (type.kind !== "struct" || type.fields === null) return fail("initializer for an incomplete type");
  // Only the first member of a union is initialized.
  const isUnion = type.fields.length > 1 && type.fields[1]!.offset === 0;
  return isUnion ? type.fields.slice(0, 1) : type.fields;
}

// `int a[] = {1, 2}` and `char s[] = "ab"` take their length from the
// (normalized) initializer.
export function completeArray(type: CType, init: InitializerValue | null): CType {
  if (type.kind !== "array" || type.length !== null || init === null) return type;
  if (init.kind === "list") return { ...type, length: init.items.length };
  const e = init.expr;
  return e.kind === "const" && typeof e.value === "string" ? { ...type, length: e.value.length + 1 } : type;
}

// The explicitly initialized parts of `type`; everything between them is zero.
export function initializerLeaves(type: CType, init: InitializerValue, offset = 0): InitializerLeaf[] {
  if (init.kind === "expr") return [{ offset, type, expr: init.expr }];
  if (type.kind === "array") {
    return init.items.flatMap((item, i) => initializerLeaves(type.of, item, offset + i * sizeOf(type.of)));
  }
  if (type.kind === "struct" && type.fields) {
    const fields = type.fields;
    return init.items.flatMap((item, i) => initializerLeaves(fields[i]!.type, item, offset + fields[i]!.offset));
  }
  return [];
}
