// The built-in printf and sprintf: formats, what gets compiled in, warnings.

import { describe, expect, test } from "bun:test";
import { MODES, compile, execute } from "./run.ts";

const call = (args: string): string => `int main(void) { printf(${args}); return 0; }`;

// Every format with every value, compared with what C prints.
const WIDTHS = ["", "1", "5", "12", "-5", "-12", "05", "012", "-07", "0"];
const INTS = [0, 1, -1, 9, 10, 255, 32767, -32768, -42];
const LONGS = [0, 1, -1, 65535, 65536, 123456789, 2147483647, -2147483648];

function field(text: string, width: string): string {
  const size = Number(width.replace(/^[-0]*/, "") || 0);
  if (width.includes("-")) return text.padEnd(size);
  if (!width.startsWith("0")) return text.padStart(size);
  return text.startsWith("-") ? `-${text.slice(1).padStart(size - 1, "0")}` : text.padStart(size, "0");
}

function digits(value: number, letter: string, bits: number): string {
  if (letter === "d" || letter === "i") return String(value);
  const unsigned = BigInt.asUintN(bits, BigInt(value));
  if (letter === "u") return String(unsigned);
  return letter === "x" ? unsigned.toString(16) : unsigned.toString(16).toUpperCase();
}

for (const [prefix, bits, values] of [["", 16, INTS], ["l", 32, LONGS]] as const) {
  for (const letter of ["d", "i", "u", "x", "X"]) {
    test(`%${prefix}${letter} with widths`, () => {
      const type = prefix ? "long" : "int";
      const literal = (v: number): string => (v < 0 ? `-${-v - 1}${prefix} - 1` : `${v}${prefix}`);
      const lines = WIDTHS.map((w) => `printf("%${w}${prefix}${letter}|", v[i]);`).join(" ");
      const { output } = execute(`${type} v[] = {${values.map(literal).join(", ")}};
        int main(void) { int i; for (i = 0; i < ${values.length}; i++) { ${lines} } return 0; }`);
      expect(output).toBe(values.flatMap((v) => WIDTHS.map((w) => `${field(digits(v, letter, bits), w)}|`)).join(""));
    });
  }
}

describe("printf", () => {
  const cases: Record<string, readonly [args: string, want: string]> = {
    "strings": ['"[%s][%5s][%-5s][%2s][%3s]", "abc", "abc", "abc", "abc", ""', "[abc][  abc][abc  ][abc][   ]"],
    "characters": ['"[%c][%3c][%-3c]", 65, 66, 67', "[A][  B][C  ]"],
    "width does not stay": ['"%5d%d%-4d%d", 1, 2, 3, 4', "    123   4"],
    "mixed sizes": ['"%x %lx %u %ld %s", 255, 0xABCDEFL, 65535u, -70000L, "z"', "ff abcdef 65535 -70000 z"],
    "base does not stay": ['"%x %d %X %u", 171, 171, 171, 171', "ab 171 AB 171"],
    "percent": ['"%5d%%", 50', "   50%"],
    "a format chosen at run time": ['n ? "%d" : "%x", 26', "26"],
  };
  for (const mode of MODES) {
    for (const [name, [args, want]] of Object.entries(cases)) {
      test(`${name} [${mode}]`, () => expect(execute(`int n = 1; ${call(args)}`, mode).output).toBe(want));
    }
  }
  test("a format that is not a constant has everything", () => {
    expect(execute('char *f = "%05d %-3x| %lX %i %u"; int main(void) { printf(f, -42, 10, 0xBEEF1L, 7, 65535u); return 0; }').output)
      .toBe("-0042 a  | BEEF1 7 65535");
    expect(execute('int main(void) { char s[9]; int (*p)(char *) = puts; char *f = "%4x"; sprintf(s, f, 255); p(s); return 0; }').output).toStartWith("  ff");
  });
  test("sprintf returns the length", () => {
    const { output, hl } = execute('char s[20]; int main(void) { int n = sprintf(s, "%6lu", 4321L); printf("%s", s); return n; }');
    expect([output, hl]).toEqual(["  4321", 6]);
  });
});

