// Compound assignments, local initializers and assembler-reserved names.
// Every program is assembled and run; `want` is what main returns.

import { describe, expect, test } from "bun:test";
import { asm } from "asm8080";
import { MemoryFileSystem } from "../../src/frontend/fs.ts";
import { Preprocessor } from "../../src/frontend/preprocessor.ts";
import { Lex } from "../../src/frontend/lex.ts";
import { Parser } from "../../src/frontend/parser.ts";
import { compileProgram } from "../../src/codegen/i8080/compile.ts";
import { simulate } from "./sim8080.ts";

function compile(source: string, defaultMode: "global" | "stack" = "global") {
  const pp = new Preprocessor({ fs: new MemoryFileSystem({ "/a.c": source }) });
  pp.openFile("/a.c");
  const program = new Parser(new Lex(pp), { defaultMode }).parseProgram();
  return compileProgram(program, { org: 0x0100 });
}

function run(source: string, defaultMode: "global" | "stack" = "global"): number {
  const { asm: text, warnings } = compile(source, defaultMode);
  expect(warnings).toEqual([]);
  // Memory starts dirty, so anything left uninitialized shows up.
  const memory = new Uint8Array(65536).fill(0xa5);
  for (const s of asm(text)) memory.set(s.data, s.start);
  const { hl } = simulate(memory, 0x0100, 2_000_000);
  return hl > 0x7fff ? hl - 0x10000 : hl;
}

type Cases = Record<string, readonly [source: string, want: number]>;

function check(title: string, prelude: string, cases: Cases): void {
  describe(title, () => {
    for (const mode of ["global", "stack"] as const) {
      for (const [name, [body, want]] of Object.entries(cases)) {
        test(`${name} [${mode}]`, () => {
          expect(run(`${prelude}\nint main(void) { ${body} }`, mode)).toBe(want);
        });
      }
    }
  });
}

const PRELUDE = `
typedef unsigned char u8; typedef signed char i8;
struct S { int x; u8 y; int z; };
int n; int a[6]; u8 b[6]; struct S s[3];
int f(void) { return ++n; }
int id(int x) { return x; }
int two(int x, int y) { return x * 10 + y; }
struct S *sp(void) { n++; return &s[1]; }`;

check("compound assignment evaluates its target once", PRELUDE, {
  "calls": ["n = 0; a[f()] += 5; return n;", 1],
  "int element": ["a[1] = 10; n = 0; a[f()] += 5; return a[1];", 15],
  "byte element": ["b[1] = 10; n = 0; b[f()] -= 3; return b[1];", 7],
  "a[i++]": ["int i = 1; a[1] = 5; a[i++] += 1; return a[1] * 10 + i;", 62],
  "*p++": ["int *p = a; a[0] = 1; a[1] = 9; *p++ += 5; return a[0] * 10 + (p - a);", 61],
  "member through a call": ["n = 0; s[1].z = 4; sp()->z *= 3; return s[1].z * 10 + n;", 121],
  "byte member": ["n = 0; s[1].y = 250; sp()->y += 10; return s[1].y * 10 + n;", 41],
  "call on the right": ["a[2] = 7; a[id(2)] += two(id(1), id(2)); return a[2];", 19],
  "both sides": ["n = 0; a[1] = 1; a[2] = 2; a[f()] += a[f()]; return a[1] * 10 + n;", 32],
  "nested": ["a[1] = 1; a[3] = 0; a[id(1)] += (a[3] += 4); return a[1] * 10 + a[3];", 54],
  "pointer element": ["int *p[2]; p[1] = a; n = 0; p[f()] += 2; return p[1] - a;", 2],
  "in a for step": ["int i, k = 0; a[0] = 0; for (i = 0; i < 4; a[0] += 2) { i++; k += a[0]; } return k;", 12],
});

