// Functions used as pointers without a declaration.

import { describe, expect, test } from "bun:test";
import { compile, execute, MODES } from "./run.ts";

describe("undeclared built-in functions as pointers", () => {
  const programs: Record<string, string> = {
    "int main(void) { int (*p)(char *) = puts; p(\"hi\"); return 0; }": "hi",
    "int (*p)(char *) = puts; int main(void) { p(\"hi\"); return 0; }": "hi",
    "int (*p[])(char *) = {puts, &puts}; int main(void) { p[0](\"a\"); p[1](\"b\"); return 0; }": "ab",
    "int main(void) { int (*p)(int); p = putchar; p(65); return 0; }": "A",
    "int main(void) { int (*p)(char *) = printf; p(\"100%%\"); return 0; }": "100%",
    "int call(int (*f)(char *)) { return f(\"yo\"); } int main(void) { call(puts); return 0; }": "yo",
    "int main(void) { int c = 1; int (*p)(char *) = c ? puts : 0; p(\"t\"); return 0; }": "t",
    "int main(void) { (puts)(\"q\"); (*puts)(\"r\"); if (puts != 0) puts(\"s\"); return 0; }": "qrs",
    "int main(void) { int (*p)(char *) = puts; p(\"x\"); return 0; } int puts(char *s) { putchar(*s + 1); return 0; }": "y",
    "int main(void) { int puts = 5; putchar('0' + puts); return 0; }": "5",
  };
  for (const [source, want] of Object.entries(programs)) {
    for (const mode of MODES) test(`${mode}: ${source}`, () => expect(execute(source, mode).output).toBe(want));
  }
});

describe("functions of the program used before their declaration", () => {
  const later = "int later(int x) { return x + 1; }";
  test("error for a pointer", () => {
    const message = "function 'later' is used as a pointer before it is declared";
    expect(() => compile(`int main(void) { int (*p)(int) = later; return p(1); } ${later}`)).toThrow(message);
    expect(() => compile(`int (*p)(int) = later; int main(void) { return p(1); } ${later}`)).toThrow(message);
  });
  for (const mode of MODES) {
    test(`${mode}: calls, & and declared functions work`, () => {
      expect(execute(`int main(void) { return later(1); } ${later}`, mode).hl).toBe(2);
      expect(execute(`int main(void) { int (*p)(int) = &later; return p(1); } ${later}`, mode).hl).toBe(2);
      expect(execute(`int later(int); int main(void) { int (*p)(int) = later; return p(1); } ${later}`, mode).hl).toBe(2);
    });
  }
});
