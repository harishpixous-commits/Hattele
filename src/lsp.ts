// Hattele Language Server (LSP over stdio, Content-Length framing).
// Diagnostics (errors + failed obligations), hover types, go-to-definition,
// document symbols, and completion — for VS Code, Neovim, Helix, and any
// LSP-capable editor/agent. Start with: hattele lsp

import { Lexer } from "./lexer.ts";
import { parseSource } from "./parser.ts";
import { Checker, typeStr } from "./checker.ts";

interface DiagOut { range: { start: { line: number; character: number }; end: { line: number; character: number } }; severity: number; code?: string; source: string; message: string }

function compileText(text: string): { program: any | null; checker: Checker | null; parseError: any | null } {
  const lexer = new Lexer();
  try {
    const prog = parseSource(lexer.tokenize(text), lexer);
    const checker = new Checker(prog);
    checker.check();
    return { program: prog, checker, parseError: null };
  } catch (e: any) {
    return { program: null, checker: null, parseError: e };
  }
}

function diagnosticsFor(text: string): DiagOut[] {
  const { checker, parseError } = compileText(text);
  const out: DiagOut[] = [];
  if (parseError) {
    const line = (parseError.line ?? 1) - 1;
    const ch = (parseError.col ?? 1) - 1;
    out.push({ range: { start: { line, character: ch }, end: { line, character: ch + 1 } }, severity: 1, code: "parse-error", source: "hattele", message: String(parseError.message ?? parseError) });
    return out;
  }
  if (!checker) return out;
  for (const d of checker.diags) {
    out.push({
      range: { start: { line: d.line - 1, character: d.col - 1 }, end: { line: d.line - 1, character: d.col } },
      severity: d.level === "error" ? 1 : 2, code: d.code, source: "hattele", message: d.msg,
    });
  }
  for (const o of checker.obligations) {
    if (o.status !== "failed") continue;
    out.push({
      range: { start: { line: o.line - 1, character: o.col - 1 }, end: { line: o.line - 1, character: o.col } },
      severity: 1, code: `obligation-${o.kind}`, source: "hattele",
      message: `verification failed [${o.kind}] in ${o.fn}: ${o.msg}`,
    });
  }
  return out;
}

function offsetAt(text: string, line: number, character: number): number {
  const lines = text.split("\n");
  let off = 0;
  for (let i = 0; i < line && i < lines.length; i++) off += lines[i].length + 1;
  return Math.min(text.length, off + character);
}
function positionAt(text: string, offset: number): { line: number; character: number } {
  let line = 0, lineStart = 0;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") { line++; lineStart = i + 1; }
  }
  return { line, character: offset - lineStart };
}
function spanRange(text: string, sp: any): { start: { line: number; character: number }; end: { line: number; character: number } } {
  const start = { line: (sp?.line ?? 1) - 1, character: (sp?.col ?? 1) - 1 };
  return { start, end: { line: start.line, character: start.character + 1 } };
}

function collectDecls(program: any): { name: string; sp: any }[] {
  const out: { name: string; sp: any }[] = [];
  const visitItems = (items: any[]) => {
    for (const item of items ?? []) {
      if (["fn", "struct", "enum", "trait", "const", "typealias"].includes(item.k) && item.name) out.push({ name: item.name, sp: item.sp });
      if (item.k === "enum") for (const v of item.variants ?? []) out.push({ name: v.name, sp: v.sp });
      if (item.k === "impl") for (const sub of item.items ?? []) if (sub.name) out.push({ name: sub.name, sp: sub.sp });
      if (item.k === "mod" && item.inline) visitItems(item.inline);
      if (item.k === "fn" || item.k === "trait") {
        for (const p of item.params ?? []) if (p.name && p.name !== "self") out.push({ name: p.name, sp: p.sp });
      }
    }
  };
  visitItems(program?.items ?? []);
  return out;
}

function wordAt(text: string, offset: number): string {
  let s = offset;
  while (s > 0 && /[A-Za-z0-9_]/.test(text[s - 1])) s--;
  let e = offset;
  while (e < text.length && /[A-Za-z0-9_]/.test(text[e])) e++;
  return text.slice(s, e);
}

