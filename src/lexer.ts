// Hattele lexer — single pass, interned identifiers, span-tracked tokens.
// Designed for agent tooling: tokenize() is allocation-lean and the symbol
// table is shared with the parser so identifier compares are integer compares.

export interface Tok {
  t: string; // token kind: keyword text, operator text, or id/num/str/char/eof
  v: any; // id -> symbol id; num -> number; str/char -> decoded string
  f?: boolean; // num: is float
  x?: string; // num: type suffix (`5u8`)
  s: number; // start offset (UTF-16 code units)
  e: number; // end offset
  line: number;
  col: number;
}

const KEYWORDS = new Set([
  "fn", "let", "mut", "struct", "enum", "impl", "trait", "pub", "const", "type",
  "return", "if", "else", "match", "while", "loop", "for", "in", "break",
  "continue", "as", "true", "false", "unsafe", "move", "self", "Self", "where",
  "mod", "use", "ref",
]);

const NUM_SUFFIX = /^([iu](8|16|32|64|size)|f(32|64))$/;
const RADIX: Record<string, number> = { x: 16, X: 16, o: 8, O: 8, b: 2, B: 2 };
const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", "\\": "\\", '"': '"', "'": "'" };

const LETTER = /^[\p{L}\p{Nl}]$/u, LETTER_OR_MARK = /^[\p{L}\p{Nl}\p{M}\p{Nd}\p{Pc}\u200c\u200d]$/u;
const QUOTES = "\u2018\u2019\u201c\u201d";

export class LexError extends Error {
  line: number; col: number; pos: number;
  constructor(msg: string, pos: number, line: number, col: number) {
    super(msg);
    this.pos = pos; this.line = line; this.col = col;
  }
}

export class Lexer {
  symbols: string[] = [];
  src = "";
  private symMap = new Map<string, number>();
  docComments: { text: string; line: number; s: number; e: number }[] = [];

  intern(name: string): number {
    let id = this.symMap.get(name);
    if (id === undefined) {
      id = this.symbols.length;
      this.symMap.set(name, id);
      this.symbols.push(name);
    }
    return id;
  }
  sym(id: number): string { return this.symbols[id]; }

