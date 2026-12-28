import { describe, expect, test } from "bun:test";
import { MODES, run, runLong } from "./run.ts";

describe("unary plus", () => {
  const cases: Record<string, number> = {
    "return +5;": 5,
    "int a = 5; return +a;": 5,
    "signed char c = -5; return +c;": -5,
    "unsigned char c = 200; return +c;": 200,
    "signed char c = 1; return +c < 0;": 0,
    "int a = 7, b = 2; return a + +b - +1;": 8,
    "int a = 7; return - +a;": -7,
    "int a = 7; return + +a + +-a;": 0,
    "int a = 3; return +a++ * 10 + a;": 34,
    "unsigned char c = 1; return sizeof(+c);": 2,
    "return sizeof(+1L);": 4,
    "unsigned u = 40000; return +u > 30000;": 1,
    "int a[+3] = {+1, +2, +3}; return a[+2];": 3,
    "switch (2) { case +2: return 9; } return 0;": 9,
  };
  for (const [body, want] of Object.entries(cases)) {
    for (const mode of MODES) test(`${mode}: ${body}`, () => expect(run(`int main(void) { ${body} }`, mode)).toBe(want));
  }
  test("long", () => expect(runLong("long l = -70000; long main(void) { return +l; }")).toBe(-70000n));
  test("global initializer", () => expect(run("int g = +5; int main(void) { return g; }")).toBe(5));
});
