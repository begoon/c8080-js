# Working notes for agents on c8080-js

TypeScript port of Aleksey Morozov's c8080 compiler (C → Intel 8080).
`MANUAL.md` is upstream's Russian reference, vendored verbatim — treat it
as the authoritative spec for language semantics, the `__global` ABI,
CMM, and the tape formats (§5 / §11 / §14 are the most-cited sections).

Upstream is <https://github.com/alemorf/c8080>. Last reviewed up to commit
`c1c443f` (2026-07-19); start the next catch-up from there. Its optimizer,
register-allocation and stdlib commits have no counterpart here: the codegen
is our own and the stdlib is not bundled.

## Layout

```
bin/c8080.ts              CLI entry (shebang #!/usr/bin/env node)
src/
  cli.ts                  arg parsing, OutputFormat, formatExtension
  frontend/
    tokenizer.ts          character-level tokenizer
    preprocessor.ts       #include, #define, #if, # and ##. Macro args
                          are expanded lazily in the scope of the call
                          (see Scope), so M(M(1)) works
    lex.ts                token stream with lookahead
    parser.ts             recursive-descent C parser, __link capture,
                          tracks variadic on CFunction
    symbols.ts            scoped symbol table
    types.ts              exprType, sizeOf, foldConst — the only place
                          for typing and constant folding
    check.ts              errors for C that would compile into wrong code:
                          struct arguments, recursion in __global functions
                          (a warning if only possible through a pointer),
                          functions used as pointers before their declaration
    check-long-long.ts    warnings where 32 bits are not enough for long long
    initializer.ts        brace elision, array lengths, element offsets
    walk.ts               AST traversal, referenced-name collection
    ast.ts                CNode / CType / CVariable / CFunction
    fs.ts                 FileSystem interface + MemoryFileSystem
    node-fs.ts            NodeFileSystem (separate so browser bundle
                          doesn't pull node:fs — do NOT merge back)
  codegen/i8080/compile.ts   AST → Intel-syntax 8080 asm
  codegen/i8080/long.ts      runtime helpers for 32-bit values
  runtime/
    printf.ts             embedded mini printf/sprintf C source; all but
                          %d %s %c is under #ifdef __PRINTF_*
    printf-format.ts      reads format strings: which parts a program needs,
                          warnings for wrong calls
    link.ts               auto-injects printf source when printf is
                          called but not user-defined; called by
                          compileProgram before codegen
  formats/
    rks.ts                custom Specialist tape envelope
    wrap.ts               dispatches to wrapRks / asm8080's wrapRk86File
docs/                     browser playground (index.html, style.css,
                          playground.ts → playground.js). conf.js holds
                          an optional `window.c8080EmulatorUrl` override
                          for same-origin emulators.
test/                     bun:test e2e (compile + asm8080 + sim) + unit;
                          codegen/run.ts has the helpers for new e2e tests
```

## How to run things

```
just test          # bun test + tsc --noEmit — CI runs exactly this
just build         # bun build → dist/c8080.js (published binary)
just build-playground
just serve-playground  # http://localhost:8733
just bump [patch|minor|major]   # sets the version in package.json
just tag           # pushes vX.Y.Z; CI publishes to npm (see RELEASING.md)
```

The CLI is published to npm as `c8080` and works on plain Node (no Bun
required) — only dist/c8080.js ships. Don't reintroduce any
`import { $ } from "bun"` or `bunx` subprocess calls in runtime code;
use the `asm8080` JS API (`asm()`, `AsmError`, `wrapRk86File`).

## ABI facts you need to know

- **`__global` (default).** Every function gets fixed static slots:
  `__s_<func>`, `__a_N_<func>`, `__l_N_<func>`. Caller writes args
  `0..N-2` via `SHLD __a_K_callee`, puts the last in `HL`, then `CALL`.
  Callee prologue `SHLD`s `HL` into the last-param slot. Small and fast
  but cannot recurse (slots are static).
