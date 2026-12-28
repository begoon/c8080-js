// 32-bit arithmetic. Expected values are computed with BigInt.

import { describe, expect, test } from "bun:test";
import { MODES, compile, execute, run, runLong } from "./run.ts";

const VALUES = [
  0n, 1n, -1n, 7n, 255n, 256n, 0x7fffn, 0x8000n, 0xffffn, 0x10000n, -0x8000n, -0x10000n,
  100000n, -100000n, 0x00ff00ffn, 0x7fffffffn, -0x80000000n,
];

const signed = (v: bigint): bigint => BigInt.asIntN(32, v);
const unsigned = (v: bigint): bigint => BigInt.asUintN(32, v);
const bool = (b: boolean): bigint => (b ? 1n : 0n);
const literal = (v: bigint): string => (v < 0n ? `(-${-v - 1n}L - 1)` : `${v}L`);

const ARITHMETIC: Record<string, (a: bigint, b: bigint) => bigint | null> = {
  "+": (a, b) => a + b,
  "-": (a, b) => a - b,
  "*": (a, b) => a * b,
  "/": (a, b) => (b === 0n ? null : a / b),
  "%": (a, b) => (b === 0n ? null : a % b),
  "&": (a, b) => a & b,
  "|": (a, b) => a | b,
  "^": (a, b) => a ^ b,
  "==": (a, b) => bool(a === b),
  "!=": (a, b) => bool(a !== b),
  "<": (a, b) => bool(a < b),
  "<=": (a, b) => bool(a <= b),
  ">": (a, b) => bool(a > b),
  ">=": (a, b) => bool(a >= b),
};

// All pairs in one program: a table of operands and a table of results.
function resultTable(type: string, op: string, pairs: ReadonlyArray<readonly [bigint, bigint]>): bigint[] {
  const { memory, hl } = execute(`
    ${type} left[] = {${pairs.map(([a]) => literal(a)).join(", ")}};
    ${type} right[] = {${pairs.map(([, b]) => literal(b)).join(", ")}};
    ${type} result[${pairs.length}];
    int main(void) {
      int i;
      for (i = 0; i < ${pairs.length}; i++) result[i] = left[i] ${op} right[i];
      return (int)result;
    }`);
  const view = new DataView(memory.buffer);
  return pairs.map((_, i) => BigInt(view.getInt32(hl + i * 4, true)));
}

for (const [type, convert] of [["long", signed], ["unsigned long", unsigned]] as const) {
  describe(type, () => {
    for (const [op, compute] of Object.entries(ARITHMETIC)) {
      test(`a ${op} b`, () => {
        const pairs = VALUES.flatMap((a) => VALUES.map((b) => [a, b] as const))
          .filter(([a, b]) => compute(convert(a), convert(b)) !== null);
        // In parts, to stay within the simulator's step limit.
        for (let i = 0; i < pairs.length; i += 60) {
          const part = pairs.slice(i, i + 60);
          expect(resultTable(type, op, part)).toEqual(part.map(([a, b]) => signed(compute(convert(a), convert(b))!)));
        }
      });
    }
    test("shifts", () => {
      const counts = [0n, 1n, 7n, 8n, 15n, 16n, 17n, 31n];
      const pairs = VALUES.flatMap((a) => counts.map((b) => [a, b] as const));
      for (let i = 0; i < pairs.length; i += 60) {
        const part = pairs.slice(i, i + 60);
        expect(resultTable(type, "<<", part)).toEqual(part.map(([a, b]) => signed(a << b)));
        expect(resultTable(type, ">>", part)).toEqual(part.map(([a, b]) => signed(convert(a) >> b)));
      }
    });
  });
}

