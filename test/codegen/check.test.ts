// Programs rejected because they would compile into wrong code.

import { describe, expect, test } from "bun:test";
import { MODES, compile, run } from "./run.ts";

const S = "struct S { int x; int y; }; struct S s = {1, 2};\n";

describe("struct by value", () => {
  const rejected: Record<string, readonly [source: string, at: string]> = {
    "parameter": ["int f(struct S v) { return v.x; } int main(void) { return 0; }", "2:"],
    "typedef parameter": ["typedef struct S T;\nint f(int a, T v) { return a; } int main(void) { return 0; }", "3:"],
    "argument": ["int f(struct S v);\nint main(void) {\n return f(s); }", "4:"],
    "argument through a pointer": ["int g(int); int (*f)(int) = g;\nint main(void) { return f(s); }", "3:"],
    "dereferenced argument": ["int f(); struct S *p = &s;\nint main(void) { return f(*p); }", "3:"],
    "variadic argument": ['int main(void) { printf("%d", s); return 0; }', "2:"],
  };
  for (const mode of MODES) {
    for (const [name, [source, at]] of Object.entries(rejected)) {
      test(`${name} [${mode}]`, () => {
        expect(() => compile(S + source, mode)).toThrow(new RegExp(`^/a\\.c:${at}\\d+: struct .* by value is not supported`));
      });
    }
    test(`pointers, members and copies still work [${mode}]`, () => {
      const source = `${S}int f(struct S *p, int y) { struct S c; c = *p; return c.x * 10 + y; }
        int main(void) { return f(&s, s.y); }`;
      expect(run(source, mode)).toBe(12);
    });
  }
});

describe("recursion", () => {
  const FACT = "fact(int n) { return n < 2 ? 1 : n * fact(n - 1); } int main(void) { return fact(5); }";

  test("in a __global function", () => {
    expect(() => compile(`int\n${FACT}`)).toThrow(
      /^\/a\.c:2:\d+: recursion in __global function 'fact' \(fact -> fact\), declare it __stack or compile with -S$/);
    expect(() => compile(`int __global ${FACT}`, "stack")).toThrow("recursion in __global function 'fact'");
  });
  test("in a __stack function", () => {
    expect(run(`int __stack ${FACT}`)).toBe(120);
    expect(run(`int ${FACT}`, "stack")).toBe(120);
  });

  const mutual = (odd: string, even: string): string => `int ${odd} isOdd(int n);
    int ${even} isEven(int n) { if (n == 0) return 1; return isOdd(n - 1); }
    int ${odd} isOdd(int n) { if (n == 0) return 0; return isEven(n - 1); }
    int main(void) { return isOdd(7); }`;
  test("through another function", () => {
    expect(() => compile(mutual("", ""))).toThrow("'isEven' (isEven -> isOdd -> isEven)");
    expect(() => compile(mutual("", "__stack"))).toThrow("'isOdd' (isOdd -> isEven -> isOdd)");
    expect(run(mutual("__stack", "__stack"))).toBe(1);
  });
  test("in an argument and through (*f)()", () => {
    expect(() => compile("int f(int n) { return n ? f(f(n - 1)) : 0; } int main(void) { return f(2); }")).toThrow("recursion");
    expect(() => compile("int f(int n) { return n ? (*f)(n - 1) : 0; } int main(void) { return f(2); }")).toThrow("recursion");
  });

  test("is allowed without parameters and locals", () => {
    expect(run("int n; void f(void) { if (n < 5) { n++; f(); } } int main(void) { f(); return n; }")).toBe(5);
  });
  test("a call from a caller of a cycle, or repeated calls, are not recursion", () => {
    expect(run(`int __stack ${FACT.replace("main(void) { return fact(5)", "twice(int n) { return fact(n) + fact(n); } int main(void) { return twice(twice(1) + 1)")}`)).toBe(12);
  });
  test("a local pointer with the name of the function is a different function", () => {
    expect(run("int one(int a) { return a + 1; } int f(int n) { int (*f)(int) = one; return f(n); } int main(void) { return f(4); }")).toBe(5);
  });
});
