import { describe, expect, test } from "bun:test";
import { MODES, run } from "./run.ts";

describe("comma operator", () => {
  const cases: Record<string, number> = {
    "a = 1, b = 2; return a * 10 + b;": 12,
    "return a = 4, a + 1;": 5,
    "if (a = 1, b) return 1; return 2;": 2,
    "while (a++, a < 5) b++; return b;": 4,
    "do b++; while (a++, a < 5); return b;": 5,
    "switch (a = 3, a) { case 3: return 7; } return 0;": 7,
    "int t[3] = {5, 6, 7}; return t[a = 1, a + 1];": 7,
    "for (a = 1, b = 5; a < b; a++, b--) ; return a;": 3,
    "return add(1, (a = 2, a));": 3,
  };
  for (const [body, want] of Object.entries(cases)) {
    for (const mode of MODES) {
      test(`${mode}: ${body}`, () => expect(run(`int a; int b; int add(int x, int y) { return x + y; } int main(void) { ${body} }`, mode)).toBe(want));
    }
  }
});
