// Hattele formatter — AST printer, idempotent (format(format(x)) === format(x)).

const ind = (n: number) => "    ".repeat(n);

export function formatProgram(prog: any): string {
  const parts: string[] = [];
  for (const a of prog.crateAttrs ?? []) parts.push(`#![${a}]`);
  for (const u of prog.imports ?? []) parts.push(`use ${u.path.join("::")};`);
  for (const item of prog.items ?? []) parts.push(formatItem(item, 0));
  return parts.join("\n\n") + "\n";
}

function attrsLines(attrs: string[] | undefined, level: number): string {
  if (!attrs?.length) return "";
  return attrs.map((a) => `${ind(level)}#[${a}]\n`).join("");
}

export function formatType(ty: any): string {
  if (!ty) return "unknown";
  switch (ty.k) {
    case "tname": return ty.name + (ty.args?.length ? `<${ty.args.map(formatType).join(", ")}>` : "");
    case "tref": return "&" + (ty.mut ? "mut " : "") + formatType(ty.inner);
    case "ttuple": return `(${ty.elems.map(formatType).join(", ")})`;
    case "tarray": return `[${formatType(ty.inner)}; ${ty.len ? formatExpr(ty.len, 0, 0) : "?"}]`;
    case "tslice": return `[${formatType(ty.inner)}]`;
    case "tdyn": return `dyn ${formatType(ty.inner)}`;
    default: return "unknown";
  }
}

function formatParams(params: any[]): string {
  return params.map((p) => {
    if (p.selfKind === "ref") return "&self";
    if (p.selfKind === "mutref") return "&mut self";
    if (p.selfKind === "self") return "self";
    return (p.secret ? "secret " : "") + (p.mut ? "mut " : "") + p.name + (p.ty ? `: ${formatType(p.ty)}` : "");
  }).join(", ");
}

function formatContracts(c: any, level: number): string {
  if (!c) return "";
  const lines: string[] = [];
  for (const r of c.requires ?? []) lines.push(`${ind(level)}requires { ${formatExpr(r, level, 0)} }`);
  for (const r of c.ensures ?? []) lines.push(`${ind(level)}ensures { ${formatExpr(r, level, 0)} }`);
  if (c.invariant) lines.push(`${ind(level)}invariant { ${formatExpr(c.invariant, level, 0)} }`);
  if (c.decreases) lines.push(`${ind(level)}decreases { ${formatExpr(c.decreases, level, 0)} }`);
  return lines.length ? "\n" + lines.join("\n") : "";
}

