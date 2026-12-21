// Hattele parser — recursive descent + Pratt expression parsing.
// Rust-like surface syntax with Hattele contracts:
//   #[total] pub fn at(&self, i: usize) -> i64
//       requires { i >= 0 } ensures { result >= 0 } { ... }

import type { Lexer, Tok } from "./lexer.ts";

export interface Span { s: number; e: number; line: number; col: number }
export class ParseError extends Error {
  line: number; col: number; pos: number;
  constructor(msg: string, tok: Tok) { super(msg); this.line = tok.line; this.col = tok.col; this.pos = tok.s; }
}
const span = (t: Tok): Span => ({ s: t.s, e: t.e, line: t.line, col: t.col });

const BLOCK_LIKE = new Set(["if", "match", "while", "for", "loop", "block"]);
const BIN_PREC: Record<string, number> = {
  "||": 2, "&&": 3, "==": 4, "!=": 4, "<": 5, "<=": 5, ">": 5, ">=": 5,
  "|": 6, "^": 7, "&": 8, "<<": 9, ">>": 9, "+": 10, "-": 10, "*": 11, "/": 11, "%": 11,
};
const ASSIGN_OPS = new Set(["=", "+=", "-=", "*=", "/=", "%=", "<<=", ">>="]);

export class Parser {
  toks: Tok[]; i = 0; lex: Lexer; noStructLit = 0; docIdx = 0;
  constructor(toks: Tok[], lex: Lexer) { this.toks = toks; this.lex = lex; }

  peek(k = 0): Tok { return this.toks[Math.min(this.i + k, this.toks.length - 1)]; }
  next(): Tok { return this.toks[this.i++]; }
  at(t: string): boolean { return this.peek().t === t; }
  atId(name?: string): boolean { const p = this.peek(); return p.t === "id" && (name === undefined || this.name(p) === name); }
  eat(t: string): Tok | null { return this.at(t) ? this.next() : null; }
  name(t: Tok): string { return t.t === "id" ? this.lex.sym(t.v) : String(t.v); }
  err(msg: string, tok = this.peek()): never { throw new ParseError(msg, tok); }
  expect(t: string): Tok {
    if (!this.at(t)) this.err(`expected '${t}' but found '${this.describe(this.peek())}'`);
    return this.next();
  }
  describe(t: Tok): string {
    if (t.t === "eof") return "end of file";
    if (t.t === "id") return this.name(t);
    if (t.t === "num") return String(t.v);
    if (t.t === "str") return JSON.stringify(t.v);
    return t.t;
  }
  eatId(name: string): Tok | null { return this.atId(name) ? this.next() : null; }
  // Nested generics: Vec<Vec<T>> lexes the closing >> as one shift token.
  atGt(): boolean { const t = this.peek().t; return t === ">" || t === ">>"; }
  eatGt(): boolean {
    const p = this.peek();
    if (p.t === ">") { this.next(); return true; }
    if (p.t === ">>") { p.t = ">"; p.e = p.s + 1; return true; }
    return false;
  }
  expectGt(): void { if (!this.eatGt()) this.err("expected '>'"); }

  lastAttrInner = false;
  // ---- attributes: #[total] #![total] #[derive(Drop, Clone)] ----
  parseAttrs(): string[] {
    const attrs: string[] = [];
    let inner = false;
    while (this.at("#")) {
      this.next();
      if (this.eat("!")) inner = true;
      this.expect("[");
      let s = "";
      let depth = 1;
      while (depth > 0) {
        const t = this.next();
        if (t.t === "eof") this.err("unterminated attribute", t);
        if (t.t === "[") depth++;
        else if (t.t === "]") { depth--; if (depth === 0) break; }
        s += t.t === "id" ? this.name(t) : t.t === "str" ? JSON.stringify(t.v) : String(t.v);
        if (depth > 0 && this.peek().t !== "]") s += " ";
      }
      attrs.push(s.trim());
    }
    this.lastAttrInner = inner;
    return attrs;
  }

  skipWhere(): void {
    if (!this.at("where")) return;
    this.next();
    let depth = 0;
    while (!this.at("eof")) {
      const t = this.peek().t;
      if (depth === 0 && (t === "{" || t === ";")) break;
      if (t === "<" || t === "(" || t === "[") depth++;
      else if (t === ">" || t === ")" || t === "]") depth--;
      this.next();
    }
  }

  parseGenerics(): string[] {
    const gs: string[] = [];
    if (!this.eat("<")) return gs;
    while (!this.atGt() && !this.at("eof")) {
      if (this.at("id")) {
        gs.push(this.name(this.next()));
        if (this.eat(":")) {
          // bounds: A + B (paths), skip tokens until , or >
          let depth = 0;
          while (!this.at("eof")) {
            const t = this.peek().t;
            if (depth === 0 && (t === "," || t === ">" || t === ">>")) break;
            if (t === "<" || t === "(" || t === "[") depth++;
            else if (t === ">" || t === ")" || t === "]") { if (depth === 0) break; depth--; }
            this.next();
          }
        } else if (this.eat("=")) {
          this.parseType();
        }
      } else this.next();
      if (!this.eat(",")) break;
    }
    this.expectGt();
    return gs;
  }