describe("compound assignment operators", () => {
  const results: Record<string, number> = {
    "+": 103, "-": 97, "*": 300, "/": 33, "%": 1, "&": 0, "|": 103, "^": 103, "<<": 800, ">>": 12,
  };
  const narrow: Record<string, (v: number) => number> = {
    u8: (v) => v & 0xff, i8: (v) => (v << 24) >> 24, int: (v) => v,
  };
  for (const [type, convert] of Object.entries(narrow)) {
    test(type, () => {
      for (const [op, value] of Object.entries(results)) {
        for (const target of ["v", "d[i + 1]", "*p", "r.m"]) {
          // The value of the expression is the stored one, already narrowed.
          const source = `${PRELUDE} struct R { int q; ${type} m; };
            int main(void) {
              ${type} v = 100, d[3]; struct R r; int i = 1, k = 2, x; ${type} *p = d + 2;
              d[2] = 100; r.m = 100;
              x = (${target} ${op}= k + i);
              return x == ${target} ? x : 9999;
            }`;
          expect([target, op, run(source)]).toEqual([target, op, convert(value)]);
        }
      }
    });
  }
});

check("assignment as a value", PRELUDE, {
  "chained elements": ["a[0] = a[1] = 5; return a[0] * 10 + a[1];", 55],
  "chained members": ["s[0].x = s[1].z = 4; return s[0].x * 10 + s[1].z;", 44],
  "narrowed by a byte variable": ["u8 c; int r = (c = 300); return r;", 44],
  "narrowed by a signed byte element": ["i8 c[2]; int r = (c[1] = 200); return r;", -56],
  "in a condition": ["int k = 0; b[2] = 3; while (b[2] -= 1) k++; return k;", 2],
});

check("local initializers", PRELUDE, {
  "list": ["int v[3] = {1, 2, 3}; return v[0] * 100 + v[1] * 10 + v[2];", 123],
  "length from the list": ["int v[] = {1, 2, 3,}; return sizeof(v) * 10 + v[2];", 63],
  "rest is zero": ["int v[4] = {7}; return v[0] + v[1] + v[2] + v[3];", 7],
  "all zero": ["u8 v[5] = {0}; return v[0] + v[1] + v[4];", 0],
  "leading zeros": ["int v[5] = {0, 0, 3}; return v[0] * 100 + v[1] * 10 + v[2] + v[3] + v[4];", 3],
  "more than 256 bytes": ["int v[300] = {1}; return v[0] + v[127] + v[128] + v[299];", 1],
  "copy of more than 256 bytes": ["struct { int v[150]; int w; } t = {{1}, 2}; return t.v[0] * 100 + t.v[149] * 10 + t.w;", 102],
  "string": ['char v[] = "abc"; return sizeof(v) * 1000 + v[1] + v[3];', 4098],
  "padded string": ['char v[8] = "abc"; return v[2] + v[3] + v[7];', 99],
  "string without room for the zero": ['char v[3] = "abc"; u8 w[2] = {1, 2}; return v[2] + w[0];', 100],
  "string in braces": ['char v[] = {"ab"}; return v[1];', 98],
  "empty string": ['char v[2][3] = {"", "ab"}; return v[0][0] + v[1][0];', 97],
  "pointers to strings": ['char *v[2] = {"ab", "cd"}; return v[1][0];', 99],
  "computed": ["int k = 4; int v[4] = {k, 2, id(k) + 1}; return two(v[0], v[1]) * 10 + v[2] + v[3];", 425],
  "computed bytes": ["int k = 300; u8 v[3] = {1, k, 3}; return v[0] * 100 + v[1] + v[2];", 147],
  "address of a local": ["int k = 4; int *v[2] = {&k, a}; *v[0] = 6; return k + (v[1] == a);", 7],
  "nested": ["int v[2][3] = {{1, 2}, {4, 5, 6}}; return v[0][1] * 100 + v[0][2] * 10 + v[1][2];", 206],
  "without inner braces": ["int v[2][2] = {1, 2, 3, 4}; return v[1][0] * 10 + v[1][1];", 34],
  "struct": ["struct S v = {1, 2, 3}; return v.x * 100 + v.y * 10 + v.z;", 123],
  "partial struct": ["struct S v = {1}; return v.x + v.y + v.z;", 1],
  "array of structs": ["struct S v[2] = {{1, 2, 3}, {4, 5}}; return v[1].x * 100 + v[1].y * 10 + v[1].z;", 450],
  "struct from a struct": ["struct S o = {1, 2, 3}; struct S v[2] = {o, {4}}; return v[0].z * 10 + v[1].x;", 34],
  "union": ["union U { u8 b; int w; } v = {5}; return v.w;", 5],
  "scalar in braces": ["int v = {5}; return v;", 5],
  "again on every pass": ["int i, k = 0; for (i = 0; i < 3; i++) { int v[2] = {1, 2}; k += v[1]; v[1] = 9; } return k;", 6],
  "in a for header": ["int k = 0; for (int v[2] = {0, 2}; v[0] < 3; v[0]++) k += v[1]; return k;", 6],
});

