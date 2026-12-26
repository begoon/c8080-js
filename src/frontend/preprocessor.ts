import { Tokenizer, type TokenKind } from "./tokenizer.ts";
import { findIncludeFile, type FileSystem } from "./fs.ts";

export type PPToken = {
  readonly kind: TokenKind;
  readonly text: string;
  readonly fileName: string;
  readonly line: number;
  readonly column: number;
  readonly integer?: bigint;
  readonly float?: number;
  readonly suffix?: string;
  readonly spaceBefore?: boolean;
};

export class PreprocessorError extends Error {
  constructor(
    message: string,
    readonly fileName: string,
    readonly line: number,
    readonly column: number,
  ) {
    super(`${fileName}:${line}:${column}: ${message}`);
  }
}

type Macro = {
  readonly name: string;
  readonly body: string;
  readonly args: readonly string[] | null;
  readonly variadic: "none" | "va_last";
  readonly prev: Macro | null;
};

// What identifiers mean while a piece of text is being expanded: the enclosing
// macro's arguments, and the macros that may not expand again. An argument
// remembers the scope of the call it came from, so M(M(1)) expands the inner M
// even though the outer one is hidden inside its own body.
type Scope = {
  readonly args: ReadonlyMap<string, MacroArg> | null;
  readonly hidden: ReadonlySet<string>;
};

type MacroArg = { readonly text: string; readonly scope: Scope };

const FILE_SCOPE: Scope = { args: null, hidden: new Set() };

type Conditional = { elseSeen: boolean };

type Frame = {
  readonly tokenizer: Tokenizer;
  readonly kind: "file" | "macro";
  readonly conditionals: Conditional[];
  readonly scope: Scope;
};

type DTok = {
  readonly kind: TokenKind;
  readonly text: string;
  readonly line: number;
  readonly column: number;
  readonly start: number;
  readonly end: number;
  readonly integer?: bigint;
  readonly float?: number;
};

export type PreprocessorOptions = {
  readonly fs: FileSystem;
  readonly includeDirs?: readonly string[];
  readonly defines?: readonly string[];
};

export class Preprocessor {
  private readonly fs: FileSystem;
  private readonly includeDirs: string[];
  private readonly frames: Frame[] = [];
  private readonly macros = new Map<string, Macro>();
  private readonly pragmaOnce = new Set<string>();
  // Set when whitespace preceded a macro name whose expansion comes next.
  private pendingSpace = false;
  readonly warnings: string[] = [];

  constructor(opts: PreprocessorOptions) {
    this.fs = opts.fs;
    this.includeDirs = [...(opts.includeDirs ?? [])];
    for (const d of opts.defines ?? []) this.defineFromCli(d);
  }

  openFile(path: string): void {
    const resolved = this.fs.resolve(path);
    const text = this.fs.readText(resolved);
    if (text === null) throw new Error(`file not found: ${path}`);
    this.pushFrame(text, resolved, "file", FILE_SCOPE);
  }

  openSource(source: string, fileName: string): void {
    this.pushFrame(source, fileName, "file", FILE_SCOPE);
  }

  defineMacro(name: string, body = ""): void {
    this.addMacroInternal(name, body, null, "none");
  }

  hasMacro(name: string): boolean {
    return this.macros.has(name);
  }

  currentFileName(): string {
    return this.top().tokenizer.fileName;
  }

  isDefinedForIf(name: string): boolean {
    if (name === "__has_include") return true;
    return this.macros.has(name);
  }

  hasIncludeCheck(name: string, currentFile: string, quoted: boolean): boolean {
    const localDir = quoted ? this.fs.dirname(currentFile) : null;
    return findIncludeFile(this.fs, name, localDir, this.includeDirs) !== null;
  }

  next(): PPToken {
    return this.pull(0);
  }

