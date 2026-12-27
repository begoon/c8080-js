// Functions that call themselves through a pointer. A pointer to a __stack
// function leads to an entry that saves its frame.

import { describe, expect, test } from "bun:test";
import { MODES, compile, run, runLong } from "./run.ts";

const CASES: Record<string, readonly [source: string, want: number]> = {
  "global pointer": [`int f(int n); int (*p)(int) = f;
    int f(int n) { int r; if (n < 2) return 1; r = p(n - 1); return n * r; } int main(void) { return f(5) + p(4); }`, 144],
  "pointer parameter": [`int each(int (*g)(int)) { int a = g(2); return a + g(1); }
    int f(int n) { int r = 0; if (n > 0) r = each(f) * n; return r + n; }
    int down(int n) { int (*q)(int) = down; return n ? q(n - 1) + n : 0; } int main(void) { return down(10); }`, 55],
  "two arguments pending": ["int f(int n) { int (*p)(int) = f; return n < 2 ? n : p(n - 1) + p(n - 2); } int main(void) { return f(12); }", 144],
  "table": [`int even(int n); int odd(int n); int (*table[2])(int) = {even, odd};
    int even(int n) { int k = n; return k == 0 ? 1 : table[1](n - 1) * (k == n); }
    int odd(int n) { int k = n; return k == 0 ? 0 : table[0](n - 1) * (k == n); }
    int main(void) { return odd(9) * 10 + even(9); }`, 10],
  "struct member": [`struct S { int (*go)(int); } s; int f(int n) { int k = n; if (n == 0) return 0; return s.go(n - 1) + k; }
    int main(void) { s.go = &f; return s.go(4); }`, 10],
  "char locals, odd frame": ["int f(int n) { char c = n; int (*p)(int) = f; if (n == 0) return 0; return p(n - 1) + c; } int main(void) { return f(6); }", 21],
  "no parameters": ["int n; int f(void) { int k = n++; int (*p)(void) = f; if (k < 3) p(); return k; } int main(void) { return f() * 10 + n; }", 4],
  "pointer equality": ["int f(int a) { return a; } int (*p)(int) = f; int main(void) { int (*q)(int) = &f; return (p == q) * 10 + (p == f); }", 11],
  "names that differ in case": [`int go(int n) { int (*p)(int) = go; return n ? p(n - 1) + 1 : 0; }
    int Go(int n) { int (*p)(int) = Go; return n ? p(n - 1) + 2 : 0; } int main(void) { return go(3) * 10 + Go(3); }`, 36],
};

describe("recursion through a pointer in __stack functions", () => {
  for (const [name, [source, want]] of Object.entries(CASES)) test(name, () => expect(run(source, "stack")).toBe(want));

  test("long argument and result", () => {
    expect(runLong(`long f(long n) { long k = n; long (*p)(long) = f; return n > 0 ? p(n - 50000) + k : 0; }
      long main(void) { return f(200000); }`, "stack")).toBe(500000n);
  });
  test("a frame is saved only if the address is taken", () => {
    const source = (body: string): string => `int f(int n) { return n; } int main(void) { ${body} }`;
    expect(compile(source("return f(1) + (*f)(2);"), "stack").asm).not.toContain("__p_f");
    expect(compile(source("int (*p)(int) = f; return p(1);"), "stack").asm).toContain("__p_f:");
    expect(compile(source("int (*p)(int) = f; return p(1);")).asm).not.toContain("__p_f");
  });
});

describe("warning for __global functions", () => {
  const warnings = (source: string): readonly string[] => compile(source).warnings;

  test("a function that may call itself", () => {
    expect(warnings("int f(int n);\nint (*p)(int) = f;\nint f(int n) { return n ? p(n - 1) : 0; }\nint main(void) { return f(1); }")).toEqual([
      "/a.c:3:28: __global function 'f' may be called through a pointer while it is running (f -> f), declare it __stack if so",
    ]);
  });
  test("a cycle through a __stack function", () => {
    const [warning, ...rest] = warnings(`int g(int n); int __stack f(int n) { return n ? g(n - 1) : 0; } int (*p)(int) = f;
      int g(int n) { return p(n); } int main(void) { return f(2); }`);
    expect(warning).toContain("'g'");
    expect(warning).toContain("(g -> f -> g)");
    expect(rest).toEqual([]);
  });
  const quiet: Record<string, string> = {
    "callback": "int twice(int n) { return n * 2; } int apply(int (*f)(int)) { return f(4); } int main(void) { return apply(twice); }",
    "table of handlers": "void a(void) { int i = 0; i++; } void b(void) { int j = 0; j++; } void (*t[2])(void) = {a, b}; int main(void) { int i; for (i = 0; i < 2; i++) t[i](); return 0; }",
    "another number of parameters": "int f(int n); int g(void) { return 1; } int (*p)(int) = f; int (*q)(void) = g; int f(int n) { return q() + n; } int main(void) { return p(1); }",
    "no parameters or locals": "int n; void f(void); void (*p)(void) = f; void f(void) { if (n++ < 3) p(); } int main(void) { f(); return n; }",
  };
  for (const [name, source] of Object.entries(quiet)) {
    test(`not for: ${name}`, () => {
      expect(warnings(source)).toEqual([]);
      for (const mode of MODES) run(source, mode);
    });
  }
});
