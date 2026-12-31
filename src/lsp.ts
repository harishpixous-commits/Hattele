// Hattele Language Server (LSP over stdio, Content-Length framing).
// Diagnostics (errors + failed obligations), hover types, go-to-definition,
// document symbols, and completion — for VS Code, Neovim, Helix, and any
// LSP-capable editor/agent. Start with: hattele lsp

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Checker, collectCheckableFns, typeStr } from "./checker.ts";
import { type Loaded, loadProgramFromFiles, loadSource } from "./load.ts";
import { FN_SIGS } from "./signatures.ts";

interface Position { line: number; character: number }
interface Range { start: Position; end: Position }
interface DiagOut { range: Range; severity: number; code?: string; source: string; message: string }
interface Doc { text: string; version: number }

/** What the compiler says about a program. */
interface Analysis {
  /** `null` when the text does not parse. */
  program: any | null;
  /** The address of each file, and what the places in it call it. */
  files: { uri: string; name?: string }[];
  messages: Map<string, DiagOut[]>;
}
const uriOf = (a: Analysis, at?: { file?: string }): string => (a.files.find((f) => f.name === at?.file) ?? a.files[0]).uri;

const sameFile = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
/** `null` for a text that is no file here, such as a new one. */
const pathOf = (uri: string): string | null => { try { return resolve(fileURLToPath(uri)); } catch { return null; } };

/** The open documents and the programs that they are parts of. */
class Workspace {
  readonly docs = new Map<string, Doc>();
  /** Answers by the first file of the program, for as long as no text changes. */
  private known = new Map<string, Analysis>();

  change(uri: string, doc: Doc | null) {
    if (doc) this.docs.set(uri, doc); else this.docs.delete(uri);
    this.known.clear();
  }
  /** The project's program when the document is one of its files, or else the document and its own modules. */
  programOf(uri: string): Analysis {
    const file = pathOf(uri);
    if (file === null) return this.analyse(uri, () => loadSource(this.docs.get(uri)!.text), () => uri);
    for (const entry of entriesFor(file)) {
      const it = this.analyseFile(entry);
      if (it.files.some((f) => f.uri === uri)) return it;
    }
    return this.analyseFile(file);
  }
  /** The address that the editor uses for a file. */
  private address(file: string): string {
    for (const uri of this.docs.keys()) { const path = pathOf(uri); if (path !== null && sameFile(path, file)) return uri; }
    return pathToFileURL(file).href;
  }
  private analyseFile(file: string): Analysis {
    // what is open in the editor counts, saved or not
    return this.analyse(file, () => loadProgramFromFiles([file], (f) => this.docs.get(this.address(f))?.text), (name) => this.address(name === undefined ? file : resolve(name)));
  }
  private analyse(key: string, load: () => Loaded, address: (name?: string) => string): Analysis {
    const old = this.known.get(key);
    if (old) return old;
    const it: Analysis = { program: null, files: [], messages: new Map() };
    this.known.set(key, it);
    const say = (at: { line: number; col: number; file?: string }, severity: number, message: string, code?: string) => {
      const start = { line: at.line - 1, character: at.col - 1 };
      it.messages.get(uriOf(it, at))!.push({ range: { start, end: { line: start.line, character: start.character + 1 } }, severity, code, source: "hattele", message });
    };
    const belongs = (names: (string | undefined)[]) => { for (const name of names) { it.files.push({ uri: address(name), name }); it.messages.set(address(name), []); } };
    try {
      const { program, names } = load(), checker = new Checker(program);
      checker.check();
      it.program = program;
      belongs(names);
      for (const d of checker.diags) say(d, d.level === "error" ? 1 : 2, d.msg, d.code);
      for (const o of checker.obligations) if (o.status === "failed") say(o, 1, `verification failed [${o.kind}] in ${o.fn}: ${o.msg}`, `obligation-${o.kind}`);
    } catch (e: any) {
      if (!it.files.length) belongs([e.file]);
      say({ line: e.line ?? 1, col: e.col ?? 1, file: e.file }, 1, String(e.message ?? e), "parse-error");
    }
    return it;
  }
}