describe("mixed operand types", () => {
  const types: Record<string, (v: bigint) => bigint> = {
    "char": (v) => BigInt.asIntN(8, v),
    "unsigned char": (v) => BigInt.asUintN(8, v),
    "int": (v) => BigInt.asIntN(16, v),
    "unsigned": (v) => BigInt.asUintN(16, v),
  };
  for (const [type, narrow] of Object.entries(types)) {
    test(`${type} with long`, () => {
      for (const v of [1n, 200n, 40000n, -3n]) {
        for (const op of ["+", "-", "*", "/", "<", ">=", "=="]) {
          const compute = ARITHMETIC[op]!;
          const source = (e: string): string => `long l = 70000; ${type} n = ${v}; long main(void) { return ${e}; }`;
          expect([v, op, runLong(source(`l ${op} n`))]).toEqual([v, op, signed(compute(70000n, narrow(v))!)]);
          expect([v, op, runLong(source(`n ${op} l`))]).toEqual([v, op, signed(compute(narrow(v), 70000n)!)]);
        }
      }
    });
  }
});

type Cases = Record<string, readonly [source: string, want: bigint | number]>;

function check(title: string, prelude: string, cases: Cases): void {
  describe(title, () => {
    for (const mode of MODES) {
      for (const [name, [body, want]] of Object.entries(cases)) {
        test(`${name} [${mode}]`, () => {
          expect(runLong(`${prelude}\nlong main(void) { ${body} }`, mode)).toBe(BigInt(want));
        });
      }
    }
  });
}

check("long expressions", `
struct S { char c; long v; }; struct S s; struct S *p = &s;
long g = 100000; long a[3] = {1, -2, 300000}; unsigned long u = 3000000000; int n;
int f(void) { return ++n; }`, {
  "constant": ["return 100000;", 100000],
  "negative": ["return -g;", -100000],
  "complement": ["return ~g;", -100001],
  "logical not": ["long h = 65536; return !h * 10 + !!h;", 1],
  "condition on the upper half": ["long h = 65536; if (h) return 1; return 0;", 1],
  "and, or": ["long h = 65536, z = 0; return (h && h) * 100 + (z || h) * 10 + (z && h);", 110],
  "ternary with int": ["int k = -5; return n ? g : k;", -5],
  "ternary on a long": ["long h = 65536; return h ? g : 0;", 100000],
  "loop": ["long t = 0, i; for (i = 99998; i <= 100002; i++) t += i; return t;", 500000],
  "loop past 65535": ["long i; int k = 0; for (i = 65530; i < 65540; i++) k++; return k;", 10],
  "count down": ["long i = 65537; int k = 0; while (i-- > 65530) k++; return k * 1000L + (i - 65529);", 7000],
  "pre and post increment": ["long x = 65535; long y = x++; long z = ++x; return (y - 65535) * 100 + (z - 65530) * 10 + (x - 65530);", 77],
  "decrement across zero": ["unsigned long x = 0; x--; return x == 4294967295;", 1],
  "increment an element once": ["n = 0; a[f()]++; return a[1] * 10 + n;", -9],
  "array element": ["return a[2] + a[1];", 299998],
  "long as an index": ["long i = 2; return a[i] + *(a + i);", 600000],
  "member": ["s.v = g * 3; p->v += 1; return s.v;", 300001],
  "compound with an int": ["long x = 5; x *= 30000; x -= 1; x /= 7; return x;", 21428],
  "compound on an element": ["n = 0; a[f()] -= 100000; return a[1] - n;", -100003],
  "int compound with a long": ["int k = 10; k += g; return k;", BigInt.asIntN(16, 100010n)],
  "int divided by a long": ["int k = 30000; k /= 100L; return k;", 300],
  "char element compound with a long": ["char c[2]; c[1] = 10; c[1] += 65537L; return c[1];", 11],
  "chained assignment": ["long x, y; int k; x = y = k = 70000; return x + y;", 2 * 4464],
  "assignment as a value": ["long x; return (x = 70000) + 1;", 70001],
  "element assignment as a value": ["return (a[0] = 70000) + a[0];", 140000],
  "narrowing cast": ["return (int)g;", BigInt.asIntN(16, 100000n)],
  "byte cast": ["return (unsigned char)(g + 1);", 161],
  "widening an int": ["int k = -2; return k;", -2],
  "widening an unsigned": ["unsigned k = 65534; return k;", 65534],
  "low bits of long operations": ["int k = 5; k = (g << 3) + (g & 255) - k; return k;", BigInt.asIntN(16, 800000n + 160n - 5n)],
  "high bits through a shift": ["int k = g >> 16; return k;", 1],
  "unsigned to long and back": ["return u / 1000;", 3000000],
  "unsigned comparison": ["return (u > 2000000000) * 10 + (u < 1);", 10],
  "int multiplied as a long": ["int x = 300, y = 300; return (long)x * y;", 90000],
  "switch": ["switch (g) { case 34464: return 1; case 100000: return 2; default: return 3; }", 2],
  "switch on a negative": ["long x = -1; switch (x) { case 65535: return 1; case -1: return 2; } return 3;", 2],
  "local array": ["long v[3] = {100000, g + 1}; return v[0] + v[1] + v[2];", 200001],
  "static": ["static long v = 70000; return ++v;", 70001],
  "comma": ["return (n = 1, g);", 100000],
  "sizeof": ["return sizeof(g) * 10 + sizeof(g + 1);", 44],
});

