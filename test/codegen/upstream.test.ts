// Behaviour picked up from upstream c8080 (alemorf/c8080) after the port, plus
// the port's own bugs found while catching up. Each case is C source → asm8080
// → simulated 8080. Values are what `main` returns, as a 16-bit word.

import { describe, expect, test } from "bun:test";
import { asm as assemble } from "asm8080";
import { MemoryFileSystem } from "../../src/frontend/fs.ts";
import { Preprocessor } from "../../src/frontend/preprocessor.ts";
import { Lex } from "../../src/frontend/lex.ts";
import { Parser, type ParserOptions } from "../../src/frontend/parser.ts";
import { compileProgram } from "../../src/codegen/i8080/compile.ts";
import { simulate, type SimResult } from "./sim8080.ts";

function execute(src: string, options: ParserOptions = {}): SimResult & { warnings: readonly string[] } {
  const pp = new Preprocessor({ fs: new MemoryFileSystem({ "/a.c": src }) });
  pp.openFile("/a.c");
  const { asm, warnings } = compileProgram(new Parser(new Lex(pp), options).parseProgram(), { org: 0x0100 });
  const bin = new Uint8Array(0x10000);
  for (const s of assemble(asm)) bin.set(s.data, s.start);
  return { ...simulate(bin, 0x0100, 2_000_000), warnings };
}

function returns(src: string, expected: number, options?: ParserOptions): void {
  const r = execute(src, options);
  expect(r.warnings).toEqual([]);
  expect(r.hl).toBe(expected & 0xffff);
}

function cases(table: Record<string, [src: string, expected: number]>): void {
  for (const [name, [src, expected]] of Object.entries(table)) test(name, () => returns(src, expected));
}

describe("signed and unsigned arithmetic", () => {
  // Every operator on every pair of types: constant folding and generated code
  // must both match C with 16-bit int.
  const types = [
    { name: "signed char", values: [-128, -100, 3, 127] },
    { name: "unsigned char", values: [0, 3, 200, 255] },
    { name: "int", values: [-32768, -51, 0, 7, 30000] },
    { name: "unsigned", values: [0, 7, 40000, 65535] },
  ];
  const word = (v: number, unsigned: boolean): number => (unsigned ? v & 0xffff : (v << 16) >> 16);
  const ops: Record<string, (x: number, y: number) => number> = {
    "+": (x, y) => x + y, "-": (x, y) => x - y, "*": (x, y) => Math.imul(x, y),
    "/": (x, y) => Math.trunc(x / y), "%": (x, y) => x % y,
    "<": (x, y) => Number(x < y), "<=": (x, y) => Number(x <= y),
    ">": (x, y) => Number(x > y), ">=": (x, y) => Number(x >= y), "==": (x, y) => Number(x === y),
  };

  for (const l of types) {
    for (const r of types) {
      test(`${l.name} op ${r.name}`, () => {
        const unsigned = l.name === "unsigned" || r.name === "unsigned";
        const checks: string[] = [];
        for (const [op, fn] of Object.entries(ops)) {
          for (const a of l.values) for (const b of r.values) {
            if (b === 0 && (op === "/" || op === "%")) continue;
            const want = fn(word(a, unsigned), word(b, unsigned)) & 0xffff;
            const folded = `((${l.name})(${a}) ${op} (${r.name})(${b}))`;
            checks.push(`a = ${a}; b = ${b}; if ((unsigned)(a ${op} b) != ${want}U || (unsigned)${folded} != ${want}U) return ${checks.length + 1};`);
          }
        }
        returns(`${l.name} a; ${r.name} b; int main(void) { ${checks.join("\n")} return 0; }`, 0);
      });
    }
  }

  cases({
    "signed >> keeps the sign": ["int main(void) { int a = -16; return a >> 2; }", -4],
    "unsigned >> does not": ["int main(void) { unsigned a = 0xFFF0; return a >> 4; }", 0x0fff],
    "signed char >>": ["int main(void) { signed char a = 0xAA; signed char c = a >> 3; return c; }", -11],
    "shift by zero": ["int main(void) { int a = 5; int n = 0; return (a << n) * 10 + (a >> n); }", 55],
    "uint8_t <<= 7": ["int main(void) { unsigned char a = 3; a <<= 7; return a; }", 128],
    "plain char is signed": ["char c = 0xF0; int main(void) { return c; }", -16],
    "char ++ wraps with its sign": ["int main(void) { char c = 127; int old = c++; return old + c; }", -1],
    "cast to unsigned changes division": ["int main(void) { int a = -2; return (unsigned)a / 2; }", 32767],
    "cast to a byte truncates": ["int main(void) { int a = 0x1234; return (unsigned char)a; }", 0x34],
    "byte return value truncates": ["unsigned char f(unsigned char a) { return a + 1; } int main(void) { return f(255); }", 0],
  });

  test("printf %d prints INT_MIN", () => {
    expect(execute(`int main(void) { printf("%d %d", -32767 - 1, 32767); return 0; }`).output).toBe("-32768 32767");
  });
});