- **`__stack`.** Recursion-capable. Callee body is unchanged from
  `__global` — recursion is enforced at the caller: `LHLD+PUSH` every
  word of the callee's `__s_<func>` frame, fill new args, `CALL`, `XCHG`
  to stash the return value, `POP`/`SHLD` the words back in LIFO order,
  `XCHG` return into `HL`. Frames are padded to an even size. `-S` makes
  this the default mode.
- **Pointers to `__stack` functions** hold `__p_<func>`, an entry that saves the
  frame, calls the function and restores the frame, since a caller through a
  pointer cannot. Emitted only if the address is taken.
- **Argument order.** Slots are shared by all calls of a function, so
  when a later argument contains a call (or the function calls itself),
  arguments wait on the CPU stack until all are evaluated.
- **Calls by pointer.** At most one argument, in `HL`: the other slots
  belong to a callee that isn't known at the call site.
- **Variadic (`...`).** Caller stashes extras into a global
  `__va_args[]` word array before CALL; declared params still follow
  the `__global` convention. Mini printf / sprintf use this.
- **Static locals.** Stored as globals named `__v_N_<func>`, outside the
  function's frame, so `__stack` calls don't save and restore them.
- **Reserved names.** `HIGH` and `LOW` (any case) are asm8080 operators, so
  C names spelled that way get an `__n_` prefix in the asm. Labels ignore
  case, so of `foo` and `Foo` the second becomes `__n1_Foo` (`SymbolNames`).
- **32-bit values** live in `DE:HL` (DE = high word), as in upstream: results,
  and the last parameter if it is a `long`. Other `long` parameters take 4
  bytes in the frame, and two words in `__va_args`. Helpers take the left
  operand from the stack. `compileWord` computes only the low word where the
  rest would be dropped.

- **Target.** Built-in `putchar` / `puts` call BDOS by default and the
  Radio-86RK monitor (`0F809h`, LF sent as CR LF) with
  `compileProgram(..., { target: "rk86" })`: the playground and the
  `rk` / `rkr` / `pki` / `gam` formats. There a return from `main` jumps to
  the monitor prompt (`0F86Ch`). `rks` (Specialist) still gets BDOS.

## Divergences from upstream c8080

Record any new divergence here so the reason survives refactors.

- **Calls by pointer to `__global` functions.** Upstream rejects them;
  we allow zero or one argument, which our ABI passes in `HL`.
- **`#` and `##` follow standard C.** Upstream stringifies nested
  parameters by name and allows no spaces around `##`.
- **No CMM.** `-m` is an error; `CMM.md` describes the language.
- **`-DNAME` defines `1`**, as in gcc; upstream defines an empty macro.

## Conventions

- **No `Co-Authored-By:` trailers** in commit messages. Ever.
- **Tests are the contract.** Every codegen change lands with an e2e
  test that assembles (via asm8080) and runs on `test/codegen/sim8080.ts`.
  If the codegen emits a new opcode, teach sim8080 about it in the same
  commit.
- **Indent instructions 4 spaces, labels column 0** in emitted asm.
  `formatOperands` adds `, ` after every comma. Inline-asm blocks are
  re-indented to 4 spaces except for bareword labels.
- **asm8080 quirks.** Intel hex literals look like `0F818h` (digit-
  prefixed). The parseAsm tokenizer has special handling to keep
  adjacent tokens un-split so that form survives.
- **Commit trailers: none.** Just the body.

## Known gaps (full list, checked by running: `GAPS.md`)

- 8-bit register-direct codegen (perf; correctness already fine)
- Variadic args over 16 words (fixed `__va_args[16]`) are a warning
- Struct pass-by-value / return-by-value in function signatures (a
  struct parameter or argument is an error)
- `long long` is stored in 8 bytes but computed in 32 bits, with a warning; `float` and
  `double` are not supported
- `-Oi1080` lacks the 22-byte `ISKRA1080` header (MANUAL.md §14)
- Uninitialized globals are zero, but the zeros are stored in the file:
  `__init` / bss zeroing from `include/c8080/internal.c` is not wired in
