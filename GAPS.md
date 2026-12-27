# Known gaps

What the compiler does not do yet, or does differently from C. Each entry was
checked by running a program (2026-12-27, after version 0.3.0), unless it says
otherwise. The most harmful come first.

## Wrong result without a warning

- **Recursion through a function pointer.** A function that calls itself
  through a pointer overwrites its own parameters and locals, even if it is
  `__stack`: the caller saves the frame only when it calls by name.
- **`long long` arithmetic.** Stored in 8 bytes, computed in 32 bits:
  `long long a = 4294967296; a != 0` is false.
- **Conversion to `_Bool`.** Keeps the low byte instead of testing for zero:
  `_Bool b = 256;` gives 0, C requires 1.

## Not supported

- **Struct parameters by value.** An error; pass a pointer. Plain assignment
  `a = b` copies structs correctly. Up to 0.3.0 this compiled into a program
  with wrong results.
- **Recursion in `__global` functions.** An error, as upstream: the default
  calling convention keeps parameters and locals in fixed memory. Declare the
  function `__stack` or compile with `-S`. Functions without parameters and
  locals may recurse. Up to 0.3.0 this compiled without a warning.
- **Structs returned by value.** Warning `cannot take address of call`.
- **`float` and `double`.** The types are accepted, but the values are treated
  as 16-bit integers, and a literal such as `1.5` is a syntax error.
- **Calls by pointer with more than one argument.** Warning; the other
  arguments belong to slots of a callee that is not known at the call.
- **`printf` formats.** Only `%d`, `%s`, `%c`, `%%`, and `%ld` / `%lu` when a
  `long` is passed. `%u`, `%x`, widths and the rest are printed as they are.
- **Variadic arguments over 16 words.** Warning; a `long` takes two words.
- **CMM.** `-m` is an error; `CMM.md` describes the language.

## Output formats and runtime

- **Iskra 1080 (`-Oi1080`).** The file lacks the 22-byte `ISKRA1080` header
  (`MANUAL.md` §14). Found by reading upstream's code, not tested on a machine.
- **Zeroed variables take space in the file.** Uninitialized globals are zero
  because the zeros are stored in the program: `char big[1000]` adds 1000
  bytes. Upstream leaves them out and clears them at startup (`__init` in
  `include/c8080/internal.c`, not wired in here). For the same reason a
  program restarted without reloading keeps its old values.
- **Upstream's stdlib in assembler.** Most of `include/string_h/*.c` is
  sjasmplus code inside `asm { }`, which asm8080 does not accept
  (`label = value` against `label: EQU value`). Files in plain C work.
  Not rechecked for 0.3.0.

## Code quality

- **8-bit operations.** `char` arithmetic goes through the 16-bit `HL`; using
  the `A` register would be shorter. Results are correct.