export function formatItem(item: any, level: number): string {
  const pad = ind(level);
  let out = "";
  if (item.doc) {
    for (const line of String(item.doc).split("\n")) out += `${pad}/// ${line}\n`;
  }
  out += attrsLines(item.attrs, level);
  const pub = item.pub ? "pub " : "";
  switch (item.k) {
    case "fn": {
      const generics = item.generics?.length ? `<${item.generics.join(", ")}>` : "";
      const ret = item.ret ? ` -> ${formatType(item.ret)}` : "";
      const sig = `${pad}${out}${pub}fn ${item.name}${generics}(${formatParams(item.params ?? [])})${ret}`;
      const contracts = formatContracts(item.contracts, level + 1);
      if (!item.body) return sig + contracts + ";";
      return sig + contracts + " " + formatBlock(item.body, level);
    }
    case "struct": {
      const generics = item.generics?.length ? `<${item.generics.join(", ")}>` : "";
      let s = `${pad}${out}${pub}struct ${item.name}${generics}`;
      if (item.tupleFields) return s + `(${item.tupleFields.map(formatType).join(", ")});`;
      if (item.unit || !item.fields?.length) return s + ";";
      s += " {\n";
      for (const f of item.fields) {
        if (f.ghost) s += `${ind(level + 1)}ghost ${f.name}: { ${formatExpr(f.ghost, level + 1, 0)} },\n`;
        else s += `${ind(level + 1)}${f.name}: ${formatType(f.ty)},\n`;
      }
      return s + pad + "}";
    }
    case "enum": {
      const generics = item.generics?.length ? `<${item.generics.join(", ")}>` : "";
      let s = `${pad}${out}${pub}enum ${item.name}${generics} {\n`;
      for (const v of item.variants) {
        s += ind(level + 1) + v.name;
        if (v.fields) s += `(${v.fields.map(formatType).join(", ")})`;
        else if (v.structFields) s += ` { ${v.structFields.map((f: any) => `${f.name}: ${formatType(f.ty)}`).join(", ")} }`;
        s += ",\n";
      }
      return s + pad + "}";
    }
    case "impl": {
      const generics = item.generics?.length ? `<${item.generics.join(", ")}>` : "";
      const head = item.traitName ? `impl${generics} ${formatType({ k: "tname", name: item.traitName })} for ${formatTypePlain(item.forType)}` : `impl${generics} ${formatTypePlain(item.forType)}`;
      let s = `${pad}${out}${head} {\n`;
      for (const sub of item.items) s += formatItem({ ...sub }, level + 1) + "\n";
      return s.replace(/\n$/, "\n") + pad + "}";
    }
    case "trait": {
      const generics = item.generics?.length ? `<${item.generics.join(", ")}>` : "";
      let s = `${pad}${out}${pub}trait ${item.name}${generics} {\n`;
      for (const sub of item.items) {
        if (sub.k === "fn") s += formatItem(sub, level + 1) + "\n";
        else if (sub.k === "const") s += `${ind(level + 1)}const ${sub.name}: ${formatType(sub.ty)}${sub.value ? ` = ${formatExpr(sub.value, level + 1, 0)}` : ""};\n`;
        else if (sub.k === "typealias") s += `${ind(level + 1)}type ${sub.name}${sub.aliased ? ` = ${typeof sub.aliased === "object" && sub.aliased.k ? formatType(sub.aliased) : formatExpr(sub.aliased, level + 1, 0)}` : ""};\n`;
      }
      return s + pad + "}";
    }
    case "const":
      return `${pad}${out}${pub}const ${item.name}: ${formatType(item.ty)} = ${formatExpr(item.value, level, 0)};`;
    case "typealias":
      return `${pad}${out}${pub}type ${item.name}${item.generics?.length ? `<${item.generics.join(", ")}>` : ""} = ${formatType(item.aliased)};`;
    case "mod":
      if (item.inline) return `${pad}${out}mod ${item.name} {\n` + item.inline.map((i: any) => formatItem(i, level + 1)).join("\n\n") + `\n${pad}}`;
      return `${pad}${out}mod ${item.name};`;
    case "use":
      return `${pad}use ${item.path.join("::")};`;
    case "macro_rules": {
      const arms = (item.arms ?? []).map((a: any) => `${ind(level + 1)}(${a.pat}) => { ${a.exp} };`).join("\n");
      return `${pad}${out}macro_rules! ${item.name} {\n${arms}\n${pad}}`;
    }
    default:
      return `${pad}// unsupported item ${item.k}`;
  }
}

function formatTypePlain(ty: any): string { return formatType(ty); }

export function formatBlock(block: any, level: number): string {
  const pad = ind(level);
  const inner = ind(level + 1);
  const lines: string[] = [];
  for (const st of block.stmts ?? []) lines.push(formatStmt(st, level + 1));
  if (block.tail) lines.push(inner + formatExpr(block.tail, level + 1, 0));
  if (!lines.length) return "{}";
  return `{\n${lines.join("\n")}\n${pad}}`;
}

function formatStmt(st: any, level: number): string {
  const pad = ind(level);
  switch (st.k) {
    case "let": {
      let s = `${pad}let ${st.secret ? "secret " : ""}${formatPattern(st.pat)}`;
      if (st.ty) s += `: ${formatType(st.ty)}`;
      if (st.init) s += ` = ${formatExpr(st.init, level, 0)}`;
      return s + ";";
    }
    case "exprstmt": {
      const e = st.expr;
      return pad + formatExpr(e, level, 0) + (["if", "match", "while", "for", "loop", "block"].includes(e.k) ? "" : ";");
    }
    case "return": return `${pad}return${st.value ? " " + formatExpr(st.value, level, 0) : ""};`;
    case "break": return `${pad}break${st.value ? " " + formatExpr(st.value, level, 0) : ""};`;
    case "continue": return `${pad}continue;`;
    default:
      // bare tail-consumed expression nodes in stmts
      return pad + formatExpr(st, level, 0);
  }
}