check("long parameters and results", `
long sum(long a, int b, long c) { return a + b + c; }
long twice(long v) { return v * 2; }
int upper(long v, int n) { return (int)(v >> 16) + n; }
long pick(int which, long a, long b) { return which ? a : b; }
long widen(int v) { return v; }
int narrow(long v) { return v; }
unsigned long mix(unsigned char c, unsigned long v) { return v + c; }`, {
  "last": ["return twice(100000);", 200000],
  "several": ["return sum(100000, -1, 200000);", 299999],
  "not last": ["return upper(0x20003, 5);", 7],
  "converted from int": ["int k = -3; return twice(k) + pick(1, k, 0);", -9],
  "converted from unsigned": ["unsigned k = 40000; return twice(k);", 80000],
  "converted to int": ["return widen(65538) + narrow(65539);", 5],
  "after a byte": ["return mix(255, 70000);", 70255],
  "nested calls": ["return sum(twice(50000), upper(65536, 1), sum(1, 2, twice(3)));", 100011],
  "nested in the first": ["return pick(0, twice(1), sum(twice(100000), 1, 2));", 200003],
  "by pointer": ["long (*f)(long) = twice; return f(70000) + (*f)(1);", 140002],
  "int through a long pointer call": ["long (*f)(long) = twice; int k = -4; return f(k);", -8],
});

test("recursive long function", () => {
  expect(runLong("long fact(int n) { return n < 2 ? 1 : n * fact(n - 1); } long main(void) { return fact(12); }", "stack"))
    .toBe(479001600n);
  expect(runLong("long add(long a, long b) { if (b == 0) return a; return add(a + 1, b - 1); } long main(void) { return add(65530, 9); }", "stack"))
    .toBe(65539n);
});