  tokenize(src: string): Tok[] {
    this.src = src;
    const out: Tok[] = [];
    const n = src.length;
    let i = src.charCodeAt(0) === 0xfeff ? 1 : 0, line = 1, col = 1;
    const adv = (k = 1) => {
      for (let j = 0; j < k; j++) {
        if (src.charCodeAt(i) === 10) { line++; col = 1; } else col++;
        i++;
      }
    };
    const push = (t: string, v: any, s: number, sl: number, sc: number, f?: boolean): Tok => {
      const tok: Tok = { t, v, s, e: i, line: sl, col: sc };
      if (f !== undefined) tok.f = f;
      out.push(tok);
      return tok;
    };
    // Integer literals must stay inside the checked i64 envelope
    // (+/-9007199254740991) so parsing never silently rounds a value.
    const pushInt = (v: number, s: number, sl: number, sc: number) => {
      if (!Number.isSafeInteger(v)) throw new LexError("integer literal out of range: exact integers are limited to +/-9007199254740991 (use a float for larger values)", s, sl, sc);
      return push("num", v, s, sl, sc, false);
    };
    /** The letters right after a number: a type name, or a mistake. */
    const suffix = (): string => {
      let j = i;
      while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
      const text = src.slice(i, j);
      if (text && !NUM_SUFFIX.test(text)) throw new LexError(`invalid suffix \`${text}\` on a number; allowed are i8 i16 i32 i64 isize u8 u16 u32 u64 usize f32 f64`, i, line, col);
      col += j - i; i = j;
      return text;
    };
    /** One escape sequence of a string or character, `i` at the backslash. */
    const escape = (): string => {
      const e = src[i + 1], bad = (msg: string) => new LexError(msg, i, line, col);
      if (e === "x") {
        const hex = src.slice(i + 2, i + 4);
        if (!/^[0-7][0-9a-fA-F]$/.test(hex)) throw bad("`\\x` needs two hex digits up to 7F; use `\\u{..}` for other characters");
        adv(4);
        return String.fromCharCode(parseInt(hex, 16));
      }
      if (e === "u") {
        const m = /^\{([0-9a-fA-F_]{1,8})\}/.exec(src.slice(i + 2, i + 13)), v = m ? parseInt(m[1].replace(/_/g, ""), 16) : NaN;
        if (!(v <= 0x10ffff) || (v >= 0xd800 && v <= 0xdfff)) throw bad("bad `\\u` escape: write a Unicode code point in hex, for example `\\u{1F600}`");
        adv(2 + m![0].length);
        return String.fromCodePoint(v);
      }
      const v = e === undefined ? undefined : ESCAPES[e];
      if (v === undefined) throw bad(`unknown escape \`\\${e ?? ""}\`; write \`\\\\\` for a backslash`);
      adv(2);
      return v;
    };

    while (i < n) {
      const ch = src[i];
      const code = src.charCodeAt(i);
      // whitespace
      if (code === 32 || code === 9) { i++; col++; continue; }
      if (code === 13) { i++; continue; }
      if (code === 10) { i++; line++; col = 1; continue; }
      // comments
      if (ch === "/" && src[i + 1] === "/") {
        // doc comments /// (but not ////) are recorded for parser/docgen
        if (src[i + 2] === "/" && src[i + 3] !== "/") {
          const ds = i, dline = line;
          let j = i + 3;
          while (j < n && src[j] !== "\n") j++;
          let text = src.slice(i + 3, j);
          if (text.startsWith(" ")) text = text.slice(1);
          this.docComments.push({ text: text.replace(/\r$/, ""), line: dline, s: ds, e: j });
        }
        while (i < n && src[i] !== "\n") adv();
        continue;
      }
      if (ch === "/" && src[i + 1] === "*") {
        const sl = line, sc = col, sp = i;
        let depth = 1; adv(2);
        while (i < n && depth > 0) {
          if (src[i] === "*" && src[i + 1] === "/") { depth--; adv(2); }
          else if (src[i] === "/" && src[i + 1] === "*") { depth++; adv(2); }
          else adv();
        }
        if (depth > 0) throw new LexError("unterminated block comment", sp, sl, sc);
        continue;
      }
      const s = i, sl = line, sc = col;

      // identifiers / keywords (raw strings r".." / r#".."# handled below)
      const isRawStringStart = ch === "r" && (src[i + 1] === '"' || src[i + 1] === "#");
      if (!isRawStringStart && ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || ch === "_" || code > 127)) {
        let j = i;
        while (j < n) {
          const c = src.charCodeAt(j);
          if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || src[j] === "_") { j++; continue; }
          if (c <= 127) break;
          // Letters of any script; not typographic quotes, invisible spaces and the like.
          const cp = String.fromCodePoint(src.codePointAt(j)!);
          if (!(j === i ? LETTER : LETTER_OR_MARK).test(cp)) break;
          j += cp.length;
        }
        if (j === i) throw new LexError(`unexpected character \`${String.fromCodePoint(src.codePointAt(i)!)}\` (U+${src.codePointAt(i)!.toString(16).toUpperCase().padStart(4, "0")})${QUOTES.includes(ch) ? "; write a plain quote" : ""}`, s, sl, sc);
        const word = src.slice(i, j);
        col += j - i; i = j;
        if (KEYWORDS.has(word)) push(word, word, s, sl, sc);
        else push("id", this.intern(word), s, sl, sc);
        continue;
      }

      // numbers
      if (code >= 48 && code <= 57) {
        let isFloat = false;
        if (out.length && out[out.length - 1].t === ".") {
          // `t.0.1`: a tuple index is digits only, never `0.1`
          while (i < n && src[i] >= "0" && src[i] <= "9") { i++; col++; }
          pushInt(parseInt(src.slice(s, i), 10), s, sl, sc);
          continue;
        }
        const radix = ch === "0" ? RADIX[src[i + 1]] : undefined;
        if (radix) {
          i += 2; col += 2;
          const start = i;
          while (i < n && (src[i] === "_" || parseInt(src[i], radix) >= 0)) { i++; col++; }
          const digits = src.slice(start, i).replace(/_/g, "");
          if (!digits) throw new LexError(`no digits after \`${src.slice(s, start)}\``, s, sl, sc);
          const x = suffix(), tok = pushInt(parseInt(digits, radix), s, sl, sc);
          if (x) tok.x = x;
          continue;
        }
        while (i < n) {
          const c = src[i];
          if ((c >= "0" && c <= "9") || c === "_") { { i++; col++; } continue; }
          if (c === "." && src[i + 1] !== ".") {
            // float only if digit (or e/E) follows the dot
            const nx = src[i + 1];
            if (nx !== undefined && ((nx >= "0" && nx <= "9"))) { isFloat = true; { i++; col++; } continue; }
            break;
          }
          if (c === "e" || c === "E") {
            const nx = src[i + 1];
            const nx2 = src[i + 2];
            if ((nx >= "0" && nx <= "9") || ((nx === "+" || nx === "-") && nx2 >= "0" && nx2 <= "9")) {
              isFloat = true; { i++; col++; }
              if (src[i] === "+" || src[i] === "-") { i++; col++; }
              continue;
            }
            break;
          }
          break;
        }
        const text = src.slice(s, i).replace(/_/g, ""), x = suffix();
        if (isFloat && x && x[0] !== "f") throw new LexError(`\`${src.slice(s, i)}\` is a decimal number and cannot be ${x}`, s, sl, sc);
        const tok = isFloat || x[0] === "f" ? push("num", parseFloat(text), s, sl, sc, true) : pushInt(parseInt(text, 10), s, sl, sc);
        if (x) tok.x = x;
        continue;
      }