function hoverFor(text: string, offset: number): { contents: { kind: string; value: string }; range: any } | null {
  const { program, checker } = compileText(text);
  if (!program) return null;
  let best: any = null;
  let bestSize = Infinity;
  const visit = (x: any): void => {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x)) { x.forEach(visit); return; }
    const sp = x.sp;
    if (sp && typeof sp.s === "number" && offset >= sp.s && offset <= sp.e) {
      const size = sp.e - sp.s;
      const interesting = ["name", "path", "field", "method", "call", "lit"].includes(x.k) && (x._ty || x.name || x.parts);
      if (interesting && size < bestSize) { best = x; bestSize = size; }
    }
    for (const k in x) {
      if (k === "sp" || k.charCodeAt(0) === 95) continue;
      const v = x[k];
      if (Array.isArray(v)) v.forEach(visit);
      else if (v && typeof v === "object") visit(v);
    }
  };
  visit(program);
  void checker;
  if (!best) return null;
  let value = "";
  if (best.k === "name") value = `${best.name}: ${best._ty ?? "unknown"}`;
  else if (best.k === "path") value = `${best.parts.join("::")}: ${best._ty ?? "unknown"}`;
  else if (best.k === "field" || best.k === "method") value = `${best.name}: ${best._ty ?? "unknown"}`;
  else if ((best.k === "call" || best.k === "method") && best._sig) {
    const sig = best._sig;
    const params = (sig.params ?? []).map((p: any) => p.name + (p.ty ? `: ${typeStr(p.ty)}` : "")).join(", ");
    value = `fn ${sig.name}(${params}) -> ${sig.ret}`;
  } else if (best.k === "lit") value = `${String(best.v)}: ${best._ty ?? "unknown"}`;
  else if (best._ty) value = `${best.k}: ${best._ty}`;
  else return null;
  return { contents: { kind: "plaintext", value }, range: spanRange(text, best.sp) };
}

