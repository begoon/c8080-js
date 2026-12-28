import type {
  CNode,
  CProgram,
  CType,
  CVariable,
  CFunction,
  SrcPos,
  BinaryOp,
  UnaryOp,
  InitializerValue,
  StructField,
} from "./ast.ts";
import {
  completeArray, normalizeInitializer, type Designator, type ParsedInitializer, type ParsedItem,
} from "./initializer.ts";
import { Lex } from "./lex.ts";
import { SymbolTable } from "./symbols.ts";
import { INT, UINT, CHAR, builtinFunctionType, decay, exprType, foldConst, integerLiteral, promote, sizeOf, sizeOfExpr } from "./types.ts";

const BASE_TYPE_KEYWORDS = new Set([
  "void", "char", "short", "int", "long", "signed", "unsigned", "_Bool", "float", "double",
]);

const STORAGE_KEYWORDS = new Set(["extern", "static", "auto", "register", "__global", "__stack", "inline"]);

const TYPE_QUAL_KEYWORDS = new Set(["const", "volatile"]);

type StorageMode = "global" | "stack";

type TypeSpec = {
  base: CType;
  storage: "auto" | "extern" | "static";
  // Explicit __global / __stack, if any.
  mode: StorageMode | null;
};

type Declarator = { name: string; type: CType; mode: StorageMode | null };

type Attributes = { address: string | null };

// Struct types are completed in place, so a struct can point to itself and to
// structs defined later.
type MutableStruct = { kind: "struct"; name: string; fields: StructField[] | null; size: number };

export type ParserOptions = {
  // Calling convention of functions marked neither __global nor __stack.
  readonly defaultMode?: StorageMode;
};

export class Parser {
  readonly symbols = new SymbolTable();
  // Per-declaration link info: keyed by the function or variable name, value is
  // the link file path (relative) and the source file where the __link attribute
  // was encountered. We resolve against sourceFile's dir first for c8080 semantics.
  readonly functionLinks = new Map<string, { rel: string; sourceFile: string }>();
  private currentFunctionLocals: CVariable[] = [];
  private currentFunctionName = "";
  // `static` locals live as globals under a unique name.
  private readonly staticLocals: CVariable[] = [];
  private readonly defaultMode: StorageMode;

  constructor(private readonly lex: Lex, options: ParserOptions = {}) {
    this.defaultMode = options.defaultMode ?? "global";
  }

  parseProgram(): CProgram {
    const globals: CVariable[] = [];
    const functions: CFunction[] = [];
    while (!this.lex.atEnd()) this.parseTopLevel(globals, functions);
    return { globals: [...globals, ...this.staticLocals], functions, cmm: false };
  }

  // ---------- top-level ----------

  private parseTopLevel(globals: CVariable[], functions: CFunction[]): void {
    const pos = this.pos();
    if (this.lex.ifText(";")) return;
    if (this.lex.peekIdent("typedef")) {
      this.parseTypedef();
      return;
    }
    if (this.lex.peekIdent("asm")) {
      // Top-level asm(" ... "); directive — attach to program via a synthetic function? For now, parse and discard.
      this.parseAsm();
      return;
    }
    const ts = this.parseDeclSpec();
    if (this.lex.ifText(";")) return; // bare struct/type declaration
    // First declarator — might be a function or a variable.
    let varPos = pos;
    for (let first = true; ; first = false) {
      const d = this.parseNamedDeclarator(ts.base);
      if (first && this.lex.ifText("(")) {
        this.parseFunction(pos, ts, d, functions);
        return;
      }
      const attributes = this.parseAttributes(d.name);
      if (attributes.address !== null && ts.storage !== "extern") {
        this.lex.throwHere("__address can only be used for external variables");
      }
      const initializer = this.lex.ifText("=") ? this.parseInitializerFor(d.type) : null;
      const variable: CVariable = {
        name: d.name, type: completeArray(d.type, initializer), pos: varPos,
        storage: ts.storage === "auto" ? "global" : ts.storage,
        address: attributes.address, linkFile: null, initializer,
      };
      globals.push(variable);
      this.symbols.declareVariable(variable);
      if (!this.lex.ifText(",")) break;
      varPos = this.pos();
    }
    this.lex.needText(";");
  }

  // ---------- declarators ----------

  private parseNamedDeclarator(base: CType): Declarator {
    const d = this.parseDeclarator(base);
    if (d.name === "") this.lex.throwUnexpected("expected identifier");
    return d;
  }