      // raw strings r"..." r#"..."#
      if (ch === "r" && (src[i + 1] === '"' || src[i + 1] === "#")) {
        let hashes = 0, j = i + 1;
        while (src[j] === "#") { hashes++; j++; }
        if (src[j] === '"') {
          adv(j - i + 1);
          const close = '"' + "#".repeat(hashes);
          const start = i;
          const idx = src.indexOf(close, i);
          if (idx < 0) throw new LexError("unterminated raw string", s, sl, sc);
          while (i < idx) adv();
          const val = src.slice(start, idx);
          adv(close.length);
          push("str", val, s, sl, sc);
          continue;
        }
      }

      // strings
      if (ch === '"') {
        adv();
        let val = "";
        let closed = false;
        while (i < n) {
          const c = src[i];
          if (c === '"') { adv(); closed = true; break; }
          if (c === "\\") {
            if (src[i + 1] === "\n" || (src[i + 1] === "\r" && src[i + 2] === "\n")) { // line continuation: skip whitespace
              adv(src[i + 1] === "\r" ? 3 : 2);
              while (i < n && (src[i] === " " || src[i] === "\t")) adv();
            } else val += escape();
            continue;
          }
          if (c === "\n") throw new LexError("unterminated string", s, sl, sc);
          val += c; adv();
        }
        if (!closed) throw new LexError("unterminated string", s, sl, sc);
        push("str", val, s, sl, sc);
        continue;
      }

      // chars 'a' '\n'
      if (ch === "'") {
        adv();
        let val = "";
        if (src[i] === "\\") val = escape();
        else if (i < n && src[i] !== "'" && src[i] !== "\n") { val = String.fromCodePoint(src.codePointAt(i)!); adv(val.length); }
        if (!val || src[i] !== "'") {
          const text = /^'[^'\n]*'/.test(src.slice(s, s + 200));
          throw new LexError(text ? "a character literal holds exactly one character; use double quotes for a string" : "lifetimes and loop labels (`'a`) are not part of Hattele: references need no lifetimes", s, sl, sc);
        }
        adv();
        push("char", val, s, sl, sc);
        continue;
      }

      // operators (longest match, slice-free)
      {
        const c2 = src[i + 1];
        const emit = (op: string, len: number) => { i += len; col += len; push(op, op, s, sl, sc); };
        switch (ch) {
          case "<":
            if (c2 === "<") { if (src[i + 2] === "=") { emit("<<=", 3); continue; } emit("<<", 2); continue; }
            if (c2 === "=") { emit("<=", 2); continue; }
            break;
          case ">":
            if (c2 === ">") { if (src[i + 2] === "=") { emit(">>=", 3); continue; } emit(">>", 2); continue; }
            if (c2 === "=") { emit(">=", 2); continue; }
            break;
          case "+": if (c2 === "=") { emit("+=", 2); continue; } break;
          case "-": if (c2 === "=") { emit("-=", 2); continue; } if (c2 === ">") { emit("->", 2); continue; } break;
          case "*": if (c2 === "=") { emit("*=", 2); continue; } break;
          case "/": if (c2 === "=") { emit("/=", 2); continue; } break;
          case "%": if (c2 === "=") { emit("%=", 2); continue; } break;
          case "=": if (c2 === "=") { emit("==", 2); continue; } if (c2 === ">") { emit("=>", 2); continue; } break;
          case "!": if (c2 === "=") { emit("!=", 2); continue; } break;
          case "&": if (c2 === "&") { emit("&&", 2); continue; } break;
          case "|": if (c2 === "|") { emit("||", 2); continue; } break;
          case ".": if (c2 === ".") { if (src[i + 2] === "=") { emit("..=", 3); continue; } emit("..", 2); continue; } break;
          case ":": if (c2 === ":") { emit("::", 2); continue; } break;
        }
        if ("+-*/%<>=!&|^~.,;:()[]{}$#?@".includes(ch)) { i++; col++; push(ch, ch, s, sl, sc); continue; }
      }
      throw new LexError(`unexpected character '${ch}'`, s, sl, sc);
    }
    out.push({ t: "eof", v: null, s: i, e: i, line, col });
    return out;
  }
}