describe("result of printf", () => {
  const counts = (body: string): boolean => /^__printf_count:/m.test(compile(`char *f; int c; ${body}`).asm);
  const used: Record<string, number> = {
    'int main(void) { return printf("abc%d", -12); }': 6,
    'int main(void) { int n = printf(""); return n; }': 0,
    'int main(void) { printf("abc"); return printf("%5s|%lu", "x", 70000UL); }': 11,
    'int main(void) { int n = 0; n += printf("%c", 65); n += printf("%d%%", 10); return n; }': 4,
    'int main(void) { char s[9]; int n = printf("%s", "ab"); sprintf(s, "12345"); return n; }': 2,
    'int main(void) { return printf("%d", printf("hello")); }': 1,
    'int main(void) { if (printf("ab") == 2) return 7; return 0; }': 7,
    'int main(void) { int n = (printf("a"), printf("bc")); return n; }': 2,
    'int main(void) { char *f = "%x"; return printf(f, 0xABC); }': 3,
    'int main(void) { int (*p)(char *) = printf; return p("four"); }': 4,
  };
  for (const [source, want] of Object.entries(used)) {
    for (const mode of MODES) test(`${mode}: ${source}`, () => expect(execute(source, mode).hl).toBe(want));
  }
  const unused = [
    'int main(void) { printf("a"); if (c) printf("b"); else printf("c"); return 0; }',
    'int main(void) { for (printf("a"); c; printf("b")) printf("c"); while (c) printf("d"); do printf("e"); while (c); return 0; }',
    'int main(void) { (void)printf("a"); printf("b"), printf("c"); c ? printf("d") : printf("e"); return 0; }',
    'int main(void) { switch (c) { case 1: printf("a"); default: printf("b"); } return 0; }',
    'int main(void) { printf(f, 1); return 0; }',
    'int main(void) { char s[5]; return sprintf(s, "a"); }',
  ];
  for (const source of unused) test(`not counted: ${source}`, () => expect(counts(source)).toBe(false));
  test("counted if used", () => expect(counts('int main(void) { while (printf("a") < c) ; return 0; }')).toBe(true));
});

describe("parts of printf", () => {
  const parts = (args: string): string[] => {
    const { asm } = compile(call(args));
    return ["__printf_width", "__printf_base", "__printf_putulong", "__printf_field"].filter((name) => new RegExp(`^${name}:`, "m").test(asm));
  };
  const cases: Record<string, readonly string[]> = {
    '"%d %s %c %%", 1, "a", 65': [],
    '"%u", 1': ["__printf_field"],
    '"%x", 1': ["__printf_base", "__printf_field"],
    '"%5d", 1': ["__printf_width", "__printf_field"],
    '"%ld", 1L': ["__printf_putulong", "__printf_field"],
    '"%5lx", 1L': ["__printf_width", "__printf_base", "__printf_putulong", "__printf_field"],
  };
  for (const [args, want] of Object.entries(cases)) test(args, () => expect(parts(args)).toEqual([...want]));
});

describe("printf warnings", () => {
  const cases: Record<string, string | null> = {
    '"%f", 1': "'%f' is not supported and is printed as it is",
    '"%+d", 1': "'%+d' is not supported and is printed as it is",
    '"%.2s", "abc"': "'%.2s' is not supported and is printed as it is",
    '"%*d", 5, 1': "'%*d' is not supported and is printed as it is",
    '"%hd", 1': "'%hd' is not supported and is printed as it is",
    '"100%"': "'%' is not supported and is printed as it is",
    '"%d %d", 1': "the format takes 2 arguments, but 1 given",
    '"%d", 1, 2': "the format takes 1 argument, but 2 given",
    '"hi", 1': "the format takes 0 arguments, but 1 given",
    '"%d", 1L': "'%d' takes 2 bytes, but argument 1 has 4",
    '"%d %d", 1, 40000': "'%d' takes 2 bytes, but argument 2 has 4",
    '"%ld", 1': "'%ld' takes 4 bytes, but argument 1 has 2",
    '"%s %c %d %x", "a", c, c, &c': null,
    '"%d%%", 1': null,
    'f, 1L, 2': null,
  };
  for (const [args, want] of Object.entries(cases)) {
    test(args, () => {
      expect(compile(`char c; char *f;\n${call(args)}`).warnings).toEqual(want === null ? [] : [`/a.c:2:24: printf: ${want}`]);
    });
  }
  test("sprintf", () => {
    expect(compile('char s[9];\nint main(void) { sprintf(s, "%d"); return 0; }').warnings)
      .toEqual(["/a.c:2:25: sprintf: the format takes 1 argument, but 0 given"]);
  });
  test("not for a printf of the program", () => {
    expect(compile(`int printf(char *f, ...) { return 0; } ${call('"%f"')}`).warnings).toEqual([]);
  });
});