  parseType(): any {
    const t = this.peek();
    if (this.eat("&")) {
      const mut = !!this.eat("mut");
      // &[T] / &str supported as ref to slice/str via inner type
      const inner = this.at("[") ? this.parseType() : this.parseType();
      return { k: "tref", mut, inner, sp: span(t) };
    }
    if (this.eat("(")) {
      const elems: any[] = [];
      if (!this.at(")")) {
        elems.push(this.parseType());
        while (this.eat(",")) { if (this.at(")")) break; elems.push(this.parseType()); }
      }
      this.expect(")");
      if (elems.length === 1) return elems[0];
      return { k: "ttuple", elems, sp: span(t) };
    }
    if (this.eat("[")) {
      const inner = this.parseType();
      if (this.eat(";")) {
        const len = this.at(";") ? null : this.parseExpr();
        this.expect("]");
        return { k: "tarray", inner, len, sp: span(t) };
      }
      this.expect("]");
      return { k: "tslice", inner, sp: span(t) };
    }
    if (t.t === "id" || t.t === "Self" || t.t === "self") {
      this.next();
      const parts = [t.t === "id" ? this.name(t) : t.t];
      let args: any[] = [];
      while (this.at("::")) {
        // could be a path type like std::vec::Vec<T> or type arg Vec<T>
        this.next();
        if (this.at("<")) break; // leave for arg parsing below on last segment
        if (this.at("id")) { parts.push(this.name(this.next())); continue; }
        break;
      }
      if (this.eat("<")) {
        while (!this.atGt() && !this.at("eof")) {
          args.push(this.parseType());
          if (!this.eat(",")) break;
        }
        this.expectGt();
      }
      return { k: "tname", name: parts.join("::"), args, sp: span(t) };
    }
    if (this.eat("dyn")) {
      const inner = this.parseType();
      return { k: "tdyn", inner, sp: span(t) };
    }
    this.err(`expected a type but found '${this.describe(t)}'`);
  }

  takeDocFor(nextLine: number): string | null {
    const docs = this.lex.docComments ?? [];
    const taken: string[] = [];
    while (this.docIdx < docs.length && docs[this.docIdx].line < nextLine) {
      taken.push(docs[this.docIdx].text);
      this.docIdx++;
    }
    if (!taken.length) return null;
    // only attach when the block is contiguous with the item (ends on prev line)
    const lastLine = docs[this.docIdx - 1].line;
    if (lastLine === nextLine - 1 || lastLine === nextLine) return taken.join("\n");
    return null;
  }

  parseProgram(): any {
    const items: any[] = [];
    const imports: any[] = [];
    const crateAttrs: string[] = [];
    while (!this.at("eof")) {
      const doc = this.takeDocFor(this.peek().line);
      const attrs = this.parseAttrs();
      const inner = this.lastAttrInner;
      if (attrs.length && inner && items.length === 0 && imports.length === 0) crateAttrs.push(...attrs);
      if (this.at("eof")) break;
      const item = this.parseItem(inner ? [] : attrs);
      if (doc) item.doc = doc;
      if (item.k === "use") imports.push(item);
      else items.push(item);
    }
    return { k: "program", items, imports, crateAttrs };
  }

  parseItem(attrs: string[]): any {
    const t = this.peek();
    const pubTok = this.eat("pub");
    if (this.at("fn") || (this.atId("async") && this.peek(1).t === "fn")) return this.parseFn(attrs, !!pubTok, false);
    if (this.at("struct")) return this.parseStruct(attrs, !!pubTok);
    if (this.at("enum")) return this.parseEnum(attrs, !!pubTok);
    if (this.at("impl")) return this.parseImpl(attrs);
    if (this.at("trait")) return this.parseTrait(attrs, !!pubTok);
    if (this.at("const")) {
      this.next();
      const nm = this.expect("id");
      if (this.eat(":")) { /* type below */ }
      const ty = this.parseType();
      this.expect("=");
      const value = this.parseExpr();
      this.expect(";");
      return { k: "const", name: this.name(nm), ty, value, attrs, pub: !!pubTok, sp: span(nm) };
    }
    if (this.at("type")) {
      this.next();
      const nm = this.expect("id");
      const gs = this.parseGenerics();
      this.expect("=");
      const aliased = this.parseType();
      this.expect(";");
      return { k: "typealias", name: this.name(nm), generics: gs, aliased, attrs, sp: span(nm) };
    }
    if (this.at("mod")) {
      this.next();
      const nm = this.expect("id");
      if (this.eat(";")) return { k: "mod", name: this.name(nm), inline: null, attrs, sp: span(nm) };
      this.expect("{");
      const items: any[] = [];
      while (!this.at("}") && !this.at("eof")) items.push(this.parseItem(this.parseAttrs()));
      this.expect("}");
      return { k: "mod", name: this.name(nm), inline: items, attrs, sp: span(nm) };
    }
    if (this.at("use")) {
      this.next();
      const first = this.peek();
      const segments: string[] = [];
      // consume until ';', collecting first path segments
      let depth = 0;
      while (!this.at("eof")) {
        const tk = this.peek();
        if (depth === 0 && tk.t === ";") break;
        if (tk.t === "{" || tk.t === "(" || tk.t === "[") depth++;
        else if (tk.t === "}" || tk.t === ")" || tk.t === "]") depth--;
        if (tk.t === "id" && depth === 0) segments.push(this.name(tk));
        this.next();
      }
      this.expect(";");
      return { k: "use", path: segments, sp: span(first) };
    }
    if (this.at("unsafe")) {
      // unsafe fn
      this.next();
      if (this.at("fn")) return this.parseFn(attrs, !!pubTok, true);
      this.err("expected `fn` after `unsafe` at item level");
    }
    this.err(`expected an item (fn/struct/enum/impl/trait/const) but found '${this.describe(t)}'`);
  }