export async function runLsp(): Promise<number> {
  const docs = new Map<string, { text: string; version: number }>();
  let shutdown = false;
  const send = (obj: any) => {
    const body = Buffer.from(JSON.stringify(obj), "utf8");
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(body);
  };
  const publish = (uri: string) => {
    const doc = docs.get(uri);
    if (!doc) return;
    send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, version: doc.version, diagnostics: diagnosticsFor(doc.text) } });
  };

  const handle = (msg: any): { done?: boolean; code?: number } => {
    const { id, method, params } = msg;
    const isReq = id !== undefined && id !== null;
    const reply = (result: any) => { if (isReq) send({ jsonrpc: "2.0", id, result }); };
    switch (method) {
      case "initialize":
        reply({
          capabilities: {
            textDocumentSync: 1,
            hoverProvider: true,
            definitionProvider: true,
            documentSymbolProvider: true,
            completionProvider: { triggerCharacters: ["."] },
          },
          serverInfo: { name: "hattele-lsp", version: "1.1.0" },
        });
        return {};
      case "initialized":
        return {};
      case "shutdown":
        shutdown = true;
        reply(null);
        return {};
      case "exit":
        return { done: true, code: shutdown ? 0 : 1 };
      case "textDocument/didOpen": {
        const td = params?.textDocument;
        if (td) { docs.set(td.uri, { text: td.text ?? "", version: td.version ?? 0 }); publish(td.uri); }
        return {};
      }
      case "textDocument/didChange": {
        const td = params?.textDocument;
        const changes = params?.contentChanges ?? [];
        const last = changes[changes.length - 1];
        if (td && last) { docs.set(td.uri, { text: last.text ?? "", version: td.version ?? 0 }); publish(td.uri); }
        return {};
      }
      case "textDocument/didClose": {
        const uri = params?.textDocument?.uri;
        if (uri) {
          docs.delete(uri);
          send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics: [] } });
        }
        return {};
      }
      case "textDocument/hover": {
        const uri = params?.textDocument?.uri;
        const doc = uri ? docs.get(uri) : undefined;
        if (!doc) { reply(null); return {}; }
        const off = offsetAt(doc.text, params?.position?.line ?? 0, params?.position?.character ?? 0);
        reply(hoverFor(doc.text, off));
        return {};
      }
      case "textDocument/definition": {
        const uri = params?.textDocument?.uri;
        const doc = uri ? docs.get(uri) : undefined;
        if (!doc) { reply(null); return {}; }
        const { program } = compileText(doc.text);
        const off = offsetAt(doc.text, params?.position?.line ?? 0, params?.position?.character ?? 0);
        const word = wordAt(doc.text, off);
        const decl = program ? collectDecls(program).find((d) => d.name === word) : undefined;
        reply(decl ? { uri, range: spanRange(doc.text, decl.sp) } : null);
        return {};
      }
      case "textDocument/documentSymbol": {
        const uri = params?.textDocument?.uri;
        const doc = uri ? docs.get(uri) : undefined;
        if (!doc) { reply([]); return {}; }
        const { program } = compileText(doc.text);
        const kindOf: Record<string, number> = { fn: 12, struct: 23, enum: 10, trait: 11, const: 14, typealias: 26 };
        const symbols: any[] = [];
        const visitItems = (items: any[]) => {
          for (const item of items ?? []) {
            if (item.name && item.sp) {
              symbols.push({ name: item.name, kind: kindOf[item.k] ?? 13, range: spanRange(doc.text, item.sp), selectionRange: spanRange(doc.text, item.sp) });
            }
            if (item.k === "mod" && item.inline) visitItems(item.inline);
          }
        };
        visitItems(program?.items ?? []);
        reply(symbols);
        return {};
      }
      case "textDocument/completion": {
        const uri = params?.textDocument?.uri;
        const doc = uri ? docs.get(uri) : undefined;
        const off = doc ? offsetAt(doc.text, params?.position?.line ?? 0, params?.position?.character ?? 0) : 0;
        const prefix = doc ? wordAt(doc.text.slice(0, off), off) : "";
        const keywords = ["fn", "let", "mut", "struct", "enum", "impl", "trait", "pub", "const", "type", "return", "if", "else", "match", "while", "loop", "for", "in", "break", "continue", "as", "true", "false", "unsafe", "move", "self", "where", "mod", "use", "ref"];
        const builtins = ["len", "str", "int", "float", "abs", "min", "max", "sqrt", "pow", "input", "args", "exit", "panic", "println!", "print!", "assert!", "assert_eq!", "vec!", "format!", "prove!", "env", "env_or", "time_ms", "sleep_ms", "random_i64", "read_file", "write_file", "json_parse", "json_stringify", "serve", "respond", "html_response", "json_response", "file_response", "with_cors", "with_header", "static_response", "db_open", "db_exec", "db_run", "db_query", "db_query_p", "db_close", "sha256_hex", "base64_encode", "base64_decode", "gzip_b64", "gunzip_b64", "regex_test", "regex_find", "regex_replace", "run_command", "py_call", "py_run", "npm_call", "path_join", "path_name", "path_ext", "path_exists", "is_dir", "list_dir", "mkdir", "remove_file", "set_env", "now_iso", "url_encode", "url_decode", "url_query_parse", "url_query_build", "query_get", "csv_parse", "csv_build", "read_bytes", "write_bytes", "append_file", "base64url_encode", "base64url_decode", "jwt_sign", "jwt_verify", "jwt_claims", "parse_cookies", "make_cookie", "log_debug", "log_info", "log_warn", "log_error", "has_flag", "flag_value", "positionals", "money_parse", "money_format", "date_parse_ms", "date_format_ms", "map_get_or", "uuid_v4", "redirect", "vec_with_capacity", "map_with_capacity", "arena_new", "arena_alloc", "arena_vec", "arena_string", "arena_used", "arena_count", "arena_reset", "arena_free", "pool_new", "pool_get", "pool_put", "pool_size", "Some", "None", "Ok", "Err", "Vec", "Map", "HashSet", "Option", "Result", "Json"];
        const items: any[] = [];
        for (const kw of keywords) if (!prefix || kw.startsWith(prefix)) items.push({ label: kw, kind: 14 });
        for (const b of builtins) if (!prefix || b.startsWith(prefix)) items.push({ label: b, kind: 3 });
        if (doc) {
          const { program } = compileText(doc.text);
          if (program) {
            for (const d of collectDecls(program)) {
              if (!prefix || d.name.startsWith(prefix)) items.push({ label: d.name, kind: 6 });
            }
          }
        }
        reply(items);
        return {};
      }
      default:
        if (isReq) reply(null);
        return {};
    }
  };

  let buf = Buffer.alloc(0);
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
    buf = Buffer.concat(chunks);
    chunks.length = 0;
    while (true) {
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd < 0) break;
      const header = buf.subarray(0, headerEnd).toString("utf8");
      const m = header.match(/Content-Length:\s*(\d+)/i);
      if (!m) { buf = buf.subarray(headerEnd + 4); continue; }
      const len = parseInt(m[1], 10);
      if (buf.length < headerEnd + 4 + len) break;
      const body = buf.subarray(headerEnd + 4, headerEnd + 4 + len).toString("utf8");
      buf = buf.subarray(headerEnd + 4 + len);
      let msg: any;
      try { msg = JSON.parse(body); } catch { continue; }
      const r = handle(msg);
      if (r.done) return r.code ?? 0;
    }
    if (buf.length === 0) chunks.length = 0;
    else chunks.push(buf), (buf = Buffer.alloc(0));
  }
  return shutdown ? 0 : 1;
}