check("static locals", `${PRELUDE}
int count(void) { static int c = 3; return ++c; }
int other(void) { static int c = 50; return ++c; }
int bump(void) { static u8 v[3] = {1, 2, 3}; return v[1]++; }
int *second(void) { static int v[3] = {1, 2, 3}; static int *p = &v[1]; return p; }`, {
  "initialized once": ["count(); return count();", 5],
  "separate in each function": ["count(); other(); return other() + count();", 57],
  "array": ["bump(); return bump();", 3],
  "address of an element": ["return *second();", 2],
  "in nested scopes": ["static int c = 1; { static int c = 2; c++; } return c;", 1],
});

test("static local survives recursion", () => {
  const source = `int depth(int k) { static int calls = 0; calls++; if (k) depth(k - 1); return calls; }
    int main(void) { return depth(4); }`;
  expect(run(source, "stack")).toBe(5);
});

check("global initializers", `
struct S { int x; int y; };
int m[2][2] = {1, 2, 3}; struct S t[2] = {1, 2, 3}; char w[2][3] = {"", "ab"}; char x[2] = "ab"; int after = 7;
int *p = &m[1][0]; int *q = &t[1].x; int *r = *m + 1;`, {
  "without inner braces": ["return m[0][1] * 100 + m[1][0] * 10 + m[1][1];", 230],
  "structs without inner braces": ["return t[1].x * 10 + t[1].y;", 30],
  "strings": ["return w[0][0] + w[1][0] + after;", 104],
  "addresses": ["return *p * 100 + *q * 10 + *r;", 332],
});

describe("invalid initializers", () => {
  const cases: Record<string, string> = {
    "int v[2] = {1, 2, 3};": "excess elements in initializer",
    "int v = {1, 2};": "excess elements in initializer",
    "int v[2] = 5;": "invalid initializer",
  };
  for (const [declaration, message] of Object.entries(cases)) {
    test(declaration, () => {
      expect(() => compile(declaration)).toThrow(message);
      expect(() => compile(`int main(void) { ${declaration} return 0; }`)).toThrow(message);
    });
  }
  test("a static needs a constant", () => {
    const { warnings } = compile("int f(void) { return 1; } int main(void) { static int v = f(); return v; }");
    expect(warnings).toEqual(["/a.c:1: initializer element is not constant"]);
  });
});

describe("names reserved by the assembler", () => {
  for (const name of ["high", "low", "HIGH", "Low", "hl", "psw", "mov", "end"]) {
    test(name, () => {
      expect(run(`int w; void ${name}(int x) { w = x; } int main(void) { ${name}(3); return w; }`)).toBe(3);
      expect(run(`int ${name}[2] = {4, 5}; int *p = ${name}; int main(void) { ${name}[1]++; return p[1]; }`)).toBe(6);
      expect(run(`int ${name}(int x) { return x; } int (*p)(int) = ${name}; int main(void) { return p(8); }`)).toBe(8);
    });
  }
});
