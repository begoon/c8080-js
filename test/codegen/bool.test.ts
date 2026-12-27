// Conversion to _Bool gives 1 for every value except zero.

import { describe, expect, test } from "bun:test";
import { MODES, compile, execute, run } from "./run.ts";

const PRELUDE = `
struct S { char c; _Bool b; };
struct S s; struct S *p = &s;
int word = 256, zero; long wide = 65536; int *null; int array[2];
_Bool g = 256, h = 0, w = 65536, a = array, t = "", many[3] = {512, 0, -1};
_Bool id(_Bool b) { return b; }
_Bool ret(int n) { return n; }
_Bool retLong(long n) { return n; }
int first(_Bool b, int n) { return b * 10 + n; }
int calls(void) { return ++zero; }
`;

const CASES: Record<string, readonly [body: string, want: number]> = {
  "constant": ["_Bool b = 256; return b;", 1],
  "zero": ["_Bool b = 0; return b;", 0],
  "int variable": ["_Bool b = word; return b;", 1],
  "long variable": ["_Bool b = wide; return b;", 1],
  "zero variables": ["_Bool b = 1, c = 1; b = zero; c = null; return b * 10 + c;", 0],
  "negative char": ["char c = -128; _Bool b = c; return b;", 1],
  "pointer": ["_Bool b = &word; _Bool c = p; return b + c;", 2],
  "assignment and its value": ["_Bool b; int n = (b = word); return n * 10 + b;", 11],
  "assignment to an int": ["_Bool b; int n; n = b = 512; return n;", 1],
  "member and element": ["_Bool v[2]; v[1] = word; p->b = wide; s.c = 3; return v[1] * 100 + s.b * 10 + s.c;", 113],
  "cast": ["return (_Bool)word * 100 + (_Bool)wide * 10 + (_Bool)zero;", 110],
  "constant cast": ["return (_Bool)256 + (_Bool)65536 + (_Bool)0 + sizeof(char[(_Bool)512]);", 3],
  "globals": ["return g * 1000 + h * 100 + w * 10 + many[0] + many[1] + many[2];", 1012],
  "addresses in globals": ["return a * 10 + t;", 11],
  "local array and struct": ["_Bool v[3] = {256, word, 0}; struct S r = {1, 1024}; return v[0] * 1000 + v[1] * 100 + v[2] * 10 + r.b;", 1101],
  "static local": ["static _Bool b = 256; static _Bool c = array; return b * 10 + c;", 11],
  "parameter": ["return id(word) * 10 + id(wide);", 11],
  "parameter before another": ["return first(word, 5);", 15],
  "parameter kept during a call": ["return first(word, calls());", 11],
  "result": ["return ret(word) * 100 + retLong(wide) * 10 + ret(0);", 110],
  "call by pointer": ["int (*f)(_Bool) = id; return f(word) * 10 + f(zero);", 10],
  "variadic": ['_Bool b = word; char s[9]; sprintf(s, "%d%d", b, 7); return (s[0] - 48) * 10 + s[1] - 48;', 17],
  "compound": ["_Bool b = 0; b += word; _Bool c = 1; c -= 1; _Bool d = 1; d += wide; return b * 100 + c * 10 + d;", 101],
  "compound on a member": ["s.b = 0; s.b += word; int n = s.b; s.b <<= 8; n = n * 10 + s.b; s.b -= 1; return n * 10 + s.b;", 110],
  "compound with a long on a member": ["s.b = 0; s.b |= wide; return s.b;", 1],
  "increment": ["_Bool b = 0; b++; b++; ++b; return b * 10 + ++b;", 11],
  "increment result": ["_Bool b = 0; int n = b++; return n * 100 + b++ * 10 + b;", 11],
  "decrement toggles": ["_Bool b = 0; int n = b--; n = n * 10 + b; n = n * 10 + b--; return n * 10 + b;", 110],
  "increment a member": ["s.b = 1; int n = s.b++; n = n * 10 + s.b; n = n * 10 + --s.b; return n * 10 + --s.b;", 1101],
  "arithmetic is done in int": ["_Bool b = 1, c = 1; return b + c + ~b;", 0],
  "side effects happen once": ["_Bool b = calls(); return b * 10 + zero;", 11],
};

describe("_Bool", () => {
  for (const mode of MODES) {
    for (const [name, [body, want]] of Object.entries(CASES)) {
      test(`${name} [${mode}]`, () => expect(run(`${PRELUDE}\nint main(void) { ${body} }`, mode)).toBe(want));
    }
  }
  test("a comparison is stored without another test", () => {
    const code = (type: string): number =>
      compile(`int n; ${type} b; int main(void) { b = n < 5; return 0; }`).asm.split("\n").length;
    expect(code("_Bool")).toBe(code("char"));
  });
  test("a cast in a global initializer is applied first", () => {
    expect(run("_Bool b = (int)65536; int main(void) { return b; }")).toBe(0);
    expect(run("long n = (int)40000; int main(void) { return n < 0; }")).toBe(1);
  });
  test("printing", () => {
    expect(execute('int n = 512; int main(void) { _Bool b = n; printf("%d", b); return 0; }').output).toBe("1");
  });
});