describe("calls", () => {
  cases({
    "nested call of the same function": [
      "int sub(int a, int b) { return a - b; } int main(void) { return sub(20, sub(9, sub(3, 1))); }", 13],
    "recursive argument reads a parameter already replaced": [
      "int __stack gcd(int a, int b) { if (b == 0) return a; return gcd(b, a % b); } int main(void) { return gcd(48, 18); }", 6],
    "recursion inside an argument": [
      `int __stack ack(int m, int n) {
         if (m == 0) return n + 1;
         if (n == 0) return ack(m - 1, 1);
         return ack(m - 1, ack(m, n - 1));
       }
       int main(void) { return ack(2, 3); }`, 9],
    "__stack with byte and array locals": [
      `int __stack f(int n) {
         char b[3]; int r;
         b[0] = n; b[2] = n;
         if (n > 0) r = f(n - 1); else r = 0;
         return r + b[0] + b[2];
       }
       int main(void) { return f(3); }`, 12],
    "definition inherits __stack from the prototype": [
      "int __stack f(int n); int f(int n) { if (n == 0) return 0; return f(n - 1) + n; } int main(void) { return f(4); }", 10],
    "pointer to function: ptr(), (*ptr)(), (**ptr)()": [
      `int dbl(int a) { return a * 2; }
       int (*g)(int) = dbl; int (*h)(int) = &dbl;
       int main(void) { int (*p)(int); p = dbl; p = &dbl; return p(1) + (*p)(10) + (**g)(100) + h(1000); }`, 2222],
    "function pointer typedef, parameter and table": [
      `typedef int (*op_t)(int);
       int inc(int a) { return a + 1; } int dbl(int a) { return a * 2; }
       op_t ops[2] = { inc, dbl };
       int apply(int (*f)(int), int v) { return f(v); }
       int main(void) { return apply(ops[0], 5) * 100 + ops[1](7); }`, 614],
    "inline is accepted": ["static inline int f(int a) { return a + 1; } int main(void) { return f(4); }", 5],
    "runtime function in ?: gets linked": ["int main(void) { char s[4]; int n = 1; return n ? sprintf(s, \"%d\", 42) : 0; }", 2],
  });

  test("-S makes __stack the default, __global opts out", () => {
    returns("int f(int n) { if (n == 0) return 0; return f(n - 1) + n; } int main(void) { return f(10); }", 55, { defaultMode: "stack" });
    const program = new Parser(new Lex((() => {
      const pp = new Preprocessor({ fs: new MemoryFileSystem({ "/a.c": "int a(void); int __global b(void); char *__global c(void);" }) });
      pp.openFile("/a.c");
      return pp;
    })()), { defaultMode: "stack" }).parseProgram();
    expect(program.functions.map((f) => f.storage)).toEqual(["stack", "global", "global"]);
  });

  test("calls by pointer with several arguments are reported", () => {
    const r = execute("int f(int a, int b) { return a; } int main(void) { int (*p)(int, int) = f; return p(1, 2); }");
    expect(r.warnings).toEqual(["calls by pointer support at most one argument"]);
  });
});