  // `*name[N]`, `(*name)(params)`, `(*name[N])(params)`, `(*name)[N]`. The name
  // is optional, as in casts and unnamed parameters. A plain function's
  // parameter list is left to the caller.
  private parseDeclarator(base: CType): Declarator {
    const { stars, mode } = this.parsePointers();
    const type = this.wrapPointers(base, stars);
    if (this.lex.peekText("(") && this.isPointerDeclarator()) {
      this.lex.advance();
      const inner = this.parsePointers();
      const name = this.lex.ifIdent() ?? "";
      const dims = this.parseArrayBounds();
      this.lex.needText(")");
      let target: CType;
      if (this.lex.ifText("(")) {
        const { params } = this.parseParamList();
        target = { kind: "function", ret: type, params: params.map((p) => p.type) };
      } else {
        target = arrayOf(type, this.parseArrayBounds());
      }
      return { name, type: arrayOf(this.wrapPointers(target, inner.stars), dims), mode };
    }
    const name = this.lex.ifIdent() ?? "";
    return { name, type: arrayOf(type, this.parseArrayBounds()), mode };
  }

  private isPointerDeclarator(): boolean {
    const offset = this.lex.peekIdent("__global", 1) || this.lex.peekIdent("__stack", 1) ? 2 : 1;
    return this.lex.peekText("*", offset);
  }

  private parseArrayBounds(): Array<number | null> {
    const dims: Array<number | null> = [];
    while (this.lex.ifText("[")) {
      let length: number | null = null;
      if (!this.lex.peekText("]")) {
        const folded = foldConst(this.parseAssign());
        if (folded !== null) {
          if (folded < 0n) this.lex.throwHere("size of array is negative");
          length = Number(folded);
        }
      }
      this.lex.needText("]");
      dims.push(length);
    }
    return dims;
  }

  private parseTypedef(): void {
    this.lex.advance(); // consume 'typedef'
    const ts = this.parseDeclSpec();
    if (ts.storage !== "auto") this.lex.throwHere("multiple storage classes in declaration specifiers");
    do {
      const d = this.parseDeclarator(ts.base);
      let type = d.type;
      if (d.name !== "" && this.lex.ifText("(")) {
        const { params } = this.parseParamList();
        type = { kind: "function", ret: type, params: params.map((p) => p.type) };
      }
      if (d.name !== "") this.symbols.declareTypedef(d.name, type);
    } while (this.lex.ifText(","));
    this.lex.needText(";");
  }

  // Called after the '(' that opens the parameter list.
  private parseFunction(pos: SrcPos, ts: TypeSpec, d: Declarator, functions: CFunction[]): void {
    const { name } = d;
    const { params, variadic } = this.parseParamList();
    const { address } = this.parseAttributes(name);
    const funcType: CType = {
      kind: "function",
      ret: d.type,
      params: params.map((p) => p.type),
    };
    // A definition without __stack / __global inherits it from the prototype.
    const storage = ts.mode ?? d.mode ?? this.symbols.functions.get(name)?.storage ?? this.defaultMode;
    const func: CFunction = {
      name, type: funcType, params,
      locals: [], body: null,
      storage, variadic, address, pos,
    };

    if (this.lex.ifText(";")) {
      this.symbols.declareFunction(func);
      functions.push(func);
      return;
    }
    this.lex.needText("{");

    // Declare the function first so it can be called recursively.
    this.symbols.declareFunction(func);

    this.symbols.pushScope();
    this.currentFunctionLocals = [];
    this.currentFunctionName = func.name;
    for (const p of params) if (p.name) this.symbols.declareVariable(p);
    const body = this.parseBlock(pos);
    const locals = this.currentFunctionLocals;
    this.currentFunctionLocals = [];
    this.symbols.popScope();

    const finished: CFunction = { ...func, body, locals };
    functions.push(finished);
    this.symbols.declareFunction(finished); // replace with the version that has body+locals
  }

  private parseParamList(): { params: CVariable[]; variadic: boolean } {
    const params: CVariable[] = [];
    let variadic = false;
    if (this.lex.ifText(")")) return { params, variadic };
    // (void) alone means "no params"; (void *p) means one void-pointer param.
    if (this.lex.peekIdent("void") && this.lex.peekText(")", 1)) {
      this.lex.advance();
      this.lex.advance();
      return { params, variadic };
    }
    for (;;) {
      if (this.lex.ifText("...")) { variadic = true; break; }
      const pos = this.pos();
      const ts = this.parseDeclSpec();
      const d = this.parseDeclarator(ts.base);
      params.push({
        name: d.name, type: decay(d.type), pos,
        storage: "auto", address: null, linkFile: null, initializer: null,
      });
      if (!this.lex.ifText(",")) break;
    }
    this.lex.needText(")");
    return { params, variadic };
  }

  // ---------- types ----------

