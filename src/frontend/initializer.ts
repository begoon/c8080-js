// Shape of initializers: brace elision, array lengths and element offsets.

import type { CNode, CType, InitializerValue } from "./ast.ts";
import { exprType, isByteType, sizeOf } from "./types.ts";

type StructType = Extract<CType, { kind: "struct" }>;
type Fail = (message: string) => never;

// `[index]` or `.field` in front of an initializer.
export type Designator =
  | { readonly kind: "index"; readonly index: bigint | null }
  | { readonly kind: "field"; readonly field: string };

// An initializer as written: braces may be missing and items may be designated.
export type ParsedInitializer =
  | { readonly kind: "expr"; readonly expr: CNode }
  | { readonly kind: "list"; readonly items: readonly ParsedItem[] };
export type ParsedItem = { readonly path: readonly Designator[]; readonly value: ParsedInitializer };

// One scalar (or string, or whole struct) of an initializer and its place.
export type InitializerLeaf = { readonly offset: number; readonly type: CType; readonly expr: CNode };

// Stands for an element without an initializer, whatever its type.
const ZERO: InitializerValue = { kind: "list", items: [] };

// Rebuild `init` with exactly one nested list per array or struct of `type`
// and every element at its index: `int m[2][2] = {1, 2, 3}` becomes
// `{{1, 2}, {3}}`, `int a[3] = {[2] = 5}` becomes `{{}, {}, 5}`.
export function normalizeInitializer(type: CType, init: ParsedInitializer, fail: Fail): InitializerValue {
  if (type.kind !== "array" && type.kind !== "struct") {
    if (init.kind === "expr") return init;
    const [item] = init.items;
    if (!item) return fail("empty scalar initializer");
    if (item.path.length > 0) fail("designator in initializer for a scalar");
    if (init.items.length > 1) fail("excess elements in initializer");
    return normalizeInitializer(type, item.value, fail);
  }
  if (init.kind === "expr") {
    if (type.kind === "array" && !isStringFor(type, init)) fail("invalid initializer");
    return init;
  }
  const [first] = init.items;
  if (init.items.length === 1 && first && first.path.length === 0 && isStringFor(type, first.value)) {
    return normalizeInitializer(type, first.value, fail);
  }

  const cursor: Cursor = { items: init.items, next: 0 };
  const elements = takeElements(type, cursor, [], null, fail);
  if (cursor.next < init.items.length) fail("excess elements in initializer");
  return { kind: "list", items: elements };
}

type Cursor = { readonly items: readonly ParsedItem[]; next: number };

// Fill `elements` of an array or struct from the cursor. `path` is null for a
// list with its own braces. Otherwise it is what remains of the designator of
// the first item, and the next designated item belongs to the enclosing list.
function takeElements(
  type: CType, cursor: Cursor, elements: InitializerValue[], path: readonly Designator[] | null, fail: Fail,
): InitializerValue[] {
  const braced = path === null;
  const isUnion = type.kind === "struct" && isUnionType(type);
  // Without designators only the first member of a union is initialized.
  const limit = type.kind === "array" ? type.length ?? Infinity : isUnion ? 1 : structFields(type, fail).length;
  let index = 0;
  let pending = path;
  while (cursor.next < cursor.items.length) {
    const item = cursor.items[cursor.next]!;
    if (!braced && pending === null && item.path.length > 0) break;
    const [designator, ...rest] = pending ?? item.path;
    pending = null;
    if (designator) index = designatedIndex(type, designator, fail);
    else if (index >= limit) break;

    const element = type.kind === "array" ? type.of : structFields(type, fail)[index]!.type;
    if (isUnion) elements.length = 0;
    while (elements.length <= index) elements.push(ZERO);
    if (rest.length === 0 && (item.value.kind === "list" || fitsWhole(element, item.value))) {
      cursor.next++;
      elements[index] = normalizeInitializer(element, item.value, fail);
    } else {
      // Without its own braces an aggregate takes as many items as it needs.
      if (element.kind !== "array" && element.kind !== "struct") fail("designator in initializer for a scalar");
      const before = cursor.next;
      const current = elements[index]!;
      const inner = current.kind === "list" ? [...current.items] : [];
      elements[index] = { kind: "list", items: takeElements(element, cursor, inner, rest, fail) };
      if (cursor.next === before) fail("invalid initializer");
    }
    index++;
  }
  return elements;
}

function designatedIndex(type: CType, designator: Designator, fail: Fail): number {
  if (designator.kind === "field") {
    if (type.kind !== "struct") return fail("field name not in struct or union initializer");
    const index = structFields(type, fail).findIndex((f) => f.name === designator.field);
    return index < 0 ? fail(`unknown field '${designator.field}' in initializer`) : index;
  }
  if (type.kind !== "array") return fail("array index in non-array initializer");
  if (designator.index === null) return fail("array index in initializer is not constant");
  if (designator.index < 0n || designator.index >= BigInt(type.length ?? 0x10000)) {
    return fail("array index in initializer exceeds array bounds");
  }
  return Number(designator.index);
}

function fitsWhole(type: CType, item: Extract<ParsedInitializer, { kind: "expr" }>): boolean {
  if (type.kind === "array") return isStringFor(type, item);
  return type.kind !== "struct" || exprType(item.expr).kind === "struct";
}

function isStringFor(type: CType, init: ParsedInitializer): boolean {
  return type.kind === "array" && isByteType(type.of) &&
    init.kind === "expr" && init.expr.kind === "const" && typeof init.expr.value === "string";
}

function structFields(type: CType, fail: Fail): NonNullable<StructType["fields"]> {
  return type.kind === "struct" && type.fields !== null ? type.fields : fail("initializer for an incomplete type");
}

function isUnionType(type: StructType): boolean {
  return type.fields !== null && type.fields.length > 1 && type.fields[1]!.offset === 0;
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
