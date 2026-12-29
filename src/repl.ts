// Persistent REPL sessions: accumulated items + statements, replayed on
// each evaluation (the VM is stateless per bundle, so history replay is the
// persistence model). Shared by `hattele repl`, the serve daemon
// (`repl_eval`), and the MCP tool (`hattele_repl`).

import { Lexer } from "./lexer.ts";
import { parseSource } from "./parser.ts";
import { Checker, typeStr, baseType } from "./checker.ts";
import { Compiler, setCheckerUtils } from "./compiler.ts";
import { VM } from "./vm.ts";

setCheckerUtils({ typeStr, baseType });

interface CompiledLike {
  ok: boolean;
  parseError?: { msg: string; line: number; col: number } | null;
  diagnostics: { level: string; msg: string; line: number; col: number }[];
  compilerErrors: { msg: string }[];
  bundle?: any;
}

function compileText(source: string): CompiledLike {
  const lexer = new Lexer();
  let program: any;
  try {
    program = parseSource(lexer.tokenize(source), lexer);
  } catch (e: any) {
    return { ok: false, parseError: { msg: e.message, line: e.line ?? 1, col: e.col ?? 1 }, diagnostics: [], compilerErrors: [] };
  }
  const checker = new Checker(program);
  checker.check();
  if (checker.diags.some((d) => d.level === "error")) return { ok: false, parseError: null, diagnostics: checker.diags, compilerErrors: [] };
  const compiler = new Compiler(program, checker, {});
  try {
    const bundle = compiler.compile();
    const ok = compiler.errors.length === 0 && bundle.main >= 0;
    return { ok, parseError: null, diagnostics: checker.diags, compilerErrors: compiler.errors, bundle };
  } catch (e: any) {
    return { ok: false, parseError: null, diagnostics: checker.diags, compilerErrors: [{ msg: String(e?.message ?? e) }] };
  }
}

export interface ReplResult {
  stdout: string;
  diagnostics: string[];
  pending: boolean;
}

export class ReplSession {
  constructor(private limits: ConstructorParameters<typeof VM>[1] = {}) {}
  itemsText = "";
  stmtsText = "";
  pending = "";

  private tryCompile(items: string, stmts: string): CompiledLike {
    return compileText(items + "\nfn main() {\n" + stmts + "\n}\n");
  }

  private runCompiled(res: CompiledLike): ReplResult {
    if (!res.ok || !res.bundle) {
      const diags: string[] = [];
      for (const d of res.diagnostics) diags.push(`${d.level}: ${d.msg} (${d.line}:${d.col})`);
      for (const e of res.compilerErrors) diags.push(`error: ${e.msg}`);
      if (res.parseError) diags.push(`error: ${res.parseError.msg}`);
      return { stdout: "", diagnostics: diags, pending: false };
    }
    const vm = new VM(res.bundle, this.limits);
    try {
      const r = vm.run();
      return { stdout: r.stdout + r.stderr, diagnostics: [], pending: false };
    } catch (e: any) {
      return { stdout: vm.stdout, diagnostics: [`error: ${e?.message ?? e}`], pending: false };
    }
  }

  evalLine(rawLine: string): ReplResult {
    const line = this.pending ? this.pending + "\n" + rawLine : rawLine;
    const trimmed = line.trim();
    if (!trimmed) return { stdout: "", diagnostics: [], pending: false };
    const balanceOf = (s: string, open: string, close: string) =>
      (s.split(open).length - 1) - (s.split(close).length - 1);
    const isItem = !this.pending && /^(#\[|pub\s+fn|fn\s|struct\s|enum\s|impl\s|trait\s|const\s|type\s|use\s|mod\s)/.test(trimmed);
    if (isItem) {
      const candidate = this.itemsText + "\n" + line;
      const probe = compileText(candidate + "\nfn main() {}\n");
      if (probe.parseError) {
        if (balanceOf(line, "{", "}") > 0 || /unterminated/.test(probe.parseError.msg)) {
          this.pending = line;
          return { stdout: "", diagnostics: [], pending: true };
        }
        return { stdout: "", diagnostics: [`error: ${probe.parseError.line}:${probe.parseError.col}: ${probe.parseError.msg}`], pending: false };
      }
      this.itemsText = candidate;
      this.pending = "";
      return { stdout: "", diagnostics: [], pending: false };
    }
    let stmtLine = line;
    if (!trimmed.endsWith(";") && !trimmed.endsWith("}") && !trimmed.endsWith("{")) {
      if (/^(let|return|break|continue)\b/.test(trimmed) || /(\+=|-=|\*=|\/=|%=)/.test(trimmed) || /(^|[^=<>!+\-*\/%])=(?!=|>)/.test(trimmed)) {
        stmtLine = line + ";";
      }
    }
    const braceDepth = balanceOf(line, "{", "}");
    const parenDepth = balanceOf(line, "(", ")");
    const candidateStmts = this.stmtsText + "\n" + stmtLine;
    const probe = this.tryCompile(this.itemsText, candidateStmts);
    if (probe.parseError && (braceDepth > 0 || parenDepth > 0 || /unterminated/.test(probe.parseError.msg))) {
      this.pending = line;
      return { stdout: "", diagnostics: [], pending: true };
    }
    this.pending = "";
    if (probe.parseError) {
      return { stdout: "", diagnostics: [`error: ${probe.parseError.line}:${probe.parseError.col}: ${probe.parseError.msg}`], pending: false };
    }
    const isExprStmt = !/^let\s/.test(trimmed) && !/;\s*$/.test(trimmed) && !/^(return|break|continue)\b/.test(trimmed) && !/^(if|match|while|for|loop)\b/.test(trimmed);
    if (isExprStmt) {
      const src = this.itemsText + "\nfn main() {\n" + this.stmtsText + "\nprintln!(\"{}\", (" + line + "));\n}\n";
      return this.runCompiled(compileText(src));
    }
    this.stmtsText = candidateStmts;
    const res = this.tryCompile(this.itemsText, this.stmtsText);
    if (!res.ok || !res.bundle) {
      this.stmtsText = this.stmtsText.slice(0, this.stmtsText.length - (stmtLine.length + 1));
      const diags: string[] = [];
      for (const d of res.diagnostics) diags.push(`${d.level}: ${d.msg} (${d.line}:${d.col})`);
      for (const e of res.compilerErrors) diags.push(`error: ${e.msg}`);
      if (res.parseError) diags.push(`error: ${res.parseError.msg}`);
      return { stdout: "", diagnostics: diags, pending: false };
    }
    return this.runCompiled(res);
  }
}