  private parseDeclSpec(): TypeSpec {
    let storage: TypeSpec["storage"] = "auto";
    let mode: StorageMode | null = null;
    const baseParts: string[] = [];
    let typedefType: CType | null = null;
    let structType: CType | null = null;
    for (;;) {
      const t = this.lex.text;
      if (this.lex.kind !== "ident") break;
      if (STORAGE_KEYWORDS.has(t)) {
        if (t === "__global") mode = "global";
        else if (t === "__stack") mode = "stack";
        else if (t === "extern" || t === "static") {
          if (storage !== "auto" && storage !== t) this.lex.throwHere("multiple storage classes in declaration specifiers");
          storage = t;
        }
        this.lex.advance();
        continue;
      }
      if (TYPE_QUAL_KEYWORDS.has(t)) {
        this.lex.advance();
        continue;
      }
      if (BASE_TYPE_KEYWORDS.has(t)) {
        baseParts.push(t);
        this.lex.advance();
        continue;
      }
      if (t === "struct" || t === "union") {
        structType = this.parseStructRef();
        continue;
      }
      if (t === "enum") {
        this.parseEnumSpec();
        baseParts.push("int"); // enum is int
        continue;
      }
      if (baseParts.length === 0 && typedefType === null && this.symbols.hasTypedef(t)) {
        typedefType = this.symbols.lookupTypedef(t)!;
        this.lex.advance();
        continue;
      }
      break;
    }
    if (baseParts.length === 0 && typedefType === null && structType === null) {
      this.lex.throwUnexpected("expected a type");
    }
    const base = structType ?? typedefType ?? this.composeBaseType(baseParts);
    return { base, storage, mode };
  }

  private parseAttributes(declaredName: string): Attributes {
    let address: string | null = null;
    for (;;) {
      if (this.lex.peekIdent("__link")) {
        const sourceFile = this.lex.fileName;
        this.lex.advance();
        this.lex.needText("(");
        if (this.lex.kind === "string2") {
          this.functionLinks.set(declaredName, { rel: this.lex.text.slice(1, -1), sourceFile });
          this.lex.advance();
        }
        this.lex.needText(")");
        continue;
      }
      if (this.lex.peekIdent("__address")) {
        this.lex.advance();
        address = this.parseAddress();
        continue;
      }
      if (this.lex.peekIdent("__attribute__")) {
        this.lex.advance();
        this.lex.needText("(");
        let depth = 1;
        while (depth > 0) {
          if (this.lex.atEnd()) this.lex.throwHere("unterminated attribute");
          if (this.lex.ifText("(")) { depth++; continue; }
          if (this.lex.ifText(")")) { depth--; continue; }
          this.lex.advance();
        }
        continue;
      }
      return { address };
    }
  }

  // __address(0xF803) or __address("any EQU text").
  private parseAddress(): string {
    this.lex.needText("(");
    let address: string;
    if (this.lex.kind === "string2") {
      address = decodeEscapes(this.lex.text);
      if (address === "") this.lex.throwHere("__address can't be empty");
      this.lex.advance();
    } else {
      const value = foldConst(this.parseAssign());
      if (value === null || value < 0n) this.lex.throwHere("__address must be a non-negative constant");
      address = value.toString();
    }
    this.lex.needText(")");
    return address;
  }

  private parseEnumSpec(): void {
    this.lex.advance(); // 'enum'
    // Optional tag name.
    if (this.lex.kind === "ident" && !this.lex.peekText("{")) this.lex.advance();
    if (!this.lex.ifText("{")) return;
    let next = 0n;
    while (!this.lex.ifText("}")) {
      if (this.lex.atEnd()) this.lex.throwHere("unterminated enum");
      const name = this.lex.needIdent();
      let value = next;
      if (this.lex.ifText("=")) {
        const expr = this.parseAssign();
        const folded = foldConst(expr);
        if (folded === null) this.lex.throwHere(`enum value for '${name}' is not a constant`);
        value = folded;
      }
      this.symbols.defineEnumConstant(name, value);
      next = value + 1n;
      if (!this.lex.ifText(",")) { this.lex.needText("}"); break; }
    }
  }

  private parseStructRef(): CType {
    const isUnion = this.lex.text === "union";
    this.lex.advance(); // 'struct' or 'union'
    const name = this.lex.ifIdent() ?? "";
    const isDefinition = this.lex.ifText("{");

    // Reuse a tag that is still incomplete, so earlier pointers to it see the
    // fields. A second full definition of the same tag makes a new type.
    const prior = name === "" ? null : this.symbols.lookupStruct(name) as MutableStruct | null;
    if (prior && !isDefinition) return prior as CType;
    const type: MutableStruct = prior?.fields === null ? prior : { kind: "struct", name, fields: null, size: 0 };
    if (name !== "" && type !== prior) this.symbols.declareStruct(name, type as CType);
    if (isDefinition) this.parseStructBody(type, isUnion);
    return type as CType;
  }