/** The files that the program of `file` may begin with: the entry of the project around it, or a main file near it. */
function entriesFor(file: string): string[] {
  const out: string[] = [];
  for (let dir = dirname(file), depth = 0; depth < 6; dir = dirname(dir), depth++) {
    const toml = join(dir, "hattele.toml"), project = existsSync(toml);
    if (project) out.push(resolve(dir, readFileSync(toml, "utf8").match(/^\s*entry\s*=\s*"([^"]+)"/m)?.[1] ?? "main.ht"));
    out.push(join(dir, "main.ht"), join(dir, "lib.ht"));
    if (project || dirname(dir) === dir) break;
  }
  return out.filter((f, i) => out.indexOf(f) === i && !sameFile(f, file) && existsSync(f));
}

function offsetAt(text: string, { line, character }: Position): number {
  let start = 0;
  for (let i = 0; i < line; i++) { const end = text.indexOf("\n", start); if (end < 0) return text.length; start = end + 1; }
  return Math.min(text.length, start + character);
}
const rangeOf = (sp: any): Range => {
  const start = { line: (sp?.line ?? 1) - 1, character: (sp?.col ?? 1) - 1 };
  return { start, end: { line: start.line, character: start.character + 1 } };
};
function wordAt(text: string, offset: number): string {
  return text.slice(0, offset).match(/\w*$/)![0] + text.slice(offset).match(/^\w*/)![0];
}

/** Everything that has a name, in all files of the program. */
function declarations(program: any): { name: string; sp: any }[] {
  const out: { name: string; sp: any }[] = [];
  for (const item of program?.items ?? []) {
    if (["fn", "struct", "enum", "trait", "const", "typealias"].includes(item.k) && item.name) out.push({ name: item.name, sp: item.sp });
    for (const v of item.k === "enum" ? item.variants ?? [] : item.k === "impl" || item.k === "trait" ? item.items ?? [] : []) if (v.name) out.push({ name: v.name, sp: v.sp });
    for (const p of item.params ?? []) if (p.name && p.name !== "self") out.push({ name: p.name, sp: p.sp });
  }
  return out;
}

/** The nodes that stand at a place of a file, with the function around them. In a generic function there is one for each set of its types. */
function nodesAt(program: any, file: string | undefined, offset: number): { node: any; fn: any }[] {
  let found: { node: any; fn: any }[] = [], size = Infinity;
  const visit = (x: any, fn: any): void => {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x)) { for (const y of x) visit(y, fn); return; }
    const { sp } = x;
    if (x.k && sp && typeof sp.s === "number" && offset >= sp.s && offset <= sp.e && sp.file === file) {
      if (sp.e - sp.s < size) { found = []; size = sp.e - sp.s; }
      if (sp.e - sp.s === size) found.push({ node: x, fn });
    }
    for (const k in x) if (k !== "sp" && k.charCodeAt(0) !== 95) visit(x[k], fn);
  };
  for (const { node } of collectCheckableFns(program)) visit(node, node);
  for (const item of program.items) if (item.k !== "fn" && item.k !== "impl" && item.k !== "trait") visit(item, null);
  return found;
}

function hoverFor(program: any, file: string | undefined, offset: number): { contents: { kind: string; value: string }; range: Range } | null {
  const all = nodesAt(program, file, offset).map((x) => x.node).filter((x) => ["name", "path", "field", "method", "call", "lit"].includes(x.k) && (x._ty || x.name || x.parts)), nodes = all.filter((x) => x.k === all[0].k);
  const values = new Set(nodes.map((x) => {
    const ty = x._ty ?? "unknown";
    if ((x.k === "call" || x.k === "method") && x._sig) {
      const params = x._sig.params.map((p: any) => (p.selfKind ? "self" : p.name + (p.ty ? `: ${typeStr(p.ty)}` : ""))).join(", ");
      return `fn ${x._sig.name}(${params}) -> ${x._sig.ret}`;
    }
    return x.k === "path" ? `${x.parts.join("::")}: ${ty}` : x.k === "lit" ? `${String(x.v)}: ${ty}` : x.k === "call" ? (x._ty ? `call: ${ty}` : "") : `${x.name}: ${ty}`;
  }));
  values.delete("");
  return values.size ? { contents: { kind: "plaintext", value: [...values].join("\n") }, range: rangeOf(nodes[0].sp) } : null;
}

/** Where the thing that is named at a place was made: a function, a variable, or whatever has that name. */
function definitionOf(program: any, file: string | undefined, offset: number, word: string): any | null {
  const nodes = nodesAt(program, file, offset);
  for (const { node, fn } of nodes) {
    const code = node._sig?.node ?? node._fn;
    if (code?.name === word) return code.sp;
    if (node.k !== "name" || node._vn === undefined || !fn) continue;
    // the pattern or parameter that makes a variable has its type
    let made: any = null;
    const visit = (x: any): void => {
      if (made || !x || typeof x !== "object") return;
      if (x._vn === node._vn && x._vt !== undefined && x.sp) { made = x; return; }
      for (const k in x) if (k !== "sp" && k.charCodeAt(0) !== 95) visit(x[k]);
    };
    visit(fn);
    if (made) return made.sp;
  }
  const all = declarations(program).filter((d) => d.name === word);
  return (all.find((d) => d.sp?.file === file) ?? all[0])?.sp ?? null;
}

const KEYWORDS = ["fn", "let", "mut", "struct", "enum", "impl", "trait", "pub", "const", "type", "return", "if", "else", "match", "while", "loop", "for", "in", "break", "continue", "as", "true", "false", "unsafe", "move", "self", "where", "mod", "use", "ref"];
const BUILTINS = ["println!", "print!", "eprintln!", "eprint!", "format!", "vec!", "assert!", "assert_eq!", "assert_ne!", "panic!", "dbg!", "prove!", ...FN_SIGS.keys(), "Some", "None", "Ok", "Err", "Vec", "Map", "HashSet", "Option", "Result", "Json"];
const SYMBOL_KIND: Record<string, number> = { fn: 12, struct: 23, enum: 10, trait: 11, const: 14, typealias: 26 };