  parseStruct(attrs: string[], pub: boolean): any {
    const kw = this.expect("struct");
    const nm = this.expect("id");
    const generics = this.parseGenerics();
    this.skipWhere();
    const name = this.name(nm);
    if (this.eat("(")) {
      const tupleFields: any[] = [];
      while (!this.at(")") && !this.at("eof")) {
        this.eat("pub");
        tupleFields.push(this.parseType());
        if (!this.eat(",")) break;
      }
      this.expect(")");
      this.expect(";");
      return { k: "struct", name, generics, fields: null, tupleFields, attrs, pub, sp: span(nm) };
    }
    if (this.eat("{")) {
      const fields: any[] = [];
      while (!this.at("}") && !this.at("eof")) {
        const fAttrs = this.parseAttrs();
        this.eat("pub");
        const ghostTok = this.atId("ghost") ? (this.next(), true) : null;
        const fname = this.expect("id");
        this.expect(":");
        if (ghostTok && this.at("{")) {
          this.next();
          const ghost = this.parseExpr();
          this.expect("}");
          fields.push({ name: this.name(fname), ty: null, ghost, attrs: fAttrs, sp: span(fname) });
        } else {
          const ty = this.parseType();
          fields.push({ name: this.name(fname), ty, ghost: null, attrs: fAttrs, sp: span(fname) });
        }
        if (!this.eat(",")) break;
      }
      this.expect("}");
      return { k: "struct", name, generics, fields, tupleFields: null, attrs, pub, sp: span(kw) };
    }
    this.expect(";");
    return { k: "struct", name, generics, fields: [], tupleFields: null, unit: true, attrs, pub, sp: span(nm) };
  }

  parseEnum(attrs: string[], pub: boolean): any {
    this.expect("enum");
    const nm = this.expect("id");
    const generics = this.parseGenerics();
    this.skipWhere();
    this.expect("{");
    const variants: any[] = [];
    while (!this.at("}") && !this.at("eof")) {
      this.eat("pub");
      const v = this.expect("id");
      const variant: any = { name: this.name(v), fields: null, structFields: null, sp: span(v) };
      if (this.eat("(")) {
        variant.fields = [];
        while (!this.at(")") && !this.at("eof")) {
          variant.fields.push(this.parseType());
          if (!this.eat(",")) break;
        }
        this.expect(")");
      } else if (this.eat("{")) {
        variant.structFields = [];
        while (!this.at("}") && !this.at("eof")) {
          this.eat("pub");
          const f = this.expect("id");
          this.expect(":");
          variant.structFields.push({ name: this.name(f), ty: this.parseType(), sp: span(f) });
          if (!this.eat(",")) break;
        }
        this.expect("}");
      }
      variants.push(variant);
      if (!this.eat(",")) break;
    }
    this.expect("}");
    return { k: "enum", name: this.name(nm), generics, variants, attrs, pub, sp: span(nm) };
  }

  parseContractClauses(): any {
    const c: any = { requires: [], ensures: [], decreases: null, invariant: null };
    for (;;) {
      if (this.atId("requires")) {
        this.next(); this.expect("{");
        const e = this.parseExpr();
        this.expect("}");
        c.requires.push(e);
      } else if (this.atId("ensures")) {
        this.next(); this.expect("{");
        const e = this.parseExpr();
        this.expect("}");
        c.ensures.push(e);
      } else if (this.atId("decreases")) {
        this.next(); this.expect("{");
        c.decreases = this.parseExpr();
        this.expect("}");
      } else if (this.atId("invariant")) {
        this.next(); this.expect("{");
        c.invariant = this.parseExpr();
        this.expect("}");
      } else break;
    }
    return c;
  }

