// Syntax colouring for the playground: C source and 8080 assembler, as HTML
// with <span class="t-..."> around the coloured parts. The text itself is
// kept exactly, so the coloured copy lines up with the editor under it.

const escape = (s: string) => s.replace(/[&<>]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"));
const span = (cls: string, s: string) => `<span class="t-${cls}">${escape(s)}</span>`;

const words = (s: string) => new Set(s.split(" "));

const C_KEYWORDS = words(
    "auto break case const continue default do else enum extern for goto if inline register restrict return sizeof static struct switch typedef union volatile while _Bool _Static_assert asm __asm __naked __clobbers __at",
);
const C_TYPES = words("char short int long signed unsigned void float double bool size_t uint8_t uint16_t uint32_t int8_t int16_t int32_t va_list");

// One C token per match, longest first: comments, #include with its file,
// other preprocessor directives, strings and characters, numbers, words.
const C_TOKEN = /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|^[ \t]*#[ \t]*include[ \t]*<[^>\n]*>?|^[ \t]*#[ \t]*\w*|"(?:\\[\s\S]|[^"\\\n])*"?|'(?:\\[\s\S]|[^'\\\n])*'?|\b(?:0[xX][0-9a-fA-F]+|\d+)[uUlL]*\b|[A-Za-z_]\w*/gm;

export function highlightC(text: string): string {
    let out = "";
    let at = 0;
    for (const m of text.matchAll(C_TOKEN)) {
        const s = m[0];
        out += escape(text.slice(at, m.index));
        at = m.index + s.length;
        const c = s[0];
        if (c === "/") out += span("com", s);
        else if (/^[ \t]*#/.test(s)) {
            const file = s.indexOf("<");
            out += file < 0 ? span("pp", s) : span("pp", s.slice(0, file)) + span("str", s.slice(file));
        } else if (c === '"' || c === "'") out += span("str", s);
        else if (/[0-9]/.test(c)) out += span("num", s);
        else if (C_KEYWORDS.has(s)) out += span("kw", s);
        else if (C_TYPES.has(s)) out += span("type", s);
        else if (/^\s*\(/.test(text.slice(at, at + 40))) out += span("fn", s);
        else out += escape(s);
    }
    return out + escape(text.slice(at));
}

const DIRECTIVES = words("org db dw ds dd equ end defb defw defs if else endif endm macro include public extern section");
const REGISTERS = words("a b c d e h l m sp psw");

// One assembler line: label, operation, operands, comment.
function asmLine(line: string): string {
    let out = "";
    let rest = line;
    const take = (re: RegExp, cls?: string): boolean => {
        const m = re.exec(rest);
        if (!m) return false;
        out += cls ? span(cls, m[0]) : escape(m[0]);
        rest = rest.slice(m[0].length);
        return true;
    };
    // a label: "name:" anywhere first, or a name at the start of the line
    if (!take(/^\s*[A-Za-z_.$?@][\w.$?@]*:/, "label")) take(/^[A-Za-z_.$?@][\w.$?@]*(?=\s)/, "label");
    take(/^\s+/);
    const op = /^[A-Za-z_.][\w.]*/.exec(rest);
    if (op) {
        out += span(DIRECTIVES.has(op[0].toLowerCase()) ? "dir" : "op", op[0]);
        rest = rest.slice(op[0].length);
    }
    while (rest) {
        if (take(/^;.*/, "com")) break;
        if (take(/^"(?:[^"\\]|\\.)*"?|^'(?:[^'\\]|\\.)*'?/, "str")) continue;
        if (take(/^(?:\$[0-9A-Fa-f]+|0[xX][0-9A-Fa-f]+|[0-9][0-9A-Fa-f]*[hH]|[0-9]+[bBdD]?)(?![\w.$?@])/, "num")) continue;
        const w = /^[A-Za-z_.$?@][\w.$?@]*/.exec(rest);
        if (w) {
            out += REGISTERS.has(w[0].toLowerCase()) ? span("reg", w[0]) : escape(w[0]);
            rest = rest.slice(w[0].length);
            continue;
        }
        take(/^[^;"'A-Za-z_.$?@0-9]+/) || take(/^./);
    }
    return out;
}

export const highlightAsm = (text: string): string => text.split("\n").map(asmLine).join("\n");