describe("types and declarations", () => {
  cases({
    "union members overlap": ["union U { int a; char b[2]; }; int main(void) { union U u; u.a = 0x0201; return u.b[1] * 10 + sizeof(union U); }", 22],
    "unnamed members and stray semicolons": [
      "struct S { int t;; union { int i; char c[2]; }; }; int main(void) { struct S s; s.i = 0x0305; return s.c[0] * 10 + sizeof(struct S); }", 54],
    "self-referencing struct": [
      "struct N { struct N *next; int v; }; struct N a; struct N b; int main(void) { a.next = &b; b.next = &a; a.v = 7; return a.next->next->v; }", 7],
    "large struct copy": [
      "struct S { int a[200]; }; struct S a; struct S b; int main(void) { a.a[0] = 1; a.a[199] = 9; b = a; return b.a[0] * 10 + b.a[199]; }", 19],
    "trailing comma in a struct initializer": ["struct S { int a; int b; }; struct S s = { 1, }; int main(void) { return s.a + s.b; }", 1],
    "two-dimensional array": ["int a[2][3]; int main(void) { a[0][2] = 1; a[1][2] = 7; return a[1][2]; }", 7],
    "array parameter": ["int f(int s[]) { return s[1]; } int a[] = { 5, 6 }; int main(void) { return f(a) * 10 + sizeof(a); }", 64],
    "pointer difference": ["int a[5]; int main(void) { int *p = &a[1]; int *q = &a[4]; return (q - p) * 10 + (1 + p - a); }", 32],
    "extern before the definition": ["extern int x; int f(void) { return x; } int x = 5; int main(void) { return f(); }", 5],
    "inner block variable": ["int main(void) { int a = 1; { int a = 2; a++; } return a; }", 1],
    "comma operator": ["int main(void) { int b; int a = (b = 2, b + 1); return a; }", 3],
    "string escapes": [`char s[] = "\\e\\012\\x41\\0Z"; int main(void) { return s[0] + s[1] + s[2] + s[3] + s[4] + '\\e'; }`, 27 + 10 + 65 + 90 + 27],
    "__address with a number": ["extern int v __address(0x4000); int main(void) { v = 5; return v + *(int *)0x4000; }", 10],
    "__address with asm text": [`int a[2]; extern int v __address("a+2"); int main(void) { v = 5; return a[1]; }`, 5],
    "function with __address": ["void f(void) { asm { LXI H, 77 \n } } int g(void) __address(\"f\"); int main(void) { f(); return g(); }", 77],
  });

  const fails = (src: string, message: string): void => {
    expect(() => execute(src)).toThrow(message);
  };

  test("declaration errors", () => {
    fails("int v __address(1);", "__address can only be used for external variables");
    fails("extern static int v;", "multiple storage classes");
    fails("int main(void) { return 12abc; }", 'invalid suffix "abc"');
  });
});

// tests/numbers_suffixes.c from upstream, without the floating point part.
test("integer literal types", () => {
  const facts = [
    "(unsigned)(0xFFFF) == 0xFFFFU", "(unsigned)(0x1FFFF) != 0x1FFFFU", "sizeof(0x1FFFFU) == 4",
    "sizeof(0x1FFFFL) == 4", "sizeof(0x1FFFFFFFLL) == 8", "0xFFFF == -1",
    "sizeof(0xFFFF + 0xFFFF) == 2", "sizeof(0xFFFFL + 0xFFFF) == 4", "sizeof(-0xFFFFFFFFFFFFFFFFU) == 8",
    "sizeof(0x7FFF) == sizeof(int)", "0x7FFFU > 0", "65535 == 0xFFFF",
    "sizeof(65535) == sizeof(long)", "sizeof(0xFFFF) == sizeof(int)", "0xFFFF > 0",
    "sizeof(0x7FFFFFFFFFFFFFFF) == sizeof(long long)", "0xFFFFFFFFFFFFFFFF > 0",
    "18446744073709551615 == 18446744073709551615U", "0x1FFFFFFFFFFFFFFFF == 0xFFFFFFFFFFFFFFFF",
    "sizeof(1LU) == sizeof(long)", "sizeof(1UL) == sizeof(long)", "sizeof(1ULL) == sizeof(long long)",
    "sizeof(1LUL) == sizeof(long long)", "sizeof(1LLU) == sizeof(long long)",
  ];
  const source = (fact: string): string => `#define static_assert(X) typedef char[(X) ? 1 : -1];
static_assert(${fact});
int main(void) { return 1; }`;
  for (const fact of facts) returns(source(fact), 1);
  expect(() => execute(source("1 == 2"))).toThrow("size of array is negative");
});
