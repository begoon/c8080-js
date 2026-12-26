#!/usr/bin/env node
import { parseArgs, formatExtension, formatTarget } from "../src/cli.ts";
import { NodeFileSystem } from "../src/frontend/node-fs.ts";
import { Preprocessor } from "../src/frontend/preprocessor.ts";
import { Lex } from "../src/frontend/lex.ts";
import { Parser } from "../src/frontend/parser.ts";
import { collectReferencedNames, isExternDeclaration } from "../src/frontend/walk.ts";
import { dumpProgram } from "../src/util/dump.ts";
import { compileProgram } from "../src/codegen/i8080/compile.ts";
import { wrapForFormat } from "../src/formats/wrap.ts";
import { dirname, resolve as pathResolve, basename } from "node:path";
import { existsSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { asm, AsmError } from "asm8080";

function usage(): void {
  console.log(`Usage: c8080 [options] file1.c file2.c ...
Options:
  -m         Compile CMM language
  -I<path>   Add include directory
  -Da        Set #define a 1
  -Da=b      Set #define a b
  -Da(b)c    Set #define a(b) c
  -S         __stack by default
  -G         __global by default
  -o<file>   Set name for output binary file
  -a<file>   Set name for output assembler file
  -V         Print expression tree after parsing
  -W         Print expression tree after compilation
  --         Last option

Output formats (-O<fmt>):
  -Ocpm      CP/M .bin at ORG 0x0100 (default)
  -Oi1080    Iskra 1080 Tartu .bin at ORG 0x0100
  -Obin      Raw assembled bytes, no wrapper
  -Orks      Specialist tape envelope
             (start_lo start_hi end_lo end_hi + payload + 16-bit cksum)
  -Ork       Radio-86RK tape .rk  (start_hi start_lo end_hi end_lo + payload + E6 cksum)
  -Orkr      Radio-86RK tape .rkr (same structure as .rk)
  -Opki      Radio-86RK .pki (E6 sync + .rk layout)
  -Ogam      Radio-86RK .gam (same as .pki)`);
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.length === 0) { usage(); return 0; }

  try {
    const opts = parseArgs(argv);
    if (opts.sources.length === 0) { usage(); return 0; }

    const selfDir = dirname(fileURLToPath(import.meta.url));
    const bundledInclude = pathResolve(selfDir, "..", "include");
    const includeDirs = [...opts.includeDirs];
    if (existsSync(bundledInclude)) includeDirs.push(bundledInclude);

    // Auto-add include/arch/<arch> for every -DARCH_* define.
    for (const d of opts.defines) {
      const match = /^ARCH_([A-Za-z0-9_]+)(?:=.*)?$/.exec(d);
      if (match && existsSync(bundledInclude)) {
        const archDir = pathResolve(bundledInclude, "arch", match[1]!.toLowerCase());
        if (existsSync(archDir)) includeDirs.push(archDir);
      }
    }

    const defines = [...opts.defines, "__C8080_COMPILER"];
    if (opts.cmm) defines.push("__CMM");

    const pp = new Preprocessor({ fs: new NodeFileSystem(), includeDirs, defines });
    for (const src of opts.sources) pp.openFile(src);
    const parserOptions = { defaultMode: opts.defaultMode };
    const parser = new Parser(new Lex(pp), parserOptions);
    const program = parser.parseProgram();
    const warnings = [...pp.warnings];

    // Follow __link("file.c") attributes — parse those files too and merge their
    // functions/globals into the program.
    const seen = new Set<string>(opts.sources.map((s) => pathResolve(s)));
    const allFns = [...program.functions];
    const allGlobals = [...program.globals];
    const allLinks = new Map<string, { rel: string; sourceFile: string }>(parser.functionLinks);
    // Already defined functions and variables — don't re-link.
    const defined = new Set<string>();
    const noteDefinitions = (p: typeof program): void => {
      for (const f of p.functions) if (f.body !== null) defined.add(f.name);
      for (const g of p.globals) if (!isExternDeclaration(g)) defined.add(g.name);
    };
    noteDefinitions(program);
    const queue = [...collectReferencedNames(program)];
    const considered = new Set<string>();
    while (queue.length > 0) {
      const name = queue.shift()!;
      if (considered.has(name)) continue;
      considered.add(name);
      if (defined.has(name)) continue;
      const link = allLinks.get(name);
      if (!link) continue;
      const resolved = resolveLinked(link.rel, link.sourceFile, includeDirs);
      if (resolved === null || seen.has(resolved)) continue;
      seen.add(resolved);
      try {
        const subPp = new Preprocessor({ fs: new NodeFileSystem(), includeDirs, defines });
        subPp.openFile(resolved);
        const subParser = new Parser(new Lex(subPp), parserOptions);
        const subProgram = subParser.parseProgram();
        warnings.push(...subPp.warnings);
        noteDefinitions(subProgram);
        allFns.push(...subProgram.functions);
        allGlobals.push(...subProgram.globals);
        for (const [n, l] of subParser.functionLinks) if (!allLinks.has(n)) allLinks.set(n, l);
        for (const n of collectReferencedNames(subProgram)) queue.push(n);
      } catch (e) {
        console.error(`warning: __link for '${name}' ('${link.rel}') failed to parse: ${(e as Error).message}`);
      }
    }
    const finalProgram = { ...program, functions: allFns, globals: allGlobals };

    if (opts.printTreeBeforeOpt) {
      console.log(dumpProgram(finalProgram));
      return 0;
    }

    // CP/M + Iskra expect code at ORG 0x0100 (TPA). All other formats (bare
    // bin, rks, and the RK86 tape envelopes) use ORG 0.
    const org = opts.outputFormat === "cpm" || opts.outputFormat === "iskra1080" ? 0x0100 : 0;
    const { asm: asmSource, warnings: compileWarnings } = compileProgram(finalProgram, {
      org, target: formatTarget(opts.outputFormat),
    });
    warnings.push(...compileWarnings);
    for (const w of warnings) console.error(`warning: ${w}`);

    const firstSource = opts.sources[0]!;
    const base = basename(firstSource).replace(/\.[^.]+$/, "");
    const asmPath = opts.asmFile ?? `${base}.asm`;
    const binPath = opts.binFile ?? `${base}.${formatExtension(opts.outputFormat)}`;

    writeFileSync(asmPath, asmSource);

    // Assemble in-process via the asm8080 library (replaces shelling out to
    // `bunx asm8080`, so the published package works on plain Node).
    let sections;
    try {
      sections = asm(asmSource);
    } catch (e) {
      if (e instanceof AsmError) {
        console.error(`${asmPath}:${e.line}:${e.column}: error: ${e.message}`);
        return 1;
      }
      throw e;
    }
    if (sections.length === 0) {
      console.error("asm8080 produced no output sections");
      return 1;
    }
    const sorted = [...sections].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i]!.start <= sorted[i - 1]!.end) {
        console.error(`error: sections overlap (${hex4(sorted[i - 1]!.start)}-${hex4(sorted[i - 1]!.end)} and ${hex4(sorted[i]!.start)}-${hex4(sorted[i]!.end)})`);
        return 1;
      }
    }
    // For `.bin` (CP/M/Iskra), keep the zero-fill from address 0 so the file
    // loads at 0x0100. For the RK86 tape formats, pack tight from the
    // first-section start.
    const firstStart = sorted[0]!.start;
    const maxEnd = sorted[sorted.length - 1]!.end;
    const bufOrigin = (opts.outputFormat === "cpm" || opts.outputFormat === "iskra1080" || opts.outputFormat === "bin")
      ? 0
      : firstStart;
    const buf = new Uint8Array(maxEnd - bufOrigin + 1);
    for (const s of sections) buf.set(s.data, s.start - bufOrigin);
    const payload = wrapForFormat(buf, firstStart, maxEnd, opts.outputFormat);
    writeFileSync(binPath, payload);
    console.log("Done");
    return 0;
  } catch (e) {
    console.error((e as Error).message);
    console.error("Compilation terminated due to error");
    return 1;
  }
}

function resolveLinked(rel: string, sourceFile: string, includeDirs: readonly string[]): string | null {
  // Try relative to the declaring source file's directory first (c8080 semantics).
  const localCandidate = pathResolve(dirname(sourceFile), rel);
  if (existsSync(localCandidate)) return localCandidate;
  for (const dir of includeDirs) {
    const candidate = pathResolve(dir, rel);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function hex4(n: number): string { return n.toString(16).padStart(4, "0").toUpperCase(); }

process.exit(await main());