  parseParams(): any[] {
    this.expect("(");
    const params: any[] = [];
    while (!this.at(")") && !this.at("eof")) {
      const t = this.peek();
      // &self / &mut self / self
      if (this.at("&") || this.at("self")) {
        let selfKind = "self";
        if (this.eat("&")) {
          selfKind = this.eat("mut") ? "mutref" : "ref";
          if (this.at("mut") && selfKind === "ref") { this.next(); selfKind = "mutref"; }
        }
        const st = this.expect("self");
        let ty = null;
        if (this.eat(":")) ty = this.parseType();
        params.push({ name: "self", ty, selfKind, sp: span(st) });
      } else {
        let mut = false;
        const secretParam = !!this.eatId("secret");
        if (this.at("mut")) { this.next(); mut = true; }
        const nm = this.next();
        if (!(nm.t === "id" || nm.t === "_")) this.err(`expected a parameter name but found '${this.describe(nm)}'`, nm);
        let ty = null;
        if (this.eat(":")) ty = this.parseType();
        params.push({ name: nm.t === "_" ? "_" : this.name(nm), ty, selfKind: null, mut, secret: secretParam, sp: span(nm) });
      }
      if (!this.eat(",")) break;
      t; // silence
    }
    this.expect(")");
    return params;
  }

  parseFn(attrs: string[], pub: boolean, unsafe: boolean, traitDecl = false): any {
    const asyncTok = this.eatId("async");
    const kw = this.expect("fn");
    const nmTok = this.peek();
    let name = "<anon>";
    if (nmTok.t === "id") { this.next(); name = this.name(nmTok); }
    else if (nmTok.t === "self") { this.next(); name = "self"; }
    const generics = this.parseGenerics();
    const params = this.parseParams();
    let ret = null;
    if (this.eat("->")) ret = this.parseType();
    let contracts = this.parseContractClauses();
    this.skipWhere();
    const more = this.parseContractClauses();
    contracts.requires.push(...more.requires);
    contracts.ensures.push(...more.ensures);
    if (more.decreases && !contracts.decreases) contracts.decreases = more.decreases;
    if (more.invariant && !contracts.invariant) contracts.invariant = more.invariant;
    let body: any = null;
    if (traitDecl && this.eat(";")) body = null;
    else if (this.eat(";")) body = null;
    else body = this.parseBlock();
    return { k: "fn", name, generics, params, ret, contracts, body, attrs, pub, unsafe, async: !!asyncTok, sp: span(kw) };
  }

  parseImpl(attrs: string[]): any {
    const kw = this.expect("impl");
    const generics = this.parseGenerics();
    const first = this.parseType();
    let traitName: string | null = null;
    let forType: any = first;
    if (this.at("for")) {
      this.next();
      traitName = first.k === "tname" ? first.name : null;
      forType = this.parseType();
    }
    this.skipWhere();
    this.expect("{");
    const items: any[] = [];
    while (!this.at("}") && !this.at("eof")) {
      const a = this.parseAttrs();
      this.eat("pub");
      if (this.at("fn")) items.push(this.parseFnForImpl(a));
      else if (this.at("const")) {
        this.next();
        const nm = this.expect("id");
        this.eat(":");
        const ty = this.atId() || this.at("&") ? this.parseType() : null;
        this.expect("=");
        const value = this.parseExpr();
        this.expect(";");
        items.push({ k: "const", name: this.name(nm), ty, value, attrs: a, sp: span(nm) });
      } else if (this.at("type")) {
        this.next(); const nm = this.expect("id"); this.expect("="); const aliased = this.parseType(); this.expect(";");
        items.push({ k: "typealias", name: this.name(nm), generics: [], aliased, attrs: a, sp: span(nm) });
      } else this.err(`expected fn/const/type in impl but found '${this.describe(this.peek())}'`);
    }
    this.expect("}");
    return { k: "impl", generics, traitName, forType, items, attrs, sp: span(kw) };
  }

  parseFnForImpl(attrs: string[]): any {
    this.eat("pub");
    this.eat("unsafe");
    return this.parseFn(attrs, true, false);
  }

  parseTrait(attrs: string[], pub: boolean): any {
    this.expect("trait");
    const nm = this.expect("id");
    const generics = this.parseGenerics();
    if (this.eat(":")) {
      // supertraits until '{'
      let depth = 0;
      while (!this.at("eof")) {
        const t = this.peek().t;
        if (depth === 0 && t === "{") break;
        if (t === "<" || t === "(" || t === "[") depth++;
        else if (t === ">" || t === ")" || t === "]") depth--;
        this.next();
      }
    }
    this.expect("{");
    const items: any[] = [];
    while (!this.at("}") && !this.at("eof")) {
      const a = this.parseAttrs();
      this.eat("pub");
      if (this.at("fn")) items.push(this.parseFn(a, true, false, true));
      else if (this.at("const")) {
        this.next(); const cn = this.expect("id");
        this.eat(":"); const ty = this.parseType();
        let value = null;
        if (this.eat("=")) value = this.parseExpr();
        this.expect(";");
        items.push({ k: "const", name: this.name(cn), ty, value, attrs: a, sp: span(cn) });
      } else if (this.at("type")) {
        this.next(); const tn = this.expect("id");
        if (this.eat(":")) { while (!this.at(";") && !this.at("=") && !this.at("eof")) this.next(); }
        let aliased = null;
        if (this.eat("=")) aliased = this.parseType();
        this.expect(";");
        items.push({ k: "typealias", name: this.name(tn), generics: [], aliased, attrs: a, sp: span(tn) });
      } else if (this.atId("ghost")) {
        // ghost type member: ghost X = { ... }; store as typealias-ish
        this.next(); const gn = this.expect("id");
        this.expect("=");
        const aliased = this.at("{") ? (this.next(), this.parseExpr()) : this.parseType();
        if (this.at("}")) this.next();
        this.expect(";");
        items.push({ k: "typealias", name: this.name(gn), generics: [], aliased, ghost: true, attrs: a, sp: span(gn) });
      } else this.next();
    }
    this.expect("}");
    return { k: "trait", name: this.name(nm), generics, items, attrs, pub, sp: span(nm) };
  }