export function formatPattern(pat: any): string {
  if (!pat) return "_";
  switch (pat.k) {
    case "pname": return (pat.mut ? "mut " : "") + pat.name;
    case "pname_or_variant": return pat.name;
    case "pwild": return "_";
    case "plit": return literalText(pat.v, pat.litKind);
    case "prange": return `${literalText(pat.lo, pat.litKind)}${pat.incl ? "..=" : ".."}${literalText(pat.hi, pat.litKind)}`;
    case "ptuple": return `(${pat.elems.map(formatPattern).join(", ")})`;
    case "pref": return "&" + (pat.mut ? "mut " : "") + formatPattern(pat.inner);
    case "pvariant": return `${pat.path.join("::")}(${pat.args.map(formatPattern).join(", ")})`;
    case "pstruct": {
      const fields = pat.fields.map((f: any) => f.pat.k === "pname" && f.pat.name === f.name ? f.name : `${f.name}: ${formatPattern(f.pat)}`);
      if (pat.rest) fields.push("..");
      return `${pat.path.join("::")} { ${fields.join(", ")} }`;
    }
    default: return "_";
  }
}

function literalText(v: any, kind: string): string {
  if (kind === "str") return JSON.stringify(v);
  if (kind === "char") return "'" + String(v).replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n").replace(/\t/g, "\\t").replace(/\r/g, "\\r") + "'";
  if (kind === "bool") return v ? "true" : "false";
  if (kind === "float") return Number.isInteger(v) ? `${v}.0` : String(v);
  return String(v);
}

const PREC: Record<string, number> = {
  "||": 2, "&&": 3, "==": 4, "!=": 4, "<": 5, "<=": 5, ">": 5, ">=": 5,
  "|": 6, "^": 7, "&": 8, "<<": 9, ">>": 9, "+": 10, "-": 10, "*": 11, "/": 11, "%": 11,
};

function exprPrec(e: any): number {
  switch (e.k) {
    case "assign": return 0;
    case "range": return 1;
    case "binary": return PREC[e.op] ?? 11;
    case "cast": return 12;
    case "unary": case "ref": return 13;
    case "call": case "method": case "field": case "index": case "try": return 15;
    case "if": case "match": case "while": case "for": case "loop": case "block": return 14;
    default: return 16;
  }
}

export function formatExpr(e: any, level: number, ctxPrec: number): string {
  if (!e) return "()";
  let s = formatExprInner(e, level);
  if (exprPrec(e) < ctxPrec) s = `(${s})`;
  return s;
}