  private parseStructBody(type: MutableStruct, isUnion: boolean): void {
    const fields: StructField[] = [];
    let size = 0;
    const place = (memberSize: number): number => {
      const offset = isUnion ? 0 : size;
      size = isUnion ? Math.max(size, memberSize) : size + memberSize;
      return offset;
    };
    while (!this.lex.ifText("}")) {
      if (this.lex.atEnd()) this.lex.throwHere("unterminated struct body");
      if (this.lex.ifText(";")) continue;
      const { base } = this.parseDeclSpec();
      // Members of an unnamed struct or union belong to the enclosing one.
      if (base.kind === "struct" && this.lex.ifText(";")) {
        const offset = place(base.size);
        for (const f of base.fields ?? []) fields.push({ ...f, offset: offset + f.offset });
        continue;
      }
      do {
        const d = this.parseNamedDeclarator(base);
        this.parseAttributes(d.name);
        fields.push({ name: d.name, type: d.type, offset: place(Math.max(sizeOf(d.type), 1)) });
      } while (this.lex.ifText(","));
      this.lex.needText(";");
    }
    type.fields = fields;
    type.size = size;
  }

  private composeBaseType(parts: string[]): CType {
    const has = (s: string): boolean => parts.includes(s);
    const countLong = parts.filter((p) => p === "long").length;
    if (has("void")) return { kind: "base", base: "void" };
    if (has("_Bool")) return { kind: "base", base: "bool" };
    if (has("char")) {
      if (has("signed")) return { kind: "base", base: "schar" };
      if (has("unsigned")) return { kind: "base", base: "uchar" };
      return { kind: "base", base: "char" };
    }
    if (has("float")) return { kind: "base", base: "float" };
    if (has("double")) return { kind: "base", base: "double" };
    if (has("short")) return { kind: "base", base: has("unsigned") ? "ushort" : "short" };
    if (countLong >= 2) return { kind: "base", base: has("unsigned") ? "ullong" : "llong" };
    if (countLong === 1) return { kind: "base", base: has("unsigned") ? "ulong" : "long" };
    if (has("unsigned")) return { kind: "base", base: "uint" };
    if (has("signed") || has("int")) return { kind: "base", base: "int" };
    return { kind: "base", base: "int" };
  }

  private parsePointers(): { stars: number; mode: StorageMode | null } {
    let stars = 0;
    let mode: StorageMode | null = null;
    for (;;) {
      if (this.lex.ifText("*")) { stars++; continue; }
      const t = this.lex.text;
      if (this.lex.kind !== "ident" || !(STORAGE_KEYWORDS.has(t) || TYPE_QUAL_KEYWORDS.has(t))) return { stars, mode };
      if (t === "__global") mode = "global";
      else if (t === "__stack") mode = "stack";
      this.lex.advance();
    }
  }

  // Type name without a declared identifier, as in casts and sizeof.
  private parseTypeName(): CType {
    const { base } = this.parseDeclSpec();
    return this.parseDeclarator(base).type;
  }

  private wrapPointers(base: CType, stars: number): CType {
    let t: CType = base;
    for (let i = 0; i < stars; i++) t = { kind: "pointer", to: t };
    return t;
  }

  // ---------- statements ----------

  private parseBlock(pos: SrcPos): CNode {
    const stmts: CNode[] = [];
    this.symbols.pushScope();
    while (!this.lex.ifText("}")) {
      if (this.lex.atEnd()) this.lex.throwHere("unexpected end of file, expected '}'");
      stmts.push(this.parseStatement());
    }
    this.symbols.popScope();
    return { kind: "block", pos, stmts };
  }

  private parseStatement(): CNode {
    const pos = this.pos();
    if (this.lex.ifText(";")) return { kind: "block", pos, stmts: [] };
    if (this.lex.ifText("{")) return this.parseBlock(pos);
    if (this.lex.peekIdent("return")) return this.parseReturn();
    if (this.lex.peekIdent("if")) return this.parseIf();
    if (this.lex.peekIdent("while")) return this.parseWhile();
    if (this.lex.peekIdent("do")) return this.parseDoWhile();
    if (this.lex.peekIdent("for")) return this.parseFor();
    if (this.lex.peekIdent("switch")) return this.parseSwitch();
    if (this.lex.peekIdent("push_pop")) return this.parsePushPop();
    if (this.lex.peekIdent("asm")) return this.parseAsm();
    if (this.lex.peekIdent("break")) { this.lex.advance(); this.lex.needText(";"); return { kind: "break", pos }; }
    if (this.lex.peekIdent("continue")) { this.lex.advance(); this.lex.needText(";"); return { kind: "continue", pos }; }
    if (this.lex.peekIdent("goto")) {
      this.lex.advance();
      const label = this.lex.needIdent();
      this.lex.needText(";");
      return { kind: "goto", pos, label };
    }
    if (this.lex.peekIdent("case")) {
      this.lex.advance();
      const value = this.parseExpression();
      this.lex.needText(":");
      return { kind: "case", pos, value };
    }
    if (this.lex.peekIdent("default")) {
      this.lex.advance();
      this.lex.needText(":");
      return { kind: "default", pos };
    }
    // Label: IDENT ':'
    if (this.lex.kind === "ident" && this.lex.at(1).text === ":") {
      const name = this.lex.needIdent();
      this.lex.advance();
      return { kind: "label", pos, name };
    }
    if (this.lex.peekIdent("typedef")) { this.parseTypedef(); return { kind: "block", pos, stmts: [] }; }
    if (this.isDeclStart()) return this.parseLocalDecl();
    const e = this.parseExpressionWithComma();
    this.lex.needText(";");
    return e;
  }