  // ---- blocks & statements ----
  parseBlock(): any {
    const t = this.expect("{");
    const stmts: any[] = [];
    let tail: any = null;
    while (!this.at("}") && !this.at("eof")) {
      const st = this.parseStmt(stmts);
      if (st === "tail") { tail = stmts.pop(); break; }
    }
    this.expect("}");
    return { k: "block", stmts, tail, sp: span(t) };
  }

  parseStmt(stmts: any[]): string | null {
    const t = this.peek();
    if (this.at("let")) {
      const kw = this.next();
      const secretTok = this.eatId("secret");
      const pat = this.parsePattern();
      let ty = null;
      if (this.eat(":")) ty = this.parseType();
      let init = null;
      if (this.eat("=")) init = this.parseExpr();
      this.expect(";");
      stmts.push({ k: "let", pat, ty, init, secret: !!secretTok, sp: span(kw) });
      return null;
    }
    if (this.at("return")) {
      const kw = this.next();
      let value = null;
      if (!this.at(";") && !this.at("}")) value = this.parseExpr();
      this.eat(";");
      stmts.push({ k: "return", value, sp: span(kw) });
      return null;
    }
    if (this.at("break")) {
      const kw = this.next();
      let value = null;
      if (!this.at(";") && !this.at("}")) value = this.parseExpr();
      this.eat(";");
      stmts.push({ k: "break", value, sp: span(kw) });
      return null;
    }
    if (this.at("continue")) {
      const kw = this.next();
      this.eat(";");
      stmts.push({ k: "continue", sp: span(kw) });
      return null;
    }
    // expression statement / tail
    const expr = this.parseExpr();
    if (this.eat(";")) {
      stmts.push({ k: "exprstmt", expr, sp: expr.sp });
      return null;
    }
    if (this.at("}")) {
      stmts.push(expr);
      return "tail";
    }
    if (BLOCK_LIKE.has(expr.k)) {
      stmts.push({ k: "exprstmt", expr, sp: expr.sp });
      return null;
    }
    this.err(`expected ';' but found '${this.describe(this.peek())}'`);
  }

  // ---- patterns ----
  parsePattern(): any {
    const t = this.peek();
    if (this.eat("&")) {
      const mut = !!this.eat("mut");
      return { k: "pref", mut, inner: this.parsePattern(), sp: span(t) };
    }
    if (this.eat("ref")) {
      const inner = this.parsePattern();
      return { k: "pref", mut: false, inner, sp: span(t) };
    }
    if (this.at("(")) {
      this.next();
      const elems: any[] = [];
      if (!this.at(")")) {
        elems.push(this.parsePattern());
        while (this.eat(",")) { if (this.at(")")) break; elems.push(this.parsePattern()); }
      }
      this.expect(")");
      if (elems.length === 1) return elems[0];
      return { k: "ptuple", elems, sp: span(t) };
    }
    if (this.at("_")) { this.next(); return { k: "pwild", sp: span(t) }; }
    if (this.at("num") || this.at("str") || this.at("char")) {
      const lit = this.next();
      // range pattern 0..=9 / 'a'..='z'
      if (this.at("..") || this.at("..=")) {
        const op = this.next().t;
        const hi = this.next();
        return { k: "prange", lo: lit.v, hi: hi.v, incl: op === "..=", litKind: lit.t, sp: span(lit) };
      }
      return { k: "plit", v: lit.v, litKind: lit.t, sp: span(lit) };
    }
    if (this.at("-")) {
      this.next();
      const lit = this.expect("num");
      return { k: "plit", v: -lit.v, litKind: "num", sp: span(lit) };
    }
    if (this.at("true") || this.at("false")) {
      const lit = this.next();
      return { k: "plit", v: lit.t === "true", litKind: "bool", sp: span(lit) };
    }
    if (this.at("mut")) {
      this.next();
      const nm = this.expect("id");
      return { k: "pname", name: this.name(nm), mut: true, sp: span(nm) };
    }
    if (t.t === "id" || t.t === "Self") {
      // path possibly variant/struct pattern
      const parts = this.parsePathParts();
      const last = parts[parts.length - 1];
      if (this.at("{")) {
        this.next();
        const fields: any[] = [];
        let rest = false;
        while (!this.at("}") && !this.at("eof")) {
          if (this.at("..")) { this.next(); rest = true; break; }
          const f = this.expect("id");
          let pat: any;
          if (this.eat(":")) pat = this.parsePattern();
          else pat = { k: "pname", name: this.name(f), mut: false, sp: span(f) };
          fields.push({ name: this.name(f), pat });
          if (!this.eat(",")) break;
        }
        this.expect("}");
        return { k: "pstruct", path: parts, fields, rest, sp: span(t) };
      }
      if (this.eat("(")) {
        const args: any[] = [];
        while (!this.at(")") && !this.at("eof")) {
          args.push(this.parsePattern());
          if (!this.eat(",")) break;
        }
        this.expect(")");
        return { k: "pvariant", path: parts, args, sp: span(t) };
      }
      if (parts.length > 1) return { k: "pvariant", path: parts, args: [], sp: span(t) };
      // bare capitalized name could be unit variant — decided by checker/compiler
      return { k: "pname_or_variant", name: last, path: parts, sp: span(t) };
    }
    this.err(`expected a pattern but found '${this.describe(t)}'`);
  }

