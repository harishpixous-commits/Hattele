// Hattele lexer — single pass, interned identifiers, span-tracked tokens.
// Designed for agent tooling: tokenize() is allocation-lean and the symbol
// table is shared with the parser so identifier compares are integer compares.

export interface Tok {
  t: string; // token kind: keyword text, operator text, or id/num/str/char/eof
  v: any; // id -> symbol id; num -> number; str/char -> decoded string
  f?: boolean; // num: is float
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

export class LexError extends Error {
  line: number; col: number; pos: number;
  constructor(msg: string, pos: number, line: number, col: number) {
    super(msg);
    this.pos = pos; this.line = line; this.col = col;
  }
}

export class Lexer {
  symbols: string[] = [];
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
    const out: Tok[] = [];
    const n = src.length;
    let i = 0, line = 1, col = 1;
    const adv = (k = 1) => {
      for (let j = 0; j < k; j++) {
        if (src.charCodeAt(i) === 10) { line++; col = 1; } else col++;
        i++;
      }
    };
    const push = (t: string, v: any, s: number, sl: number, sc: number, f?: boolean) => {
      const tok: Tok = { t, v, s, e: i, line: sl, col: sc };
      if (f !== undefined) tok.f = f;
      out.push(tok);
    };
    // Integer literals must stay inside the checked i64 envelope
    // (+/-9007199254740991) so parsing never silently rounds a value.
    const pushInt = (v: number, s: number, sl: number, sc: number) => {
      if (!Number.isSafeInteger(v)) throw new LexError("integer literal out of range: exact integers are limited to +/-9007199254740991 (use a float for larger values)", s, sl, sc);
      push("num", v, s, sl, sc, false);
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
        let j = i + 1;
        while (j < n) {
          const c = src.charCodeAt(j);
          if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || src[j] === "_" || c > 127) j++;
          else break;
        }
        const word = src.slice(i, j);
        col += j - i; i = j;
        if (KEYWORDS.has(word)) push(word, word, s, sl, sc);
        else push("id", this.intern(word), s, sl, sc);
        continue;
      }

      // numbers
      if (code >= 48 && code <= 57) {
        let isFloat = false;
        if (ch === "0" && (src[i + 1] === "x" || src[i + 1] === "X")) {
          i += 2; col += 2;
          const start = i;
          while (i < n) { const c = src.charCodeAt(i); if ((c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102) || c === 95) { i++; col++; } else break; }
          pushInt(parseInt(src.slice(start, i).replace(/_/g, ""), 16), s, sl, sc);
          continue;
        }
        if (ch === "0" && (src[i + 1] === "o" || src[i + 1] === "O")) {
          i += 2; col += 2; const start = i;
          while (i < n) { const c = src.charCodeAt(i); if ((c >= 48 && c <= 55) || c === 95) { i++; col++; } else break; }
          pushInt(parseInt(src.slice(start, i).replace(/_/g, ""), 8), s, sl, sc);
          continue;
        }
        if (ch === "0" && (src[i + 1] === "b" || src[i + 1] === "B")) {
          i += 2; col += 2; const start = i;
          while (i < n) { const c = src.charCodeAt(i); if (c === 48 || c === 49 || c === 95) { i++; col++; } else break; }
          pushInt(parseInt(src.slice(start, i).replace(/_/g, ""), 2), s, sl, sc);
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
        // suffixes like 10usize / 3.14f64
        let suffix = "";
        while (i < n) { const c = src.charCodeAt(i); if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) { suffix += src[i]; i++; col++; } else break; }
        const text = src.slice(s, i - suffix.length).replace(/_/g, "");
        if (isFloat) push("num", parseFloat(text), s, sl, sc, true);
        else pushInt(parseInt(text, 10), s, sl, sc);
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
            const e = src[i + 1];
            if (e === "n") { val += "\n"; adv(2); }
            else if (e === "t") { val += "\t"; adv(2); }
            else if (e === "r") { val += "\r"; adv(2); }
            else if (e === "0") { val += "\0"; adv(2); }
            else if (e === "\\") { val += "\\"; adv(2); }
            else if (e === '"') { val += '"'; adv(2); }
            else if (e === "'") { val += "'"; adv(2); }
            else if (e === "u" && src[i + 2] === "{") {
              const end = src.indexOf("}", i + 3);
              if (end < 0) throw new LexError("bad \\u escape", s, sl, sc);
              const hex = src.slice(i + 3, end);
              val += String.fromCodePoint(parseInt(hex, 16));
              adv(end - i + 1);
            } else if (e === "\n") { // line continuation: skip whitespace
              adv(2);
              while (i < n && (src[i] === " " || src[i] === "\t")) adv();
            } else { val += e ?? ""; adv(2); }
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
        // look ahead: must close within a few chars on same segment
        let j = i + 1, val = "";
        let ok = false;
        if (src[j] === "\\") {
          const e = src[j + 1];
          const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", "\\": "\\", "'": "'", '"': '"' };
          if (e === "u" && src[j + 2] === "{") {
            const end = src.indexOf("}", j + 3);
            if (end > 0 && src[end + 1] === "'") { val = String.fromCodePoint(parseInt(src.slice(j + 3, end), 16)); j = end + 1; ok = true; }
          } else if (map[e] !== undefined && src[j + 2] === "'") { val = map[e]; j = j + 2; ok = true; }
        } else if (j < n && src[j] !== "'" && src[j] !== "\n") {
          // single code point (handle surrogate pair)
          const cp = src.codePointAt(j)!;
          val = String.fromCodePoint(cp);
          j += val.length;
          if (src[j] === "'") ok = true;
        }
        if (!ok) throw new LexError("invalid character literal (lifetimes are not supported)", s, sl, sc);
        adv(j - i + 1);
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