  private isDeclStart(): boolean {
    const t = this.lex.text;
    if (this.lex.kind !== "ident") return false;
    if (BASE_TYPE_KEYWORDS.has(t)) return true;
    if (STORAGE_KEYWORDS.has(t)) return true;
    if (TYPE_QUAL_KEYWORDS.has(t)) return true;
    if (t === "struct" || t === "union" || t === "enum" || t === "typedef") return true;
    if (this.symbols.hasTypedef(t)) return true;
    return false;
  }

  private parseLocalDecl(): CNode {
    const pos = this.pos();
    const ts = this.parseDeclSpec();
    if (this.lex.ifText(";")) return { kind: "block", pos, stmts: [] };
    const stmts: CNode[] = [];
    for (;;) {
      const declPos = this.pos();
      const { name, type } = this.parseNamedDeclarator(ts.base);
      if (ts.storage === "static") {
        this.parseStaticLocal(name, type, declPos);
      } else {
        const init = this.parseAutoLocal({
          name, type, pos: declPos, storage: ts.storage, address: null, linkFile: null, initializer: null,
        });
        if (init) stmts.push(init);
      }
      if (!this.lex.ifText(",")) break;
    }
    this.lex.needText(";");
    return { kind: "block", pos, stmts };
  }

  // Declares the variable and returns the statement that initializes it.
  private parseAutoLocal(declared: CVariable): CNode | null {
    // The scope of the name starts before its initializer.
    this.symbols.declareVariable(declared);
    const value = this.lex.ifText("=") ? this.parseInitializerFor(declared.type) : null;
    const type = completeArray(declared.type, value);
    const local = type === declared.type ? declared : { ...declared, type };
    this.symbols.declareVariable(local);
    this.currentFunctionLocals.push(local);
    if (value === null) return null;
    const { pos, name } = local;
    if (value.kind === "list" || type.kind === "array") return { kind: "init", pos, variable: local, value };
    return { kind: "assign", pos, target: { kind: "var", pos, name, resolved: local }, value: value.expr };
  }

  private parseStaticLocal(name: string, type: CType, pos: SrcPos): void {
    const declared: CVariable = {
      name: `__v_${this.staticLocals.length}_${this.currentFunctionName}`, type, pos,
      storage: "static", address: null, linkFile: null, initializer: null,
    };
    this.symbols.declareVariable(declared, name);
    const initializer = this.lex.ifText("=") ? this.parseInitializerFor(type) : null;
    const variable = { ...declared, type: completeArray(type, initializer), initializer };
    this.symbols.declareVariable(variable, name);
    this.staticLocals.push(variable);
  }

  private parseInitializerFor(type: CType): InitializerValue {
    return normalizeInitializer(type, this.parseInitializer(), (message) => this.lex.throwHere(message));
  }

  private parseInitializer(): ParsedInitializer {
    if (!this.lex.ifText("{")) return { kind: "expr", expr: this.parseAssign() };
    const items: ParsedItem[] = [];
    while (!this.lex.ifText("}")) {
      const path = this.parseDesignators();
      items.push({ path, value: this.parseInitializer() });
      if (this.lex.ifText(",")) continue;
      this.lex.needText("}");
      break;
    }
    return { kind: "list", items };
  }

  // `[2].x =` in front of an initializer.
  private parseDesignators(): Designator[] {
    const path: Designator[] = [];
    for (;;) {
      if (this.lex.ifText("[")) {
        path.push({ kind: "index", index: foldConst(this.parseTernary()) });
        this.lex.needText("]");
      } else if (this.lex.ifText(".")) {
        path.push({ kind: "field", field: this.lex.needIdent() });
      } else {
        break;
      }
    }
    if (path.length > 0) this.lex.needText("=");
    return path;
  }

  private parseSwitch(): CNode {
    const pos = this.pos();
    this.lex.advance();
    this.lex.needText("(");
    const expr = this.parseExpressionWithComma();
    this.lex.needText(")");
    const body = this.parseStatement();
    return { kind: "switch", pos, expr, body };
  }