  parsePathParts(): string[] {
    const parts: string[] = [];
    const first = this.next();
    parts.push(first.t === "id" ? this.name(first) : first.t);
    while (this.at("::")) {
      const nx = this.peek(1);
      if (nx.t !== "id" && nx.t !== "Self" && nx.t !== "self") break;
      this.next();
      const seg = this.next();
      parts.push(seg.t === "id" ? this.name(seg) : seg.t);
    }
    return parts;
  }

  // ---- expressions ----
  parseExpr(): any {
    // assignment (lowest)
    const lhs = this.parseRangeOrBinary();
    const t = this.peek();
    if (ASSIGN_OPS.has(t.t)) {
      this.next();
      const value = this.parseExpr();
      return { k: "assign", op: t.t, target: lhs, value, sp: lhs.sp };
    }
    return lhs;
  }

  parseRangeOrBinary(): any {
    if (this.at("..") || this.at("..=")) {
      const t = this.next();
      const hi = this.isTerminator(this.peek()) ? null : this.parseBinary(2);
      return { k: "range", lo: null, hi, incl: t.t === "..=", sp: span(t) };
    }
    const lo = this.parseBinary(2);
    if (this.at("..") || this.at("..=")) {
      const t = this.next();
      const hi = this.isTerminator(this.peek()) ? null : this.parseBinary(2);
      return { k: "range", lo, hi, incl: t.t === "..=", sp: span(t) };
    }
    return lo;
  }

  isTerminator(t: Tok): boolean {
    return ["eof", ";", ",", ")", "]", "}", "=>"].includes(t.t);
  }

  parseBinary(minPrec: number): any {
    let left = this.parseUnary();
    for (;;) {
      const t = this.peek();
      if (t.t === "as" && 2 >= minPrec) {
        this.next();
        const ty = this.parseType();
        left = { k: "cast", expr: left, ty, sp: left.sp };
        continue;
      }
      const prec = BIN_PREC[t.t];
      if (prec === undefined || prec < minPrec) break;
      this.next();
      const right = this.parseBinary(prec + 1);
      left = { k: "binary", op: t.t, l: left, r: right, sp: left.sp };
    }
    return left;
  }

  parseUnary(): any {
    const t = this.peek();
    if (t.t === "-" || t.t === "!" || t.t === "*" || t.t === "~") {
      this.next();
      const expr = this.parseUnary();
      return { k: "unary", op: t.t, expr, sp: span(t) };
    }
    if (t.t === "&") {
      this.next();
      const mut = !!this.eat("mut");
      const expr = this.parseUnary();
      return { k: "ref", mut, expr, sp: span(t) };
    }
    if (t.t === "move") {
      this.next();
      return this.parseUnary();
    }
    return this.parsePostfix(this.parsePrimary());
  }