  // Next expanded token, treating the end of frame number `base` as end of input.
  private pull(base: number): PPToken {
    while (this.frames.length > base) {
      const frame = this.top();
      const t = frame.tokenizer;
      t.next();
      const kind = t.kind;

      if (kind === "eof") {
        this.leave();
        continue;
      }
      if (kind === "remark" || kind === "eol") continue;

      if (frame.kind === "file" && kind === "operator" && t.tokenText === "#") {
        this.handleDirective(frame);
        continue;
      }

      if (kind === "ident") {
        const name = t.tokenText;
        const arg = frame.scope.args?.get(name);
        if (arg !== undefined) {
          this.enterMacro(frame, arg.text, name, arg.scope);
          continue;
        }
        const m = this.macros.get(name);
        if (m !== undefined && !frame.scope.hidden.has(name)) {
          const hidden = new Set(frame.scope.hidden).add(name);
          if (m.args === null) {
            this.enterMacro(frame, this.substitute(m, null), name, { args: null, hidden });
            continue;
          }
          // Function-like: must be followed immediately by '('.
          if (t.source.charCodeAt(t.tokenEnd) === 0x28) {
            const spaced = this.spaceBefore(t);
            t.next(); // consume '('
            const args = this.captureMacroArgs(frame, m);
            this.pendingSpace = spaced;
            this.pushFrame(this.substitute(m, args), name, "macro", { args, hidden });
            continue;
          }
        }
      }

      return this.toPPToken(frame);
    }
    return { kind: "eof", text: "", fileName: "<eof>", line: 0, column: 0 };
  }

  private spaceBefore(t: Tokenizer): boolean {
    const own = t.tokenStart > 0 && /\s/.test(t.source[t.tokenStart - 1]!);
    const spaced = own || this.pendingSpace;
    this.pendingSpace = false;
    return spaced;
  }

  private toPPToken(frame: Frame): PPToken {
    const t = frame.tokenizer;
    const base = {
      kind: t.kind,
      text: t.tokenText,
      fileName: t.fileName,
      line: t.tokenLine,
      column: t.tokenColumn,
      spaceBefore: this.spaceBefore(t),
    };
    if (t.kind === "integer") return { ...base, integer: t.tokenInteger, suffix: t.tokenSuffix };
    if (t.kind === "float") return { ...base, float: t.tokenFloat, suffix: t.tokenSuffix };
    return base;
  }

  private enterMacro(caller: Frame, source: string, name: string, scope: Scope): void {
    this.pendingSpace = this.spaceBefore(caller.tokenizer);
    this.pushFrame(source, name, "macro", scope);
  }

  private pushFrame(source: string, fileName: string, kind: "file" | "macro", scope: Scope): void {
    this.frames.push({ tokenizer: new Tokenizer(source, fileName), kind, conditionals: [], scope });
  }

  private expandText(text: string, scope: Scope): PPToken[] {
    const base = this.frames.length;
    this.pendingSpace = false;
    this.pushFrame(text, this.top().tokenizer.fileName, "macro", scope);
    const tokens: PPToken[] = [];
    for (let t = this.pull(base); t.kind !== "eof"; t = this.pull(base)) tokens.push(t);
    this.pendingSpace = false;
    return tokens;
  }

  // The line reached in the main file, also while in a macro; null at its end.
  get fileLine(): number | null {
    const t = this.frames[0]?.tokenizer;
    return t ? t.tokenLine || t.line : null;
  }

  private top(): Frame {
    const f = this.frames[this.frames.length - 1];
    if (!f) throw new Error("preprocessor: no active frame");
    return f;
  }

  private leave(): void {
    const frame = this.frames.pop();
    if (frame && frame.conditionals.length > 0) this.error(frame, "unterminated #if");
  }

  // ---------- # and ## ----------

  // Apply the # and ## operators of a macro body. Other parameters stay in the
  // body by name and are expanded when the scanner reaches them.
  private substitute(m: Macro, args: ReadonlyMap<string, MacroArg> | null): string {
    if (!m.body.includes("#")) return m.body;
    const fail = (message: string): never => this.errorT(this.top().tokenizer, message);

    const tokens = tokenizeText(m.body, m.name);
    // `text` goes into the body as is; `raw` is used next to ##.
    const units: Array<{ text: string; raw: string; space: string }> = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      const space = i > 0 && tokens[i - 1]!.end !== t.start ? " " : "";
      if (t.text === "#" && args !== null) {
        const arg = args.get(tokens[++i]?.text ?? "");
        if (arg === undefined) return fail("'#' is not followed by a macro parameter");
        const text = stringify(this.rawArgText(arg));
        units.push({ text, raw: text, space });
        continue;
      }
      const arg = args?.get(t.text);
      units.push({ text: t.text, raw: arg ? this.rawArgText(arg).trim() : t.text, space });
    }