  private parseAsm(): CNode {
    const pos = this.pos();
    this.lex.advance(); // 'asm'
    // Optional parenthesised form: asm("text"); — gcc-style.
    if (this.lex.ifText("(")) {
      const parts: string[] = [];
      while (!this.lex.ifText(")")) {
        if (this.lex.atEnd()) this.lex.throwHere("unterminated asm(...)");
        parts.push(this.lex.text);
        this.lex.advance();
      }
      this.lex.ifText(";");
      return { kind: "asm", pos, text: parts.join(" ") };
    }
    this.lex.needText("{");
    const parts: string[] = [];
    let depth = 1;
    let lastLine = this.lex.line;
    let lastFile = this.lex.fileName;
    let lastColEnd = -1;
    while (depth > 0) {
      if (this.lex.atEnd()) this.lex.throwHere("unterminated asm { ... }");
      if (this.lex.peekText("{")) depth++;
      else if (this.lex.peekText("}")) { depth--; if (depth === 0) break; }
      const tok = this.lex.token;
      let sep: string;
      if (tok.line !== lastLine || tok.fileName !== lastFile) sep = "\n";
      else if (tok.column === lastColEnd) sep = ""; // no whitespace → keep glued, so `0F818h` stays one word
      else sep = " ";
      parts.push(sep, tok.text);
      lastLine = tok.line;
      lastFile = tok.fileName;
      lastColEnd = tok.column + tok.text.length;
      this.lex.advance();
    }
    this.lex.advance(); // closing '}'
    return { kind: "asm", pos, text: parts.join("").trimStart() };
  }

  private parseReturn(): CNode {
    const pos = this.pos();
    this.lex.advance();
    let value: CNode | null = null;
    if (!this.lex.peekText(";")) value = this.parseExpressionWithComma();
    this.lex.needText(";");
    return { kind: "return", pos, value };
  }

  private parseIf(): CNode {
    const pos = this.pos();
    this.lex.advance();
    this.lex.needText("(");
    const cond = this.parseExpressionWithComma();
    this.lex.needText(")");
    const then = this.parseStatement();
    let els: CNode | null = null;
    if (this.lex.peekIdent("else")) {
      this.lex.advance();
      els = this.parseStatement();
    }
    return { kind: "if", pos, cond, then, else: els };
  }

  private parseWhile(): CNode {
    const pos = this.pos();
    this.lex.advance();
    this.lex.needText("(");
    const cond = this.parseExpressionWithComma();
    this.lex.needText(")");
    const body = this.parseStatement();
    return { kind: "while", pos, cond, body };
  }

  private parseDoWhile(): CNode {
    const pos = this.pos();
    this.lex.advance();
    const body = this.parseStatement();
    if (!this.lex.peekIdent("while")) this.lex.throwUnexpected("expected 'while'");
    this.lex.advance();
    this.lex.needText("(");
    const cond = this.parseExpressionWithComma();
    this.lex.needText(")");
    this.lex.needText(";");
    return { kind: "do", pos, body, cond };
  }

  private parseFor(): CNode {
    const pos = this.pos();
    this.lex.advance();
    this.lex.needText("(");
    let init: CNode | null = null;
    if (!this.lex.ifText(";")) {
      if (this.isDeclStart()) init = this.parseLocalDecl(); // consumes trailing ';'
      else { init = this.parseExpressionWithComma(); this.lex.needText(";"); }
    }
    let cond: CNode | null = null;
    if (!this.lex.ifText(";")) { cond = this.parseExpressionWithComma(); this.lex.needText(";"); }
    let step: CNode | null = null;
    if (!this.lex.peekText(")")) step = this.parseExpressionWithComma();
    this.lex.needText(")");
    const body = this.parseStatement();
    return { kind: "for", pos, init, cond, step, body };
  }

  private parseExpressionWithComma(): CNode {
    let e = this.parseExpression();
    while (this.lex.peekText(",")) {
      const pos = this.pos();
      this.lex.advance();
      const rhs = this.parseExpression();
      e = { kind: "binary", pos, op: "comma", lhs: e, rhs };
    }
    return e;
  }

  private parsePushPop(): CNode {
    const pos = this.pos();
    this.lex.advance();
    this.lex.needText("(");
    const regs: CNode[] = [];
    if (!this.lex.ifText(")")) {
      for (;;) {
        regs.push(this.parseAssign());
        if (this.lex.ifText(")")) break;
        this.lex.needText(",");
      }
    }
    this.lex.needText("{");
    const body = this.parseBlock(pos);
    return { kind: "pushPop", pos, regs, body };
  }

  // ---------- expressions (precedence ladder, lowest first) ----------

  private parseExpression(): CNode {
    return this.parseAssign();
  }

