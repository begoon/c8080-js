import { describe, expect, test } from "bun:test";
import { formatTarget, parseArgs } from "../src/cli.ts";

describe("parseArgs", () => {
  test("defaults", () => {
    const o = parseArgs(["hello.c"]);
    expect(o.outputFormat).toBe("cpm");
    expect(o.sources).toEqual(["hello.c"]);
  });

  test("combined short option values (-Orks, -Ifoo)", () => {
    const o = parseArgs(["-Orks", "-Iinc", "-DARCH_SPECIALIST", "-oout.bin", "a.c"]);
    expect(o.outputFormat).toBe("rks");
    expect(o.includeDirs).toEqual(["inc"]);
    expect(o.defines).toEqual(["ARCH_SPECIALIST"]);
    expect(o.binFile).toBe("out.bin");
    expect(o.sources).toEqual(["a.c"]);
  });

  test("separated option values (-I inc)", () => {
    const o = parseArgs(["-I", "inc", "a.c"]);
    expect(o.includeDirs).toEqual(["inc"]);
  });

  test("-m is rejected: CMM is not supported", () => {
    expect(() => parseArgs(["-m", "a.c"])).toThrow("CMM (-m) is not supported");
  });

  test("-S and -G select the default calling convention", () => {
    expect(parseArgs(["a.c"]).defaultMode).toBe("global");
    expect(parseArgs(["-S", "a.c"]).defaultMode).toBe("stack");
    expect(parseArgs(["-S", "-G", "a.c"]).defaultMode).toBe("global");
  });

  test("-- ends option parsing", () => {
    const o = parseArgs(["--", "-Orks"]);
    expect(o.outputFormat).toBe("cpm");
    expect(o.sources).toEqual(["-Orks"]);
  });

  test("Radio-86RK formats target the monitor", () => {
    for (const f of ["rk", "rkr", "pki", "gam"] as const) expect(formatTarget(f)).toBe("rk86");
    for (const f of ["cpm", "iskra1080", "bin", "rks"] as const) expect(formatTarget(f)).toBe("cpm");
  });

  test("unknown option throws", () => {
    expect(() => parseArgs(["-Zfoo"])).toThrow("unrecognized command-line option '-Zfoo'");
  });
});