export async function runLsp(): Promise<number> {
  const space = new Workspace(), { docs } = space;
  let shutdown = false;
  const send = (obj: any) => {
    const body = Buffer.from(JSON.stringify(obj), "utf8");
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(body);
  };
  /** What the editor shows now, by address. */
  const shown = new Map<string, string>();
  /** Sends the messages of every file that has other ones than before; `edited` always gets its own. */
  const publish = (edited: string) => {
    const all = new Map<string, DiagOut[]>();
    for (const uri of docs.keys()) for (const [of, messages] of space.programOf(uri).messages) all.set(of, messages);
    for (const uri of shown.keys()) if (!all.has(uri)) all.set(uri, []);
    for (const [uri, diagnostics] of all) {
      const text = JSON.stringify(diagnostics);
      if (uri !== edited && (shown.get(uri) ?? "[]") === text) continue;
      if (diagnostics.length || docs.has(uri)) shown.set(uri, text); else shown.delete(uri);
      send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, version: docs.get(uri)?.version, diagnostics } });
    }
  };
  /** The document that a request is about, and its program. */
  const asked = (params: any) => {
    const uri = params?.textDocument?.uri, doc = docs.get(uri);
    if (!doc) return null;
    const it = space.programOf(uri);
    return { uri, text: doc.text, offset: offsetAt(doc.text, params.position ?? { line: 0, character: 0 }), it, program: it.program, name: it.files.find((f) => f.uri === uri)?.name };
  };

  const answer = (method: string, params: any): any => {
    switch (method) {
      case "initialize":
        return {
          capabilities: { textDocumentSync: 1, hoverProvider: true, definitionProvider: true, documentSymbolProvider: true, completionProvider: { triggerCharacters: ["."] } },
          serverInfo: { name: "hattele-lsp", version: "1.2.0" },
        };
      case "shutdown": shutdown = true; return null;
      case "textDocument/didOpen": case "textDocument/didChange": {
        const td = params?.textDocument, text = method === "textDocument/didOpen" ? td?.text ?? "" : params?.contentChanges?.at(-1)?.text;
        if (td && text !== undefined) { space.change(td.uri, { text, version: td.version ?? 0 }); publish(td.uri); }
        return null;
      }
      case "textDocument/didClose": {
        const uri = params?.textDocument?.uri;
        if (docs.has(uri)) { space.change(uri, null); publish(uri); }
        return null;
      }
      case "textDocument/hover": {
        const at = asked(params);
        return at?.program ? hoverFor(at.program, at.name, at.offset) : null;
      }
      case "textDocument/definition": {
        const at = asked(params), sp = at?.program && definitionOf(at.program, at.name, at.offset, wordAt(at.text, at.offset));
        return sp ? { uri: uriOf(at!.it, sp), range: rangeOf(sp) } : null;
      }
      case "textDocument/documentSymbol": {
        const at = asked(params);
        return (at?.program?.items ?? []).flatMap((item: any) => (item.name && item.sp && item.sp.file === at!.name ? [{ name: item.name, kind: SYMBOL_KIND[item.k] ?? 13, range: rangeOf(item.sp), selectionRange: rangeOf(item.sp) }] : []));
      }
      case "textDocument/completion": {
        const at = asked(params), prefix = at ? at.text.slice(0, at.offset).match(/\w*$/)![0] : "";
        const own = new Set(declarations(at?.program).map((d) => d.name));
        return [...KEYWORDS.map((label) => ({ label, kind: 14 })), ...BUILTINS.map((label) => ({ label, kind: 3 })), ...[...own].map((label) => ({ label, kind: 6 }))].filter((x) => x.label.startsWith(prefix));
      }
      default: return null;
    }
  };

  let buf = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    buf = Buffer.concat([buf, chunk as Buffer]);
    for (let end; (end = buf.indexOf("\r\n\r\n")) >= 0; ) {
      const length = buf.subarray(0, end).toString("utf8").match(/Content-Length:\s*(\d+)/i);
      if (!length) { buf = buf.subarray(end + 4); continue; }
      const next = end + 4 + Number(length[1]);
      if (buf.length < next) break;
      const body = buf.subarray(end + 4, next).toString("utf8");
      buf = buf.subarray(next);
      let msg: any;
      try { msg = JSON.parse(body); } catch { continue; }
      if (msg.method === "exit") return shutdown ? 0 : 1;
      let result: any = null;
      try { result = answer(msg.method, msg.params); }
      catch (e: any) { process.stderr.write(`hattele lsp: ${e?.stack ?? e}\n`); }
      if (msg.id !== undefined && msg.id !== null) send({ jsonrpc: "2.0", id: msg.id, result });
    }
  }
  return shutdown ? 0 : 1;
}