  private parseAssign(): CNode {
    const pos = this.pos();
    const lhs = this.parseTernary();
    if (this.lex.ifText("=")) {
      const rhs = this.parseAssign();
      return { kind: "assign", pos, target: lhs, value: rhs };
    }
    for (const [op, bop] of COMPOUND_ASSIGN) {
      if (this.lex.ifText(op)) {
        const rhs = this.parseAssign();
        return { kind: "compound", pos, op: bop, target: lhs, value: rhs };
      }
    }
    return lhs;
  }

  private parseTernary(): CNode {
    const pos = this.pos();
    const cond = this.parseLogicalOr();
    if (this.lex.ifText("?")) {
      const a = this.parseAssign();
      this.lex.needText(":");
      const b = this.parseAssign();
      return { kind: "ternary", pos, cond, then: a, else: b };
    }
    return cond;
  }

  private parseLogicalOr(): CNode { return this.parseLeftAssoc("logor", ["||"], () => this.parseLogicalAnd()); }
  private parseLogicalAnd(): CNode { return this.parseLeftAssoc("logand", ["&&"], () => this.parseBitOr()); }
  private parseBitOr(): CNode { return this.parseLeftAssoc("or", ["|"], () => this.parseBitXor()); }
  private parseBitXor(): CNode { return this.parseLeftAssoc("xor", ["^"], () => this.parseBitAnd()); }
  private parseBitAnd(): CNode { return this.parseLeftAssoc("and", ["&"], () => this.parseEquality()); }
  private parseEquality(): CNode {
    return this.parseLeftAssocMap([["==", "eq"], ["!=", "ne"]], () => this.parseRelational());
  }
  private parseRelational(): CNode {
    return this.parseLeftAssocMap([["<=", "le"], [">=", "ge"], ["<", "lt"], [">", "gt"]], () => this.parseShift());
  }
  private parseShift(): CNode {
    return this.parseLeftAssocMap([["<<", "shl"], [">>", "shr"]], () => this.parseAdditive());
  }
  private parseAdditive(): CNode {
    return this.parseLeftAssocMap([["+", "add"], ["-", "sub"]], () => this.parseMultiplicative());
  }
  private parseMultiplicative(): CNode {
    return this.parseLeftAssocMap([["*", "mul"], ["/", "div"], ["%", "mod"]], () => this.parseUnary());
  }

  private parseLeftAssoc(op: BinaryOp, tokens: string[], next: () => CNode): CNode {
    let lhs = next();
    for (;;) {
      const pos = this.pos();
      const match = tokens.find((t) => this.lex.peekText(t));
      if (match === undefined) break;
      this.lex.advance();
      const rhs = next();
      lhs = { kind: "binary", pos, op, lhs, rhs };
    }
    return lhs;
  }

  private parseLeftAssocMap(map: Array<[string, BinaryOp]>, next: () => CNode): CNode {
    let lhs = next();
    outer: for (;;) {
      const pos = this.pos();
      for (const [tok, op] of map) {
        if (this.lex.peekText(tok)) {
          this.lex.advance();
          const rhs = next();
          lhs = { kind: "binary", pos, op, lhs, rhs };
          continue outer;
        }
      }
      break;
    }
    return lhs;
  }

