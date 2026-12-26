# CMM

CMM is a second language of the upstream c8080 compiler, turned on with `-m`.
It is assembly written in C syntax: registers are variables, a statement
becomes one or a few 8080 instructions, and what the CPU cannot do directly is
meant to be a compile error.

**c8080-js does not implement CMM.** See [Status in c8080-js](#status-in-c8080-js).

This describes upstream at commit `c1c443f`. Statements about what compiles
were checked by building that compiler and running it. Upstream's own
reference is `include/cmm.h`; [MANUAL.md](MANUAL.md) §6 and §13 cover the
language and its code generator. Upstream emits Z80 mnemonics for sjasmplus;
8080 mnemonics are used here.

## Registers and assignment

A program starts with `#include "cmm.h"`. The names `a b c d e h l` (8 bits)
and `bc de hl sp` (16 bits) are the CPU registers.

| CMM | 8080 |
|---|---|
| `a = b;` | `MOV A,B` |
| `a = 5;` | `MVI A,5` |
| `a = *hl;` / `*hl = a;` | `MOV A,M` / `MOV M,A` |
| `a = *de;` / `*de = a;` | `LDAX D` / `STAX D` (also `bc`) |
| `hl = 0x1234;` | `LXI H,1234h` |
| `hl = &v;` | `LXI H,v` |
| `a = v;` / `v = a;` | `LDA v` / `STA v` |
| `hl = w;` / `w = hl;` | `LHLD w` / `SHLD w` |
| `sp = hl;` | `SPHL` |

Assignments chain, left operand last: `v = a = 7;` is `MVI A,7`, `STA v`, and
`c = ((a = *hl) += c);` is `MOV A,M`, `ADD C`, `MOV C,A`.

## Arithmetic

| CMM | 8080 |
|---|---|
| `a += b;` `a -= b;` | `ADD B` `SUB B` |
| `a &= b;` `a \|= b;` `a ^= b;` | `ANA B` `ORA B` `XRA B` |
| `a += 5;` `a += *hl;` | `ADI 5` `ADD M` |
| `carry_add(a, b);` `carry_sub(a, b);` | `ADC B` `SBB B` |
| `hl += de;` | `DAD D` |
| `hl *= 16;` `hl <<= 4;` | `DAD H` four times |
| `a *= 16;` `a <<= 4;` | `ADD A` four times |
| `b++;` `b--;` `hl++;` `hl--;` | `INR B` `DCR B` `INX H` `DCX H` |
| `cyclic_rotate_left(a, n);` `cyclic_rotate_right(a, n);` | `RLC` / `RRC`, `n` times |
| `carry_rotate_left(a, n);` `carry_rotate_right(a, n);` | `RAL` / `RAR`, `n` times |
| `invert(a);` `daa();` `set_flag_c();` | `CMA` `DAA` `STC` |

## Stack, ports and the rest

| CMM | 8080 |
|---|---|
| `push(bc, a);` | `PUSH B`, `PUSH PSW` |
| `pop(bc, a);` | `POP PSW`, `POP B` (reverse order) |
| `push_pop(bc) { ... }` | `PUSH B`, body, `POP B` |
| `swap(hl, de);` `swap(hl, *sp);` | `XCHG` `XTHL` |
| `a = in(16);` `out(16, a);` | `IN 16` `OUT 16` |
| `enable_interrupts();` `disable_interrupts();` `nop();` | `EI` `DI` `NOP` |

`asm("...")` works inside and outside functions; `asm(" .org 0xF800");` sets
the address of what follows.

## Conditions and control flow

A condition is a flag, `flag_z flag_nz flag_c flag_nc flag_m flag_p flag_pe`,
or a comparison of `a`:

| CMM | 8080 |
|---|---|
| `if (flag_z) return;` | `RZ` |
| `if (flag_c) Print();` | `CC Print` |
| `if (flag_z) return Print();` | `JZ Print` |
| `return Print();` | `JMP Print` |
| `if (a == 0) return;` | `ORA A`, `RZ` |
| `if (a < 5) return;` | `CPI 5`, `RC` |
| `compare(a, 5);` | `CPI 5` |

Code in the parentheses of a flag runs first: `while (flag_nz(b--))` is
`DCR B`, `JNZ`. `for`, `do ... while`, `break`, `continue` and `goto` work.

## Functions

Functions have no real parameters or locals. In `PrintHexNibble(a)` the
argument generates no code and only tells the reader which register is used.
An argument with an effect runs before the call: `Print(hl = text)` loads `HL`.
Such functions are declared with `(...)`.

The compiler adds the final `RET`, turns a final `CALL` into `JMP`, and drops
that `JMP` when its target is the next function:

```c
void PrintHexByte(...) {
    push_pop(a) {                    // PUSH PSW
        cyclic_rotate_right(a, 4);   // RRC x4
        PrintHexNibble(a);           // CALL PrintHexNibble
    }                                // POP PSW
    PrintHexNibble(a);               // no code: runs into the next function
}

void PrintHexNibble(...) { /* ... */ }
```

This is from upstream's Micro-80 firmware (`examples/micro80/micro80.c`), about
1,800 lines of CMM.

## Compared with C

A loop copying `n` bytes. In CMM, with the count in `b`:

```c
do { *de = a = *hl; hl++; de++; } while (flag_nz(b--));
```

In C, with the default `__global` convention:

```c
do { *d++ = *s++; } while (--n);
```

| Upstream output | Size with `RET` | Cycles per byte |
|---|---|---|
| CMM | 9 bytes | 39 |
| C | 33 bytes | 143 |

Counted by hand from the generated assembly. The price is tracking every
register yourself, with no register allocation or type safety.

## Rejected by design

| Code | Reason |
|---|---|
| `b = c + d;` `a = b + 1;` | no such instruction: use `a = c; a += d; b = a;` |
| `b += c;` | 8-bit arithmetic only works on `a` |
| `de = hl;` | no such instruction: use `d = h; e = l;` |
| `if (b == 1)` | only `a` can be compared |
| `if (a > 5)` | only `<`, `>=`, `==` and `!=` |

## Upstream problems

Seen at `c1c443f`:

- `hl -= de;` compiles to `DAD D`, which adds, without an error.
- `while (...)` is documented but fails with "unsupported node WHILE".
- `return hl();`, documented as `PCHL`, fails with "can't call \_\_global
  functions by pointer". Upstream's example `cmm_jp_hl` fails the same way.
- `halt();` is documented but not implemented: the assembler reports an
  unknown label.
- `out(a, port)` is the documented order; only `out(port, a)` compiles.
- A local variable, such as `int i;`, crashes the compiler.

## Status in c8080-js

`-m` is accepted but only defines `__CMM`. The source is then compiled as
ordinary C, so with `cmm.h` included `a = b;` copies one memory variable to
another. A simple program prints "Done" and gets wrong code without a warning;
`push_pop` gives the warning "unhandled statement kind 'pushPop'".

Supporting CMM would take a separate code generator next to
`src/codegen/i8080/compile.ts`. Upstream's is about 1,100 lines of C++.