describe("long long", () => {
  test("is stored in 8 bytes and computed in 32 bits", () => {
    const value = (e: string): number => run(`long long v = 100000, a[2]; unsigned long long u; int k = 1;
      long long same(long long x, int y) { return x + y; }
      int main(void) { a[0] = -5; a[k] = v * 3; u = 7; ${e} }`, "global", /long long is computed in 32 bits/);
    expect(value("return a[1] == 300000 && a[0] == -5 && sizeof(v) == 8;")).toBe(1);
    expect(value("return same(v, 5) - v;")).toBe(5);
    expect(value("return ((int*)a)[2] * 10 + ((int*)a)[3];")).toBe(-11);
    expect(value("return ((int*)&u)[2] + ((int*)&u)[3] + ((int*)a)[7];")).toBe(0);
  });

  const warnings = (body: string): readonly string[] =>
    compile(`long long v, w; unsigned long u; long l; int n;\nint main(void) { ${body} return 0; }`).warnings;

  test("warns about the first operation and counts the others", () => {
    expect(warnings("v = v + 1;")).toEqual(["/a.c:2:24: long long is computed in 32 bits, larger results are wrong"]);
    expect(warnings("v = v * w + 1;")[0]).toEndWith("are wrong (and in 1 more place)");
    expect(warnings("v = v * w; v++; n = v < w;")[0]).toEndWith("are wrong (and in 2 more places)");
  });
  test("warns about constants over 32 bits", () => {
    expect(warnings("v = 4294967296;")).toEqual([
      "/a.c:2:22: 4294967296 does not fit in the 32 bits in which long long is computed"]);
    expect(warnings("static long long x = 3000000000;")).toHaveLength(1);
    expect(warnings("static long long x[2] = {0, 3000000000};")).toHaveLength(1);
  });
  for (const body of [
    "v += l;", "v -= 1;", "v = -v;", "v = ~w;", "n = v == w;", "n = v >> 3;", "l = v / 3;", "l = 1 << n; v = v << n;", "v++;", "l = (v + 1) >> 1;",
    "_Bool b = v + 1;",
  ]) {
    test(`warns: ${body}`, () => expect(warnings(body)).toHaveLength(1));
  }
  for (const body of [
    "v = w;", "v = l;", "v = 5;", "l = v + w;", "l = (long)(v * w - 3);", "u = u + 3000000000;", "u = 4000000000;", "u ^= 3000000000;",
    "n = u < 3000000000;", "n = u == 4294967295;", "u = u / 3000000000;", "if (v) n = 1;", "n = !v;", "l = v << 3;", "l = (1LL << 40) >> 38;",
    "n = sizeof(v);", "unsigned long x[2] = {1, 3000000000};",
  ]) {
    test(`does not warn: ${body}`, () => expect(warnings(body)).toEqual([]));
  }
});

test("unsigned long with a constant above LONG_MAX", () => {
  const value = (e: string): number => run(`unsigned long one = 1, big = 4000000000; int main(void) { return ${e}; }`);
  expect(value("(one < 3000000000) * 100 + (big > 3000000000) * 10 + (3000000000 >= big)")).toBe(110);
  expect(value("(big == 4000000000) * 10 + (big != 4000000000)")).toBe(10);
  expect(value("(int)(big / 3000000000) * 10 + ((unsigned long)(big % 3000000000) == 1000000000)")).toBe(11);
});

describe("printing a long", () => {
  const cases: Record<string, readonly [string, string]> = {
    "%ld": ['printf("%ld|%ld|%ld", 100000L, -2147483647L - 1, 0L);', "100000|-2147483648|0"],
    "%lu": ['unsigned long u = 4294967295; printf("%lu", u);', "4294967295"],
    "between other arguments": ['printf("%d %ld %s", 1, 70000L, "ok");', "1 70000 ok"],
    "sprintf": ['char b[20]; sprintf(b, "%ld;", 123456L); printf("%s", b);', "123456;"],
  };
  for (const mode of MODES) {
    for (const [name, [body, want]] of Object.entries(cases)) {
      test(`${name} [${mode}]`, () => {
        expect(execute(`int main(void) { ${body} return 0; }`, mode).output).toBe(want);
      });
    }
  }
  test("costs nothing without a long", () => {
    expect(compile('int main(void) { printf("%d", 1); return 0; }').asm).not.toContain("putlong");
  });
  test("too many arguments", () => {
    const { warnings } = compile(`int main(void) { printf("${"%ld".repeat(9)}", ${Array(9).fill("1L").join(", ")}); return 0; }`);
    expect(warnings).toEqual(["too many variadic arguments for printf"]);
  });
});

test("an unsigned compared with a large constant stays 16-bit", () => {
  const source = "int main(void) { unsigned u = 50000; return (u > 40000) * 10 + (u < 40000); }";
  expect(run(source)).toBe(10);
  expect(compile(source).asm).not.toContain("_32");
});