  private parseUnary(): CNode {
    const pos = this.pos();
    if (this.lex.ifText("+")) {
      const arg = this.parseUnary();
      return { kind: "cast", pos, type: promote(exprType(arg)), arg };
    }
    for (const [tok, op] of UNARY_OPS) {
      if (this.lex.ifText(tok)) {
        const arg = this.parseUnary();
        return { kind: "unary", pos, op, arg };
      }
    }
    if (this.lex.peekText("(") && this.peekIsTypeAfterParen()) {
      this.lex.advance();
      const type = this.parseTypeName();
      this.lex.needText(")");
      return { kind: "cast", pos, type, arg: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  private peekIsTypeAfterParen(): boolean {
    const t1 = this.lex.at(1);
    if (t1.kind !== "ident") return false;
    const name = t1.text;
    if (BASE_TYPE_KEYWORDS.has(name)) return true;
    if (TYPE_QUAL_KEYWORDS.has(name)) return true;
    if (name === "struct" || name === "union" || name === "enum") return true;
    if (this.symbols.hasTypedef(name)) return true;
    return false;
  }

  private parsePostfix(): CNode {
    let node = this.parsePrimary();
    for (;;) {
      const pos = this.pos();
      if (this.lex.ifText("(")) {
        const args: CNode[] = [];
        if (!this.lex.ifText(")")) {
          for (;;) {
            args.push(this.parseAssign());
            if (!this.lex.ifText(",")) break;
          }
          this.lex.needText(")");
        }
        node = { kind: "call", pos, target: node, args };
        continue;
      }
      if (this.lex.ifText("[")) {
        const index = this.parseExpressionWithComma();
        this.lex.needText("]");
        // Model as *(node + index).
        const plus: CNode = { kind: "binary", pos, op: "add", lhs: node, rhs: index };
        node = { kind: "unary", pos, op: "deref", arg: plus };
        continue;
      }
      if (this.lex.peekText(".") || this.lex.peekText("->")) {
        const arrow = this.lex.peekText("->");
        this.lex.advance();
        const field = this.lex.needIdent();
        node = { kind: "member", pos, object: node, field, arrow };
        continue;
      }
      if (this.lex.ifText("++")) { node = { kind: "unary", pos, op: "postinc", arg: node }; continue; }
      if (this.lex.ifText("--")) { node = { kind: "unary", pos, op: "postdec", arg: node }; continue; }
      break;
    }
    return node;
  }

  private parsePrimary(): CNode {
    const pos = this.pos();
    if (this.lex.kind === "integer") {
      const { text, integer = 0n, suffix = "" } = this.lex.token;
      const literal = integerLiteral(text, integer, suffix);
      if (literal === null) this.lex.throwHere(`invalid suffix "${suffix}" on integer constant`);
      this.lex.advance();
      return { kind: "const", pos, ...literal };
    }
    if (this.lex.kind === "string2") {
      let value = "";
      while (this.lex.kind === "string2") {
        value += decodeEscapes(this.lex.text);
        this.lex.advance();
      }
      return { kind: "const", pos, type: { kind: "pointer", to: CHAR }, value };
    }
    if (this.lex.kind === "string1") {
      const value = BigInt(decodeEscapes(this.lex.text).charCodeAt(0) || 0);
      this.lex.advance();
      return { kind: "const", pos, type: INT, value };
    }
    if (this.lex.ifText("(")) {
      const e = this.parseExpressionWithComma();
      this.lex.needText(")");
      return e;
    }
    if (this.lex.peekIdent("sizeof")) {
      this.lex.advance();
      let size: number;
      if (this.lex.peekText("(") && this.peekIsTypeAfterParen()) {
        this.lex.advance();
        size = Math.max(sizeOf(this.parseTypeName()), 1);
        this.lex.needText(")");
      } else {
        size = sizeOfExpr(this.parseUnary());
      }
      return { kind: "const", pos, type: UINT, value: BigInt(size) };
    }
    if (this.lex.kind === "ident") {
      const name = this.lex.text;
      this.lex.advance();
      const enumValue = this.symbols.lookupEnumConstant(name);
      if (enumValue !== null) {
        return { kind: "const", pos, type: INT, value: enumValue };
      }
      const resolved = this.symbols.lookupVariable(name) ?? this.undeclaredBuiltin(name, pos);
      return { kind: "var", pos, name: resolved?.name ?? name, resolved };
    }
    this.lex.throwUnexpected("expected expression");
  }

  // Without its type, `p = puts` would read the code of puts as a variable. A
  // plain call does not need it.
  private undeclaredBuiltin(name: string, pos: SrcPos): CVariable | null {
    const type = this.lex.peekText("(") ? null : builtinFunctionType(name);
    return type && { name, type, pos, storage: "extern", address: null, linkFile: null, initializer: null };
  }

  // ---------- helpers ----------

  private pos(): SrcPos {
    return { file: this.lex.fileName, line: this.lex.line, column: this.lex.column };
  }
}

// T[a][b] ≡ array-of(array-of(T, b), a).
function arrayOf(base: CType, dims: ReadonlyArray<number | null>): CType {
  return dims.reduceRight<CType>((of, length) => ({ kind: "array", of, length }), base);
}

const COMPOUND_ASSIGN: Array<[string, BinaryOp]> = [
  ["+=", "add"], ["-=", "sub"], ["*=", "mul"], ["/=", "div"], ["%=", "mod"],
  ["<<=", "shl"], [">>=", "shr"], ["&=", "and"], ["|=", "or"], ["^=", "xor"],
];

const UNARY_OPS: Array<[string, UnaryOp]> = [
  ["++", "preinc"], ["--", "predec"],
  ["-", "neg"], ["!", "not"], ["~", "bnot"],
  ["*", "deref"], ["&", "addr"],
];

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  a: "\x07", b: "\b", e: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v",
};

// Contents of a string or character literal; `text` includes the quotes.
function decodeEscapes(text: string): string {
  return text.slice(1, -1).replace(/\\(?:x([0-9a-fA-F]+)|([0-7]{1,3})|([^]))/g, (_, hex, octal, char) => {
    if (hex !== undefined) return String.fromCharCode(parseInt(hex, 16));
    if (octal !== undefined) return String.fromCharCode(parseInt(octal, 8));
    return SIMPLE_ESCAPES[char] ?? char;
  });
}