    const variadicName = m.variadic === "va_last" ? m.args!.at(-1)! : null;
    let out = "";
    for (let i = 0; i < units.length; i++) {
      const { text, raw, space } = units[i]!;
      if (text === "##") return fail("'##' cannot appear at either end of a macro expansion");
      if (units[i + 1]?.text !== "##") { out += space + text; continue; }
      // `, ## __VA_ARGS__` drops the comma when there are no variadic arguments.
      if (text === "," && units[i + 2]?.text === variadicName) {
        if (units[i + 2]!.raw !== "") out += `, ${variadicName}`;
        i += 2;
        continue;
      }
      let pasted = raw;
      while (units[i + 1]?.text === "##") {
        const rhs = units[i + 2];
        if (rhs === undefined) return fail("'##' cannot appear at either end of a macro expansion");
        pasted += rhs.raw;
        i += 2;
      }
      out += space + pasted;
    }
    return out;
  }

  // An argument as written at the call site, with the parameters of the macro
  // containing that call already replaced: XSTR(x) → STR(x) sees x's value.
  private rawArgText(arg: MacroArg): string {
    const outer = arg.scope.args;
    if (outer === null) return arg.text;
    let out = "";
    let prevEnd = 0;
    for (const t of tokenizeText(arg.text, "<macro argument>")) {
      out += arg.text.slice(prevEnd, t.start);
      const param = t.kind === "ident" ? outer.get(t.text) : undefined;
      if (param === undefined) out += t.text;
      else out += this.expandText(param.text, param.scope).map((e, i) => (e.spaceBefore && i > 0 ? " " : "") + e.text).join("");
      prevEnd = t.end;
    }
    return out;
  }

  // ---------- Directives ----------

  private handleDirective(frame: Frame): void {
    const startLine = frame.tokenizer.tokenLine;
    const startColumn = frame.tokenizer.tokenColumn;
    const tokens = this.readDirectiveTokens(frame);
    const r = new DirectiveReader(tokens, frame.tokenizer.fileName, startLine, startColumn);
    if (r.atEnd()) return;

    const name = r.takeIdent();
    switch (name) {
      case "include": return this.dirInclude(frame, r);
      case "define": return this.dirDefine(r);
      case "undef": return this.dirUndef(r);
      case "if": return this.dirIf(frame, r);
      case "ifdef": return this.dirIfdef(frame, r, false);
      case "ifndef": return this.dirIfdef(frame, r, true);
      case "else": return this.dirElse(frame, r);
      case "elif": case "elifdef": case "elifndef": return this.dirElif(frame, r, name);
      case "endif": return this.dirEndif(frame, r);
      case "pragma": return this.dirPragma(frame, r);
      case "error": throw new PreprocessorError(`#error ${r.restText().trim()}`, r.fileName, r.line, r.column);
      case "warning":
        this.warnings.push(`${r.fileName}:${r.line}:${r.column}: #warning ${r.restText().trim()}`);
        return;
      default:
        throw new PreprocessorError(`invalid preprocessing directive #${name}`, r.fileName, startLine, startColumn);
    }
  }

  private readDirectiveTokens(frame: Frame): DTok[] {
    return collectTokens(frame.tokenizer, true);
  }

  // #include
  private dirInclude(frame: Frame, r: DirectiveReader): void {
    const first = r.take();
    if (!first) r.fail("expected filename after #include");
    let name: string;
    let quoted: boolean;
    if (first.kind === "string2" && first.text.length >= 2) {
      name = first.text.slice(1, -1);
      quoted = true;
    } else if (first.text === "<") {
      let buf = "";
      for (;;) {
        const nx = r.take();
        if (!nx) r.fail("expected '>'");
        if (nx.text === ">") break;
        buf += nx.text;
      }
      name = buf;
      quoted = false;
    } else {
      r.fail('#include expects "FILENAME" or <FILENAME>');
    }

    const localDir = quoted ? this.fs.dirname(frame.tokenizer.fileName) : null;
    const fullPath = findIncludeFile(this.fs, name, localDir, this.includeDirs);
    if (fullPath === null) r.fail(`file "${name}" not found`);
    if (this.pragmaOnce.has(fullPath)) return;
    const text = this.fs.readText(fullPath);
    if (text === null) r.fail(`file "${name}" not readable`);
    this.pushFrame(text, fullPath, "file", FILE_SCOPE);
  }

  // #define NAME body  or  #define NAME(args) body
  private dirDefine(r: DirectiveReader): void {
    const nameTok = r.take();
    if (!nameTok || nameTok.kind !== "ident") r.fail("expected identifier");
    const name = nameTok.text;
    const next = r.peek();
    const functionLike = next !== null && next.text === "(" && next.start === nameTok.end;

    let args: string[] | null = null;
    let variadic: "none" | "va_last" = "none";
    if (functionLike) {
      r.take(); // consume '('
      args = [];
      if (r.peek()?.text !== ")") {
        for (;;) {
          const argTok = r.take();
          if (!argTok) r.fail("expected identifier or ')'");
          if (argTok.text === "...") {
            args.push("__VA_ARGS__");
            variadic = "va_last";
            break;
          }
          if (argTok.kind !== "ident") r.fail("expected identifier");
          args.push(argTok.text);
          if (r.peek()?.text === "...") {
            r.take();
            variadic = "va_last";
            break;
          }
          if (!r.consumeIfText(",")) break;
        }
      }
      if (!r.consumeIfText(")")) r.fail("expected ')'");
    }

    const body = r.restText();
    this.addMacroInternal(name, body, args, variadic);
  }

  private dirUndef(r: DirectiveReader): void {
    const name = r.takeIdent();
    r.expectEnd();
    this.deleteMacroInternal(name);
  }

  private dirIfdef(frame: Frame, r: DirectiveReader, negate: boolean): void {
    this.enterIf(frame, this.evalIfdef(r) !== negate);
  }

  private dirIf(frame: Frame, r: DirectiveReader): void {
    this.enterIf(frame, this.evalIf(r));
  }

  private evalIfdef(r: DirectiveReader): boolean {
    const name = r.takeIdent();
    r.expectEnd();
    return this.isDefinedForIf(name);
  }

  // `defined` and `__has_include` look at unexpanded names, so resolve them
  // first and macro-expand what is left.
  private evalIf(r: DirectiveReader): boolean {
    let text = "";
    let prevEnd = -1;
    for (let t = r.take(); t !== null; t = r.take()) {
      if (t.start !== prevEnd) text += " ";
      prevEnd = t.end;
      if (t.text === "defined") text += ` ${this.evalDefined(r)} `;
      else if (t.text === "__has_include") text += ` ${this.evalHasInclude(r)} `;
      else text += t.text;
    }
    const tokens = this.expandText(text, FILE_SCOPE).map((t): DTok => ({ ...t, start: 0, end: 0 }));
    const expanded = new DirectiveReader(tokens, r.fileName, r.line, r.column);
    const value = new IfExpr(expanded).parse();
    expanded.expectEnd();
    return value !== 0n;
  }

  private evalDefined(r: DirectiveReader): number {
    const needClose = r.consumeIfText("(");
    const id = r.takeIdent();
    if (needClose && !r.consumeIfText(")")) r.fail("expected ')'");
    return this.isDefinedForIf(id) ? 1 : 0;
  }

  private evalHasInclude(r: DirectiveReader): number {
    if (!r.consumeIfText("(")) r.fail("expected '(' after __has_include");
    let name = "";
    let quoted = false;
    const first = r.take();
    if (!first) r.fail("expected filename in __has_include");
    if (first.kind === "string2") {
      name = first.text.slice(1, -1);
      quoted = true;
    } else if (first.text === "<") {
      for (;;) {
        const nx = r.take();
        if (!nx) r.fail("expected '>'");
        if (nx.text === ">") break;
        name += nx.text;
      }
    } else {
      r.fail('__has_include expects "FILE" or <FILE>');
    }
    if (!r.consumeIfText(")")) r.fail("expected ')'");
    return this.hasIncludeCheck(name, this.currentFileName(), quoted) ? 1 : 0;
  }

  // Reaching #else or #elif while emitting code means the branch above was
  // taken, so everything up to #endif is skipped without being evaluated.
  private dirElse(frame: Frame, r: DirectiveReader): void {
    r.expectEnd();
    this.noteAlternative(frame, r, "else");
    this.skipBranch(frame, false);
  }

  private dirElif(frame: Frame, r: DirectiveReader, name: string): void {
    this.noteAlternative(frame, r, name);
    this.skipBranch(frame, false);
  }

  private noteAlternative(frame: Frame, r: DirectiveReader, name: string): void {
    const current = frame.conditionals.at(-1);
    if (current === undefined) r.fail(`#${name} without #if`);
    if (current.elseSeen) r.fail(`#${name} after #else`);
    if (name === "else") current.elseSeen = true;
  }

  private dirEndif(frame: Frame, r: DirectiveReader): void {
    r.expectEnd();
    if (frame.conditionals.pop() === undefined) r.fail("#endif without #if");
  }

  private dirPragma(frame: Frame, r: DirectiveReader): void {
    const name = r.takeIdent();
    if (name === "once") {
      r.expectEnd();
      this.pragmaOnce.add(frame.tokenizer.fileName);
      return;
    }
    r.restText();
  }

  // ---------- Conditional compilation ----------

  private enterIf(frame: Frame, cond: boolean): void {
    frame.conditionals.push({ elseSeen: false });
    if (!cond) this.skipBranch(frame, true);
  }

  // Skip to the matching #endif or, when `seekAlternative` is set, to the first
  // #else / true #elif that belongs to the current #if.
  private skipBranch(frame: Frame, seekAlternative: boolean): void {
    const t = frame.tokenizer;
    let depth = 0;
    for (;;) {
      t.next();
      if (t.kind === "eof") this.error(frame, "unterminated #if");
      if (t.kind !== "operator" || t.tokenText !== "#") continue;

      const line = t.tokenLine;
      const column = t.tokenColumn;
      const [directive, ...rest] = this.readDirectiveTokens(frame);
      const r = new DirectiveReader(rest, t.fileName, line, column);
      const name = directive?.text ?? "";
      if (name === "if" || name === "ifdef" || name === "ifndef") {
        depth++;
      } else if (name === "endif") {
        if (depth === 0) { frame.conditionals.pop(); return; }
        depth--;
      } else if (depth === 0 && (name === "else" || name === "elif" || name === "elifdef" || name === "elifndef")) {
        this.noteAlternative(frame, r, name);
        if (!seekAlternative) continue;
        if (name === "else") return;
        if (name === "elif" ? this.evalIf(r) : this.evalIfdef(r) === (name === "elifdef")) return;
      }
    }
  }

  // ---------- Macro helpers ----------

  private addMacroInternal(
    name: string,
    body: string,
    args: readonly string[] | null = null,
    variadic: "none" | "va_last" = "none",
  ): void {
    const prev = this.macros.get(name) ?? null;
    this.macros.set(name, { name, body, args, variadic, prev });
  }

  private deleteMacroInternal(name: string): void {
    const cur = this.macros.get(name);
    if (!cur) return;
    if (cur.prev) this.macros.set(name, cur.prev);
    else this.macros.delete(name);
  }

  // -DNAME, -DNAME=body or -DNAME(args)body.
  private defineFromCli(def: string): void {
    const [, name = "", rest = ""] = /^(\w*)([^]*)$/.exec(def)!;
    if (rest === "") return this.addMacroInternal(name, "1");
    if (rest.startsWith("=")) return this.addMacroInternal(name, rest.slice(1));
    this.dirDefine(new DirectiveReader(tokenizeText(def, "<command line>"), "<command line>", 1, 1));
  }

  // Called with '(' as the current token; consumes up to the closing ')'.
  private captureMacroArgs(frame: Frame, m: Macro): Map<string, MacroArg> {
    const names = m.args ?? [];
    const t = frame.tokenizer;
    const captured: string[] = [];
    let text = "";
    let depth = 0;
    let prevEnd = t.tokenEnd;

    for (;;) {
      t.next();
      if (t.kind === "eof") this.errorT(t, "unterminated macro argument list");
      const token = t.kind === "operator" ? t.tokenText : "";
      if (token === "#" || token === "##") this.errorT(t, "can't use # here");
      if (token === ")" && depth === 0) break;
      if (token === "(") depth++;
      else if (token === ")") depth--;

      const inVariadic = m.variadic === "va_last" && captured.length === names.length - 1;
      if (token === "," && depth === 0 && !inVariadic) {
        captured.push(text);
        text = "";
      } else {
        text += t.source.slice(prevEnd, t.tokenStart) + (t.kind === "remark" ? " " : t.tokenText);
      }
      prevEnd = t.tokenEnd;
    }

    // F() passes no arguments to a macro without parameters, else an empty one.
    if (names.length > 0 || captured.length > 0 || text.trim() !== "") captured.push(text);
    if (m.variadic === "va_last" && captured.length === names.length - 1) captured.push("");
    if (captured.length < names.length) this.errorT(t, "not enough parameters in macro");
    if (captured.length > names.length) this.errorT(t, "extra parameters in macro");
    return new Map(names.map((name, i) => [name, { text: captured[i]!, scope: frame.scope }]));
  }

  private errorT(t: Tokenizer, message: string): never {
    throw new PreprocessorError(message, t.fileName, t.tokenLine || t.line, t.tokenColumn || t.column);
  }

  private error(frame: Frame, message: string): never {
    throw new PreprocessorError(message, frame.tokenizer.fileName, frame.tokenizer.line, frame.tokenizer.column);
  }
}