  parsePostfix(expr: any): any {
    for (;;) {
      const t = this.peek();
      if (t.t === "(") {
        this.next();
        const args: any[] = [];
        while (!this.at(")") && !this.at("eof")) {
          args.push(this.parseExpr());
          if (!this.eat(",")) break;
        }
        this.expect(")");
        expr = { k: "call", f: expr, args, sp: expr.sp };
        continue;
      }
      if (t.t === "[") {
        this.next();
        const idx = this.parseExpr();
        this.expect("]");
        expr = { k: "index", obj: expr, idx, sp: expr.sp };
        continue;
      }
      if (t.t === ".") {
        const dot = this.next();
        const nt = this.peek();
        if (nt.t === "id") {
          this.next();
          const mname = this.name(nt);
          if (mname === "await" && !this.at("(")) {
            expr = { k: "await", expr, sp: span(nt) };
            continue;
          }
          // turbofish ::<...>(...)
          let turbo: any[] | null = null;
          if (this.at("::") && this.peek(1).t === "<") {
            this.next(); this.next();
            turbo = [];
            while (!this.atGt() && !this.at("eof")) {
              turbo.push(this.parseType());
              if (!this.eat(",")) break;
            }
            this.expectGt();
          }
          if (this.at("(")) {
            this.next();
            const args: any[] = [];
            while (!this.at(")") && !this.at("eof")) {
              args.push(this.parseExpr());
              if (!this.eat(",")) break;
            }
            this.expect(")");
            expr = { k: "method", obj: expr, name: mname, args, turbo, sp: span(nt) };
          } else {
            expr = { k: "field", obj: expr, name: mname, sp: span(nt) };
          }
          continue;
        }
        if (nt.t === "num" && !nt.f) {
          this.next();
          expr = { k: "field", obj: expr, name: String(nt.v), sp: span(dot) };
          continue;
        }
        this.err("expected a field or method name after '.'", nt);
      }
      if (t.t === "?") {
        this.next();
        expr = { k: "try", expr, sp: expr.sp };
        continue;
      }
      break;
    }
    return expr;
  }

  parsePrimary(): any {
    const t = this.peek();

    if (t.t === "num") { this.next(); return { k: "lit", v: t.v, litKind: t.f ? "float" : "int", sp: span(t) }; }
    if (t.t === "str") { this.next(); return { k: "lit", v: t.v, litKind: "str", sp: span(t) }; }
    if (t.t === "char") { this.next(); return { k: "lit", v: t.v, litKind: "char", sp: span(t) }; }
    if (t.t === "true" || t.t === "false") { this.next(); return { k: "lit", v: t.t === "true", litKind: "bool", sp: span(t) }; }
    if (t.t === "(") {
      this.next();
      if (this.eat(")")) return { k: "lit", v: null, litKind: "unit", sp: span(t) };
      const first = this.parseExpr();
      if (this.eat(",")) {
        const elems = [first];
        while (!this.at(")") && !this.at("eof")) {
          elems.push(this.parseExpr());
          if (!this.eat(",")) break;
        }
        this.expect(")");
        return { k: "tuple", elems, sp: span(t) };
      }
      this.expect(")");
      return first;
    }
    if (t.t === "[") {
      this.next();
      if (this.eat("]")) return { k: "array", elems: [], sp: span(t) };
      const first = this.parseExpr();
      if (this.eat(";")) {
        const count = this.parseExpr();
        this.expect("]");
        return { k: "arrayrepeat", elem: first, count, sp: span(t) };
      }
      const elems = [first];
      while (this.eat(",")) {
        if (this.at("]")) break;
        elems.push(this.parseExpr());
      }
      this.expect("]");
      return { k: "array", elems, sp: span(t) };
    }
    if (t.t === "{") return this.parseBlock();
    if (t.t === "unsafe") {
      this.next();
      const b = this.parseBlock();
      b.unsafe = true;
      return b;
    }
    if (this.atId("async") && this.peek(1).t === "{") {
      this.next();
      const body = this.parseBlock();
      return { k: "asyncblock", body, sp: span(t) };
    }
    if (t.t === "||") {
      // empty-param closure || expr
      this.next();
      const body = this.at("{") ? this.parseBlock() : this.parseExpr();
      return { k: "closure", params: [], body, block: body.k === "block", sp: span(t) };
    }
    if (t.t === "|") {
      // closure |a, b| body
      this.next();
      const params: any[] = [];
      while (!this.at("|") && !this.at("eof")) {
        if (this.at("mut")) this.next();
        const nm = this.next();
        if (nm.t !== "id" && nm.t !== "_") this.err("expected closure parameter", nm);
        let ty = null;
        if (this.eat(":")) ty = this.parseType();
        params.push({ name: nm.t === "_" ? "_" : this.name(nm), ty, sp: span(nm) });
        if (!this.eat(",")) break;
      }
      this.expect("|");
      let body: any;
      if (this.at("{")) body = this.parseBlock();
      else body = this.parseExpr();
      return { k: "closure", params, body, block: body.k === "block", sp: span(t) };
    }
    if (t.t === "if") return this.parseIf();
    if (t.t === "match") return this.parseMatch();
    if (t.t === "while") return this.parseWhile();
    if (t.t === "loop") return this.parseLoop();
    if (t.t === "for") return this.parseFor();
    if (t.t === "return") {
      this.next();
      let value = null;
      if (!this.isTerminator(this.peek())) value = this.parseExpr();
      return { k: "return", value, sp: span(t) };
    }
    if (t.t === "break") {
      this.next();
      let value = null;
      if (!this.isTerminator(this.peek())) value = this.parseExpr();
      return { k: "break", value, sp: span(t) };
    }
    if (t.t === "continue") { this.next(); return { k: "continue", sp: span(t) }; }
    if (t.t === "<") {
      // qualified path <Type>::name — parse and end with last name
      this.next();
      const ty = this.parseType();
      this.expect(">");
      this.expect("::");
      const parts = this.parsePathParts();
      return this.finishPath(parts, ty, span(t));
    }
    if (t.t === "id" || t.t === "Self" || t.t === "self") {
      const parts = this.parsePathParts();
      return this.finishPath(parts, null, span(t));
    }
    this.err(`expected an expression but found '${this.describe(t)}'`);
  }