function formatExprInner(e: any, level: number): string {
  const pad = ind(level);
  switch (e.k) {
    case "lit": return literalText(e.v, e.litKind) + (e.suffix ?? "");
    case "name": return e.name;
    case "path": return e.parts.join("::");
    case "unary": return e.op + formatExpr(e.expr, level, 13);
    case "ref": return "&" + (e.mut ? "mut " : "") + formatExpr(e.expr, level, 13);
    case "cast": return `${formatExpr(e.expr, level, 12)} as ${formatType(e.ty)}`;
    case "binary": {
      const p = PREC[e.op] ?? 11;
      return `${formatExpr(e.l, level, p)} ${e.op} ${formatExpr(e.r, level, p + 1)}`;
    }
    case "assign": return `${formatExpr(e.target, level, 1)} ${e.op} ${formatExpr(e.value, level, 1)}`;
    case "call": return `${formatExpr(e.f, level, 15)}(${e.args.map((a: any) => formatExpr(a, level, 0)).join(", ")})`;
    case "method": {
      const turbo = e.turbo?.length ? `::<${e.turbo.map(formatType).join(", ")}>` : "";
      return `${formatExpr(e.obj, level, 15)}.${e.name}${turbo}(${e.args.map((a: any) => formatExpr(a, level, 0)).join(", ")})`;
    }
    case "field": return `${formatExpr(e.obj, level, 15)}.${e.name}`;
    case "index": return `${formatExpr(e.obj, level, 15)}[${formatExpr(e.idx, level, 0)}]`;
    case "tuple": return `(${e.elems.map((x: any) => formatExpr(x, level, 0)).join(", ")}${e.elems.length === 1 ? "," : ""})`;
    case "array": return `[${e.elems.map((x: any) => formatExpr(x, level, 0)).join(", ")}]`;
    case "arrayrepeat": return `${e.vec ? "vec!" : ""}[${formatExpr(e.elem, level, 0)}; ${formatExpr(e.count, level, 0)}]`;
    case "range": {
      const lo = e.lo ? formatExpr(e.lo, level, 2) : "";
      const hi = e.hi ? formatExpr(e.hi, level, 2) : "";
      return `${lo}${e.incl ? "..=" : ".."}${hi}`;
    }
    case "structlit": {
      const fields = e.fields.map((f: any) => f.value.k === "name" && f.value.name === f.name ? f.name : `${f.name}: ${formatExpr(f.value, level, 0)}`);
      return `${e.path.join("::")} { ${fields.join(", ")} }`;
    }
    case "block": return formatBlock(e, level);
    case "if": {
      let s = `if ${formatExpr(e.cond, level, 0)} ${formatBlock(e.then, level)}`;
      if (e.els) {
        if (e.els.k === "if") s += ` else ${formatExpr(e.els, level, 0)}`;
        else s += ` else ${formatBlock(e.els, level)}`;
      }
      return s;
    }
    case "match": {
      let s = `match ${formatExpr(e.scrut, level, 0)} {\n`;
      for (const arm of e.arms) {
        const pats = arm.pats.map(formatPattern).join(" | ");
        const guard = arm.guard ? ` if ${formatExpr(arm.guard, level + 1, 0)}` : "";
        if (arm.body.k === "block") s += `${ind(level + 1)}${pats}${guard} => ${formatBlock(arm.body, level + 1)},\n`;
        else s += `${ind(level + 1)}${pats}${guard} => ${formatExpr(arm.body, level + 1, 0)},\n`;
      }
      return s + pad + "}";
    }
    case "while": {
      let s = `while ${formatExpr(e.cond, level, 0)}`;
      if (e.invariant) s += ` invariant { ${formatExpr(e.invariant, level, 0)} }`;
      if (e.decreases) s += ` decreases { ${formatExpr(e.decreases, level, 0)} }`;
      return s + " " + formatBlock(e.body, level);
    }
    case "loop": {
      let s = "loop";
      if (e.invariant) s += ` invariant { ${formatExpr(e.invariant, level, 0)} }`;
      if (e.decreases) s += ` decreases { ${formatExpr(e.decreases, level, 0)} }`;
      return s + " " + formatBlock(e.body, level);
    }
    case "for": {
      let s = `for ${formatPattern(e.pat)} in ${formatExpr(e.iter, level, 0)}`;
      if (e.invariant) s += ` invariant { ${formatExpr(e.invariant, level, 0)} }`;
      if (e.decreases) s += ` decreases { ${formatExpr(e.decreases, level, 0)} }`;
      return s + " " + formatBlock(e.body, level);
    }
    case "closure": {
      const params = e.params.map((p: any) => p.name + (p.ty ? `: ${formatType(p.ty)}` : "")).join(", ");
      if (e.body.k === "block") return `|${params}| ${formatBlock(e.body, level)}`;
      return `|${params}| ${formatExpr(e.body, level, 0)}`;
    }
    case "macro": {
      const args = e.args.map((a: any) => formatExpr(a, level, 0)).join(", ");
      return e.name === "vec" ? `vec![${args}]` : `${e.name}!(${args})`;
    }
    case "prove": return `prove! { ${formatExpr(e.expr, level, 0)} }`;
    case "try": return formatExpr(e.expr, level, 15) + "?";
    case "return": return "return" + (e.value ? " " + formatExpr(e.value, level, 0) : "");
    case "break": return "break" + (e.value ? " " + formatExpr(e.value, level, 0) : "");
    case "continue": return "continue";
    default: return `/* unformatted:${e.k} */ ()`;
  }
}
