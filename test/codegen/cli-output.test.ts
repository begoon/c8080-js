// Files written by the command line tool.

import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simulate } from "./sim8080.ts";

const dir = mkdtempSync(join(tmpdir(), "c8080-cli-"));
afterAll(() => rmSync(dir, { recursive: true }));

function build(format: string): Uint8Array {
  writeFileSync(join(dir, "a.c"), 'int main(void) { puts("ok"); return 0; }');
  const cli = join(import.meta.dir, "../../bin/c8080.ts");
  const r = spawnSync(process.execPath, [cli, `-O${format}`, "-oa.out", "-aa.asm", "a.c"], { cwd: dir });
  expect(r.status).toBe(0);
  return new Uint8Array(readFileSync(join(dir, "a.out")));
}

for (const [format, address] of [["cpm", 0x100], ["i1080", 0x100], ["bin", 0]] as const) {
  test(`-O${format} runs when loaded at ${address.toString(16)}h`, () => {
    const memory = new Uint8Array(65536);
    memory.set(build(format), address);
    expect(simulate(memory, address).output).toBe("ok");
  });
}