// ---------- Token helpers ----------

function collectTokens(t: Tokenizer, stopAtEol: boolean): DTok[] {
  const tokens: DTok[] = [];
  for (;;) {
    t.next();
    if (t.kind === "eof" || (stopAtEol && t.kind === "eol")) return tokens;
    if (t.kind === "remark" || t.kind === "eol") continue;
    tokens.push({
      kind: t.kind,
      text: t.tokenText,
      line: t.tokenLine,
      column: t.tokenColumn,
      start: t.tokenStart,
      end: t.tokenEnd,
      ...(t.kind === "integer" ? { integer: t.tokenInteger } : {}),
      ...(t.kind === "float" ? { float: t.tokenFloat } : {}),
    });
  }
}

function tokenizeText(text: string, fileName: string): DTok[] {
  return collectTokens(new Tokenizer(text, fileName), false);
}

// The # operator: trim, collapse whitespace between tokens, and escape quotes
// and backslashes inside string and character literals.
function stringify(text: string): string {
  let out = "";
  let prevEnd = -1;
  for (const t of tokenizeText(text, "<stringify>")) {
    if (out !== "" && t.start !== prevEnd) out += " ";
    prevEnd = t.end;
    out += t.kind === "string1" || t.kind === "string2" ? t.text.replace(/["\\]/g, "\\$&") : t.text;
  }
  return `"${out}"`;
}

// ---------- Directive token reader ----------

class DirectiveReader {
  private readonly tokens: DTok[];
  private pos = 0;
  readonly fileName: string;
  readonly line: number;
  readonly column: number;

  constructor(tokens: DTok[], fileName: string, line: number, column: number) {
    this.tokens = tokens;
    this.fileName = fileName;
    this.line = line;
    this.column = column;
  }

  atEnd(): boolean { return this.pos >= this.tokens.length; }
  peek(offset = 0): DTok | null { return this.tokens[this.pos + offset] ?? null; }
  take(): DTok | null { return this.tokens[this.pos++] ?? null; }

  takeIdent(): string {
    const t = this.take();
    if (!t || t.kind !== "ident") this.fail("expected identifier");
    return t.text;
  }

  consumeIfText(text: string): boolean {
    const t = this.peek();
    if (t && t.text === text) { this.pos++; return true; }
    return false;
  }

  expectEnd(): void {
    if (!this.atEnd()) this.fail("extra tokens at end of directive");
  }

  // Unread tokens as text. Any run of whitespace, comments and line
  // continuations becomes one space; tokens that touched stay together.
  restText(): string {
    let out = "";
    for (let t = this.take(), prev: DTok | null = null; t !== null; prev = t, t = this.take()) {
      if (prev !== null && prev.end !== t.start) out += " ";
      out += t.text;
    }
    return out;
  }

  fail(message: string): never {
    throw new PreprocessorError(message, this.fileName, this.line, this.column);
  }
}

// ---------- #if expression evaluator ----------

class IfExpr {
  constructor(private readonly r: DirectiveReader) {}

  parse(): bigint { return this.ternary(); }

  private ternary(): bigint {
    const cond = this.logicalOr();
    if (this.r.consumeIfText("?")) {
      const t = this.ternary();
      if (!this.r.consumeIfText(":")) this.r.fail("expected ':' in ternary");
      const f = this.ternary();
      return cond !== 0n ? t : f;
    }
    return cond;
  }

  private logicalOr(): bigint {
    let v = this.logicalAnd();
    while (this.r.consumeIfText("||")) {
      const rhs = this.logicalAnd();
      v = v !== 0n || rhs !== 0n ? 1n : 0n;
    }
    return v;
  }
  private logicalAnd(): bigint {
    let v = this.bitOr();
    while (this.r.consumeIfText("&&")) {
      const rhs = this.bitOr();
      v = v !== 0n && rhs !== 0n ? 1n : 0n;
    }
    return v;
  }
  private bitOr(): bigint {
    let v = this.bitXor();
    while (this.r.consumeIfText("|")) v = v | this.bitXor();
    return v;
  }
  private bitXor(): bigint {
    let v = this.bitAnd();
    while (this.r.consumeIfText("^")) v = v ^ this.bitAnd();
    return v;
  }
  private bitAnd(): bigint {
    let v = this.equality();
    while (this.r.consumeIfText("&")) v = v & this.equality();
    return v;
  }
  private equality(): bigint {
    let v = this.relational();
    for (;;) {
      if (this.r.consumeIfText("==")) v = v === this.relational() ? 1n : 0n;
      else if (this.r.consumeIfText("!=")) v = v !== this.relational() ? 1n : 0n;
      else break;
    }
    return v;
  }
  private relational(): bigint {
    let v = this.shift();
    for (;;) {
      if (this.r.consumeIfText("<=")) v = v <= this.shift() ? 1n : 0n;
      else if (this.r.consumeIfText(">=")) v = v >= this.shift() ? 1n : 0n;
      else if (this.r.consumeIfText("<")) v = v < this.shift() ? 1n : 0n;
      else if (this.r.consumeIfText(">")) v = v > this.shift() ? 1n : 0n;
      else break;
    }
    return v;
  }
  private shift(): bigint {
    let v = this.additive();
    for (;;) {
      if (this.r.consumeIfText("<<")) v = v << this.additive();
      else if (this.r.consumeIfText(">>")) v = v >> this.additive();
      else break;
    }
    return v;
  }
  private additive(): bigint {
    let v = this.multiplicative();
    for (;;) {
      if (this.r.consumeIfText("+")) v = v + this.multiplicative();
      else if (this.r.consumeIfText("-")) v = v - this.multiplicative();
      else break;
    }
    return v;
  }
  private multiplicative(): bigint {
    let v = this.unary();
    for (;;) {
      if (this.r.consumeIfText("*")) v = v * this.unary();
      else if (this.r.consumeIfText("/")) {
        const y = this.unary();
        if (y === 0n) this.r.fail("division by zero in preprocessor expression");
        v = v / y;
      } else if (this.r.consumeIfText("%")) {
        const y = this.unary();
        if (y === 0n) this.r.fail("division by zero in preprocessor expression");
        v = v % y;
      } else break;
    }
    return v;
  }
  private unary(): bigint {
    if (this.r.consumeIfText("+")) return this.unary();
    if (this.r.consumeIfText("-")) return -this.unary();
    if (this.r.consumeIfText("!")) return this.unary() === 0n ? 1n : 0n;
    if (this.r.consumeIfText("~")) return ~this.unary();
    return this.primary();
  }
  private primary(): bigint {
    const t = this.r.take();
    if (!t) this.r.fail("unexpected end of expression");
    if (t.kind === "integer") return t.integer ?? 0n;
    if (t.text === "(") {
      const v = this.parse();
      if (!this.r.consumeIfText(")")) this.r.fail("expected ')'");
      return v;
    }
    if (t.kind === "ident") return 0n;
    this.r.fail(`unexpected token '${t.text}' in preprocessor expression`);
  }
}
