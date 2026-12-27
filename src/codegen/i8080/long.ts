// Runtime helpers for 32-bit values, which live in DE:HL (DE = high word).
// Binary helpers take the left operand from the stack, pushed as PUSH D,
// PUSH H, and remove it; shifts take the count in L.

const RAL = ["E", "D"].map((r) => `
    MOV   A,${r}
    RAL
    MOV   ${r},A`).join("");

const RAR = ["D", "E", "H", "L"].map((r) => `
    MOV   A,${r}
    RAR
    MOV   ${r},A`).join("");

// Byte by byte: DE:HL = left `low`/`high` DE:HL.
function bytewise(name: string, low: string, high = low): string {
  return `
${name}:
    MOV   B,H
    MOV   C,L
    POP   H
    XTHL
    MOV   A,L
    ${low}   C
    MOV   C,A
    MOV   A,H
    ${high}   B
    MOV   B,A
    POP   H
    XTHL
    MOV   A,L
    ${high}   E
    MOV   E,A
    MOV   A,H
    ${high}   D
    MOV   D,A
    MOV   H,B
    MOV   L,C
    RET
`;
}

// Carry = left < DE:HL.
function less(name: string, signed: boolean): string {
  return `
${name}:
    MOV   B,H
    MOV   C,L
    POP   H
    XTHL
    MOV   A,L
    SUB   C
    MOV   A,H
    SBB   B
    POP   H
    XTHL
    MOV   A,L
    SBB   E
    MOV   A,H
    SBB   D${signed ? `
    RAR
    XRA   H
    XRA   D
    RAL` : ""}
    RET
`;
}

function shift(name: string, step: string): string {
  return `
${name}:
    MOV   A,L
    POP   B
    POP   H
    POP   D
    PUSH  B
    ANI   31
    RZ
    MOV   B,A
.L32shift:${step}
    DCR   B
    JNZ   .L32shift
    RET
`;
}

