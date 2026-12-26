// Programs for the Radio-86RK, which has a monitor instead of BDOS.

import { describe, expect, test } from "bun:test";
import { asm as assemble } from "asm8080";
import { MemoryFileSystem } from "../../src/frontend/fs.ts";
import { Preprocessor } from "../../src/frontend/preprocessor.ts";
import { Lex } from "../../src/frontend/lex.ts";
import { Parser } from "../../src/frontend/parser.ts";
import { compileProgram } from "../../src/codegen/i8080/compile.ts";
import { simulate } from "./sim8080.ts";

function run(src: string): { asm: string; output: string } {
  const pp = new Preprocessor({ fs: new MemoryFileSystem({ "/a.c": src }) });
  pp.openFile("/a.c");
  const { asm } = compileProgram(new Parser(new Lex(pp)).parseProgram(), { org: 0, target: "rk86" });
  const image = new Uint8Array(0x10000);
  for (const s of assemble(asm)) image.set(s.data, s.start);
  return { asm, output: simulate(image, 0).output };
}

describe("rk86 target", () => {
  test("printf, puts and putchar print through the monitor", () => {
    const { asm, output } = run(`
      int main(void) { printf("%d %s", -42, "ab"); puts("cd"); putchar('!'); return 0; }
    `);
    expect(output).toBe("-42 abcd!");
    expect(asm).not.toMatch(/CALL\s+5\b/);
  });

  test("a newline is sent as CR LF", () => {
    expect(run(`int main(void) { puts("a\\nb"); putchar('\\n'); printf("c\\n"); return 0; }`).output)
      .toBe("a\r\nb\r\nc\r\n");
  });

  test("puts of an empty string prints nothing", () => {
    expect(run(`int main(void) { puts(""); return 0; }`).output).toBe("");
  });

  test("returning from main goes to the monitor prompt", () => {
    const { asm } = run(`int main(void) { return 0; }`);
    expect(asm).toMatch(/CALL\s+main\n\s+JMP\s+0F86Ch/);
  });

  test("a user putchar still wins", () => {
    const { asm, output } = run(`
      int putchar(int c) { asm { MVI C, 42
        CALL 0F809h } return 0; }
      int main(void) { printf("xyz"); return 0; }
    `);
    expect(output).toBe("***");
    expect(asm).not.toContain("__o_rk86_putc");
  });
});