  finishPath(parts: string[], _qual: any, sp: Span): any {
    const t = this.peek();
    // macro call: println!(...) / vec![...] / prove!{...}
    if (t.t === "!") {
      const name = parts[parts.length - 1];
      this.next();
      const dt = this.peek();
      if (name === "prove" && dt.t === "{") {
        this.next();
        const e = this.parseExpr();
        this.expect("}");
        return { k: "prove", expr: e, sp };
      }
      let args: any[] = [];
      if (dt.t === "(" || dt.t === "[") {
        const close = dt.t === "(" ? ")" : "]";
        this.next();
        while (!this.at(close) && !this.at("eof")) {
          args.push(this.parseExpr());
          if (!this.eat(",")) break;
        }
        this.expect(close);
      } else if (dt.t === "{") {
        this.next();
        while (!this.at("}") && !this.at("eof")) {
          args.push(this.parseExpr());
          if (!this.eat(",")) break;
        }
        this.expect("}");
      } else this.err("expected macro arguments");
      return { k: "macro", name, args, sp };
    }
    // struct literal: Name { ... }  (suppressed in conditions)
    if (t.t === "{" && this.noStructLit === 0) {
      // only if last segment starts uppercase or known struct-ish: use heuristic
      // In conditions we already suppressed. In statement-start position a
      // struct literal is still valid Rust-like here because block statements
      // starting with a path { are parsed as expressions by our stmt parser.
      this.next();
      const fields: any[] = [];
      while (!this.at("}") && !this.at("eof")) {
        const f = this.expect("id");
        let value: any;
        if (this.eat(":")) value = this.parseExpr();
        else value = { k: "name", name: this.name(f), sp: span(f) };
        fields.push({ name: this.name(f), value, sp: span(f) });
        if (!this.eat(",")) break;
      }
      this.expect("}");
      return { k: "structlit", path: parts, fields, sp };
    }
    if (parts.length === 1) return { k: "name", name: parts[0], sp };
    return { k: "path", parts, sp };
  }

  parseIf(): any {
    const t = this.expect("if");
    this.noStructLit++;
    const cond = this.parseExpr();
    this.noStructLit--;
    const then = this.parseBlock();
    let els: any = null;
    if (this.eat("else")) {
      if (this.at("if")) els = this.parseIf();
      else els = this.parseBlock();
    }
    return { k: "if", cond, then, els, sp: span(t) };
  }

  parseAnnotations(): any {
    const out: any = { invariant: null, decreases: null };
    for (;;) {
      if (this.atId("invariant")) { this.next(); this.expect("{"); out.invariant = this.parseExpr(); this.expect("}"); }
      else if (this.atId("decreases")) { this.next(); this.expect("{"); out.decreases = this.parseExpr(); this.expect("}"); }
      else break;
    }
    return out;
  }

  parseWhile(): any {
    const t = this.expect("while");
    this.noStructLit++;
    const cond = this.parseExpr();
    this.noStructLit--;
    const ann = this.parseAnnotations();
    const body = this.parseBlock();
    return { k: "while", cond, body, invariant: ann.invariant, decreases: ann.decreases, sp: span(t) };
  }

  parseLoop(): any {
    const t = this.expect("loop");
    const ann = this.parseAnnotations();
    const body = this.parseBlock();
    return { k: "loop", body, invariant: ann.invariant, decreases: ann.decreases, sp: span(t) };
  }

  parseFor(): any {
    const t = this.expect("for");
    const pat = this.parsePattern();
    this.expect("in");
    this.noStructLit++;
    const iter = this.parseExpr();
    this.noStructLit--;
    const ann = this.parseAnnotations();
    const body = this.parseBlock();
    return { k: "for", pat, iter, body, invariant: ann.invariant, decreases: ann.decreases, sp: span(t) };
  }

  parseMatch(): any {
    const t = this.expect("match");
    this.noStructLit++;
    const scrut = this.parseExpr();
    this.noStructLit--;
    this.expect("{");
    const arms: any[] = [];
    while (!this.at("}") && !this.at("eof")) {
      this.eat("|");
      const pats: any[] = [this.parsePattern()];
      while (this.eat("|")) pats.push(this.parsePattern());
      let guard = null;
      if (this.eat("if")) guard = this.parseExpr();
      this.expect("=>");
      let body: any;
      if (this.at("{")) body = this.parseBlock();
      else body = this.parseExpr();
      arms.push({ pats, guard, body, sp: body.sp });
      this.eat(",");
    }
    this.expect("}");
    return { k: "match", scrut, arms, sp: span(t) };
  }
}

export function parseSource(toks: Tok[], lex: Lexer): any {
  const p = new Parser(toks, lex);
  return p.parseProgram();
}