export const LONG_HELPERS: Record<string, string> = {
  // DE:HL = (HL)
  __o_load_32: `
__o_load_32:
    MOV   E,M
    INX   H
    MOV   D,M
    INX   H
    MOV   A,M
    INX   H
    MOV   H,M
    MOV   L,A
    XCHG
    RET
`,
  // (address on the stack) = DE:HL, which is kept
  __o_store_32: `
__o_store_32:
    MOV   B,H
    MOV   C,L
    POP   H
    XTHL
    MOV   M,C
    INX   H
    MOV   M,B
    INX   H
    MOV   M,E
    INX   H
    MOV   M,D
    MOV   H,B
    MOV   L,C
    RET
`,
  // The same for 8-byte types: A fills the upper four bytes.
  __o_store_64: `
__o_store_64:
    MOV   B,H
    MOV   C,L
    POP   H
    XTHL
    MOV   M,C
    INX   H
    MOV   M,B
    INX   H
    MOV   M,E
    INX   H
    MOV   M,D
    INX   H
    MOV   M,A
    INX   H
    MOV   M,A
    INX   H
    MOV   M,A
    INX   H
    MOV   M,A
    MOV   H,B
    MOV   L,C
    RET
`,
  __o_add_32: bytewise("__o_add_32", "ADD", "ADC"),
  __o_sub_32: bytewise("__o_sub_32", "SUB", "SBB"),
  __o_and_32: bytewise("__o_and_32", "ANA"),
  __o_or_32: bytewise("__o_or_32", "ORA"),
  __o_xor_32: bytewise("__o_xor_32", "XRA"),
  __o_less_u32: less("__o_less_u32", false),
  __o_less_i32: less("__o_less_i32", true),
  // Zero flag = left equals DE:HL.
  __o_equal_32: `
__o_equal_32:
    MOV   B,H
    MOV   C,L
    POP   H
    XTHL
    MOV   A,L
    XRA   C
    MOV   C,A
    MOV   A,H
    XRA   B
    ORA   C
    MOV   C,A
    POP   H
    XTHL
    MOV   A,L
    XRA   E
    ORA   C
    MOV   C,A
    MOV   A,H
    XRA   D
    ORA   C
    RET
`,
  __o_shl_32: shift("__o_shl_32", `
    DAD   H${RAL}`),
  __o_shr_u32: shift("__o_shr_u32", `
    ORA   A${RAR}`),
  __o_shr_i32: shift("__o_shr_i32", `
    MOV   A,D
    RAL${RAR}`),
  __o_inc_32: `
__o_inc_32:
    INX   H
    MOV   A,H
    ORA   L
    RNZ
    INX   D
    RET
`,
  __o_dec_32: `
__o_dec_32:
    MOV   A,H
    ORA   L
    DCX   H
    RNZ
    DCX   D
    RET
`,
  __o_not_32: `
__o_not_32:${["L", "H", "E", "D"].map((r) => `
    MOV   A,${r}
    CMA
    MOV   ${r},A`).join("")}
    RET
`,
  __o_neg_32: `
__o_neg_32:
    CALL  __o_not_32
    CALL  __o_inc_32
    RET
`,
  // Right operand, left operand and remainder of the helpers below.
  __o_right_32: `
__o_right_32:
    DS    4
`,
  __o_left_32: `
__o_left_32:
    DS    4
`,
  __o_rest_32: `
__o_rest_32:
    DS    4
`,
  // Move the operands of the calling helper into memory.
  __o_operands_32: `
__o_operands_32:
    SHLD  __o_right_32
    XCHG
    SHLD  __o_right_32+2
    POP   D
    POP   B
    POP   H
    SHLD  __o_left_32
    POP   H
    SHLD  __o_left_32+2
    PUSH  B
    PUSH  D
    RET
`,
  // Shift __o_left_32 left by one, the top bit goes to carry. Changes A, HL.
  __o_next_bit_32: `
__o_next_bit_32:
    LHLD  __o_left_32
    DAD   H
    SHLD  __o_left_32
    LHLD  __o_left_32+2
    MOV   A,L
    RAL
    MOV   L,A
    MOV   A,H
    RAL
    MOV   H,A
    SHLD  __o_left_32+2
    RET
`,
  __o_mul_32: `
__o_mul_32:
    CALL  __o_operands_32
    LXI   H,0
    LXI   D,0
    MVI   B,32
.L32mul:
    DAD   H${RAL}
    PUSH  H
    CALL  __o_next_bit_32
    POP   H
    JNC   .L32mulskip
    PUSH  D
    XCHG
    LHLD  __o_right_32
    DAD   D
    POP   D
    LDA   __o_right_32+2
    ADC   E
    MOV   E,A
    LDA   __o_right_32+3
    ADC   D
    MOV   D,A
.L32mulskip:
    DCR   B
    JNZ   .L32mul
    RET
`,
  // __o_left_32 / __o_right_32 → DE:HL, remainder in __o_rest_32.
  __o_divide_32: `
__o_divide_32:
    LXI   H,0
    LXI   D,0
    MVI   B,32
.L32div:
    PUSH  H
    CALL  __o_next_bit_32
    POP   H${["L", "H"].map((r) => `
    MOV   A,${r}
    RAL
    MOV   ${r},A`).join("")}${RAL}
    PUSH  D
    PUSH  H${["L", "H", "E", "D"].map((r, i) => `
    LDA   __o_right_32+${i}
    MOV   C,A
    MOV   A,${r}
    ${i === 0 ? "SUB" : "SBB"}   C
    MOV   ${r},A`).join("")}
    JC    .L32divless
    INX   SP
    INX   SP
    INX   SP
    INX   SP
    LDA   __o_left_32
    ORI   1
    STA   __o_left_32
    JMP   .L32divnext
.L32divless:
    POP   H
    POP   D
.L32divnext:
    DCR   B
    JNZ   .L32div
    SHLD  __o_rest_32
    XCHG
    SHLD  __o_rest_32+2
    LHLD  __o_left_32+2
    XCHG
    LHLD  __o_left_32
    RET
`,
  __o_div_u32: `
__o_div_u32:
    CALL  __o_operands_32
    CALL  __o_divide_32
    RET
`,
  __o_mod_u32: `
__o_mod_u32:
    CALL  __o_operands_32
    CALL  __o_divide_32
    LHLD  __o_rest_32+2
    XCHG
    LHLD  __o_rest_32
    RET
`,
  // Make both operands positive.
  __o_abs_32: `
__o_abs_32:${["__o_right_32", "__o_left_32"].map((operand) => `
    LHLD  ${operand}+2
    XCHG
    LHLD  ${operand}
    MOV   A,D
    ORA   A
    CM    __o_neg_32
    SHLD  ${operand}
    XCHG
    SHLD  ${operand}+2`).join("")}
    RET
`,
  // The quotient truncates toward zero, the remainder takes the sign of the
  // dividend.
  __o_div_i32: `
__o_div_i32:
    CALL  __o_operands_32
    LDA   __o_right_32+3
    MOV   C,A
    LDA   __o_left_32+3
    XRA   C
    PUSH  PSW
    CALL  __o_abs_32
    CALL  __o_divide_32
    POP   PSW
    CM    __o_neg_32
    RET
`,
  __o_mod_i32: `
__o_mod_i32:
    CALL  __o_operands_32
    LDA   __o_left_32+3
    ORA   A
    PUSH  PSW
    CALL  __o_abs_32
    CALL  __o_divide_32
    LHLD  __o_rest_32+2
    XCHG
    LHLD  __o_rest_32
    POP   PSW
    CM    __o_neg_32
    RET
`,
  __o_call_bc: `
__o_call_bc:
    PUSH  B
    RET
`,
};
