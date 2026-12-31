#!/usr/bin/env bun
// Hattele CLI & agent daemon.
//   hattele run <file.ht> [--release] [--no-verify] [--strict] [-- args...]
//   hattele check <files...> [--json] [--strict]
//   hattele verify <file.ht> [--json] [--cert-out cert.json] [--check-cert cert.json]
//   hattele build <file.ht> -o <out> [--exe] [--aot] [--target js|rust|browser|web|wasm] [--ssr] [--triple T] [--release]   (--exe: JS bundle; --aot: rustc native; browser: library module; web: browser UI app; web --ssr: SSR server + client; wasm: WASI binary)
//   hattele dev <file.ht> [--port 3000] [--host 127.0.0.1] [--no-ssr]   (SSR + hydration + live-reload dev server for Hattele UI apps)
//   hattele fmt <file.ht | -> [--check]
//   hattele repl
//   hattele debug <file.ht>          interactive VM debugger (break/step/print)
//   hattele disasm <file.ht>
//   hattele serve          (newline-delimited JSON-RPC on stdio for AI agents)
//   hattele new <name>
//   hattele bench [file.ht]
//   hattele --version | --help

import { Lexer } from "./lexer.ts";
import { parseSource } from "./parser.ts";
import { Checker, collectCheckableFns, parseEffectsAttr, typeStr, baseType, type Diag, type Obligation } from "./checker.ts";
import { analyzeMemory } from "./smartmem.ts";
import { genValue, mulberry32, shrinkCandidates } from "./checklib.ts";
import { collectFailures, evaluateCase, normalizeStdout, truncateText, validateArgs, validateCases, type CaseRun, type HarnessCase } from "./harness.ts";
import { cpus, homedir } from "node:os";
import { Compiler, NATIVES, setCheckerUtils, type Bundle } from "./compiler.ts";
import { VM, VmTrap, serializeBundle, deserializeBundle, toDisplay } from "./vm.ts";
// Transpiler is loaded lazily (dynamic import) so cold `check`/`run` (VM) paths
// don't pay its parse cost at process startup.
async function loadTranspile(): Promise<(program: any, checker: any) => string> {
  const m = await import("./transpiler.ts");
  return m.transpile;
}
import { formatProgram, formatExpr } from "./formatter.ts";
import { buildCertificate, verifyCertificate, sourceHashOf } from "./certify.ts";
import { cpSync, existsSync, mkdirSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { serveHttp, serveStdio, type McpServer } from "./mcp.ts";
import { basename, dirname, join, resolve, extname, relative, sep } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";

setCheckerUtils({ typeStr, baseType });

export const VERSION = "1.0.0";

export interface CompileResult {
  ok: boolean;
  diagnostics: Diag[];
  obligations: Obligation[];
  bundle?: Bundle;
  program?: any;
  checker?: Checker;
  compilerErrors: { msg: string; line: number; col: number; pos: number }[];
  parseError?: { msg: string; line: number; col: number };
  source: string;
  hash: string;
  ms: number;
}

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 16);
}

let _diskCache: Map<string, Obligation[]> | null = null;
let _lastCacheSave = 0;
let _cachePending = false;
function diskVerifyCache(): Map<string, Obligation[]> {
  if (_diskCache) return _diskCache;
  _diskCache = new Map();
  if (process.env.HATTELE_NO_CACHE) return _diskCache;
  try {
    const p = join(process.cwd(), ".hattele-cache", "verify.json");
    if (existsSync(p)) {
      const raw = JSON.parse(readFileSync(p, "utf8"));
      if (raw && typeof raw === "object") {
        for (const [k, v] of Object.entries(raw)) if (Array.isArray(v)) _diskCache.set(k, v as Obligation[]);
      }
    }
  } catch { /* corrupted cache: start fresh */ }
  process.on("exit", () => { if (_cachePending) saveDiskCacheNow(); });
  return _diskCache;
}
function saveDiskCacheNow(): void {
  if (!_diskCache || process.env.HATTELE_NO_CACHE) return;
  _cachePending = false;
  _lastCacheSave = Date.now();
  try {
    const dir = join(process.cwd(), ".hattele-cache");
    mkdirSync(dir, { recursive: true });
    const entries = [..._diskCache.entries()];
    const kept = entries.length > 5000 ? entries.slice(-5000) : entries;
    if (kept.length !== entries.length) _diskCache = new Map(kept);
    writeFileSync(join(dir, "verify.json"), JSON.stringify(Object.fromEntries(kept)));
  } catch { /* cache is best-effort */ }
}
function maybeSaveDiskCache(before: number): void {
  if (!_diskCache || process.env.HATTELE_NO_CACHE) return;
  if (_diskCache.size <= before) return;
  _cachePending = true;
  if (Date.now() - _lastCacheSave >= 250) saveDiskCacheNow();
}

export function compileSource(source: string, opts: { release?: boolean; name?: string; verifyCache?: Map<string, Obligation[]> } = {}): CompileResult {
  const t0 = performance.now();
  const hash = sha256(source + (opts.release ? ":release" : ":debug"));
  const lexer = new Lexer();
  let program: any;
  try {
    const toks = lexer.tokenize(source);
    program = parseSource(toks, lexer);
  } catch (e: any) {
    return {
      ok: false, diagnostics: [], obligations: [], compilerErrors: [],
      parseError: { msg: e.message, line: e.line ?? 1, col: e.col ?? 1 },
      source, hash, ms: performance.now() - t0,
    };
  }
  const diskCache = opts.verifyCache ? null : diskVerifyCache();
  const cacheBefore = diskCache ? diskCache.size : 0;
  const checker = new Checker(program, { verifyCache: opts.verifyCache ?? diskCache ?? undefined });
  checker.check();
  if (diskCache) maybeSaveDiskCache(cacheBefore);
  const compiler = new Compiler(program, checker, { release: !!opts.release });
  let bundle: Bundle | undefined;
  try {
    bundle = compiler.compile();
    bundle.source = source;
  } catch (e: any) {
    return {
      ok: false, diagnostics: checker.diags, obligations: checker.obligations,
      compilerErrors: [{ msg: String(e?.message ?? e), line: 1, col: 1, pos: 0 }],
      program, checker, source, hash, ms: performance.now() - t0,
    };
  }
  const hasError = checker.diags.some((d) => d.level === "error") || compiler.errors.length > 0 || bundle.main < 0;
  return {
    ok: !hasError, diagnostics: checker.diags, obligations: checker.obligations,
    compilerErrors: compiler.errors, bundle, program, checker,
    source, hash, ms: performance.now() - t0,
  };
}

export function loadProgramFromFiles(paths: string[]): { source: string; program: any } {
  const visited = new Set<string>();
  const items: any[] = [];
  const imports: any[] = [];
  const crateAttrs: string[] = [];
  let combinedSource = "";
  const queue = paths.map((p) => ({ file: resolve(p), ns: "" }));
  while (queue.length) {
    const { file, ns } = queue.shift()!;
    if (visited.has(file)) continue;
    visited.add(file);
    if (!existsSync(file)) throw new Error(`file not found: ${file}`);
    const source = readFileSync(file, "utf8");
    combinedSource += source + "\n";
    const lexer = new Lexer();
    const toks = lexer.tokenize(source);
    const prog = parseSource(toks, lexer);
    crateAttrs.push(...(prog.crateAttrs ?? []));
    imports.push(...(prog.imports ?? []));
    for (const item of prog.items) {
      if (item.k === "mod" && !item.inline) {
        const dir = dirname(file);
        const candidates = [join(dir, `${item.name}.ht`), join(dir, item.name, "mod.ht"), join(dir, item.name, "lib.ht")];
        const found = candidates.find((c) => existsSync(c));
        if (!found) throw new Error(`cannot find module \`${item.name}\` (looked for ${item.name}.ht)`);
        queue.push({ file: found, ns: item.name });
      } else if (item.k === "mod" && item.inline) {
        for (const sub of item.inline) {
          if (!(sub as any)._ns) (sub as any)._ns = item.name;
          items.push(sub);
        }
      } else {
        if (ns) (item as any)._ns = ns;
        items.push(item);
      }
    }
  }
  return { source: combinedSource, program: { k: "program", items, imports, crateAttrs } };
}

export function compileFiles(paths: string[], opts: { release?: boolean; verifyCache?: Map<string, Obligation[]> } = {}): CompileResult {
  const { source, program } = loadProgramFromFiles(paths);
  const t0 = performance.now();
  const hash = sha256(source + (opts.release ? ":release" : ":debug"));
  const diskCache = opts.verifyCache ? null : diskVerifyCache();
  const cacheBefore = diskCache ? diskCache.size : 0;
  const checker = new Checker(program, { verifyCache: opts.verifyCache ?? diskCache ?? undefined });
  checker.check();
  if (diskCache) maybeSaveDiskCache(cacheBefore);
  const compiler = new Compiler(program, checker, { release: !!opts.release });
  let bundle: Bundle | undefined;
  try {
    bundle = compiler.compile();
    bundle.source = source;
  } catch (e: any) {
    return {
      ok: false, diagnostics: checker.diags, obligations: checker.obligations,
      compilerErrors: [{ msg: String(e?.message ?? e), line: 1, col: 1, pos: 0 }],
      program, checker, source, hash, ms: performance.now() - t0,
    };
  }
  const hasError = checker.diags.some((d) => d.level === "error") || compiler.errors.length > 0 || bundle.main < 0;
  return {
    ok: !hasError, diagnostics: checker.diags, obligations: checker.obligations,
    compilerErrors: compiler.errors, bundle, program, checker,
    source, hash, ms: performance.now() - t0,
  };
}

function obligationSummary(obs: Obligation[]) {
  return {
    proved: obs.filter((o) => o.status === "proved").length,
    failed: obs.filter((o) => o.status === "failed").length,
    unknown: obs.filter((o) => o.status === "unknown").length,
    total: obs.length,
  };
}

function diagToJson(d: Diag, file: string) {
  return { file, line: d.line, column: d.col, severity: d.level, message: d.msg, code: d.code, byte: d.pos };
}

function printDiagnostics(res: CompileResult, file: string) {
  for (const d of res.diagnostics) {
    const tag = d.level === "error" ? "error" : "warning";
    process.stderr.write(`${file}:${d.line}:${d.col}: ${tag}${d.code ? `[${d.code}]` : ""}: ${d.msg}\n`);
  }
  for (const e of res.compilerErrors) {
    process.stderr.write(`${file}:${e.line}:${e.col}: error: ${e.msg}\n`);
  }
  if (res.parseError) {
    process.stderr.write(`${file}:${res.parseError.line}:${res.parseError.col}: error: ${res.parseError.msg}\n`);
  }
}

function failedObs(res: CompileResult): Obligation[] {
  return res.obligations.filter((o) => o.status === "failed");
}
function unknownObs(res: CompileResult): Obligation[] {
  return res.obligations.filter((o) => o.status === "unknown");
}

function gate(res: CompileResult, opts: { strict?: boolean; noVerify?: boolean; lenient?: boolean }, file: string): boolean {
  if (!res.ok) return false;
  if (opts.noVerify) return true;
  const failed = failedObs(res);
  if (failed.length && !opts.lenient) {
    for (const o of failed) process.stderr.write(`${file}:${o.line}:${o.col}: error: verification failed [${o.kind}] in \`${o.fn}\`: ${o.msg}\n`);
    return false;
  }
  if (opts.strict) {
    const unk = unknownObs(res);
    if (unk.length) {
      for (const o of unk) process.stderr.write(`${file}:${o.line}:${o.col}: error: unproven obligation [${o.kind}] in \`${o.fn}\`: ${o.msg}\n`);
      return false;
    }
  }
  return true;
}

export function parseProjectToml(text: string): { entry: string; deps: string[] } {
  const entryM = text.match(/^\s*entry\s*=\s*"([^"]+)"/m);
  const depsM = text.match(/^\s*deps\s*=\s*\[([^\]]*)\]/m);
  const deps: string[] = [];
  if (depsM) {
    for (const m of depsM[1].matchAll(/"([^"]+)"/g)) deps.push(m[1]);
  }
  return { entry: entryM?.[1] ?? "main.ht", deps };
}
export function splitDepPin(dep: string): { path: string; version: string | null } {
  const m = String(dep).match(/^(.+)@(\d+\.\d+\.\d+)$/);
  return m ? { path: m[1], version: m[2] } : { path: String(dep), version: null };
}
export function resolveDepEntry(dep: string, cwd: string): string {
  const { path } = splitDepPin(dep);
  const p = resolve(join(cwd, path));
  try {
    if (existsSync(p) && statSync(p).isDirectory()) {
      const depToml = join(p, "hattele.toml");
      if (existsSync(depToml)) return resolve(join(p, parseProjectToml(readFileSync(depToml, "utf8")).entry));
      for (const cand of ["main.ht", "lib.ht", "mod.ht"]) {
        const f = join(p, cand);
        if (existsSync(f)) return f;
      }
    }
  } catch { /* fall through to the raw path */ }
  return p;
}
export function projectFiles(): string[] | null {
  const tomlPath = join(process.cwd(), "hattele.toml");
  if (!existsSync(tomlPath)) return null;
  const proj = parseProjectToml(readFileSync(tomlPath, "utf8"));
  const cwd = process.cwd();
  // A dep may be a .ht file or a package directory (entry from its own
  // hattele.toml, else main.ht / lib.ht / mod.ht), optionally version-pinned
  // as path@x.y.z.
  return [...proj.deps.map((d) => resolveDepEntry(d, cwd)), resolve(join(cwd, proj.entry))];
}

export interface LockEntry { dep: string; version: string; entry: string; hash: string }
export function depEntryHash(entryPath: string): string | null {
  try { return createHash("sha256").update(readFileSync(entryPath)).digest("hex"); } catch { return null; }
}
export function readLockfile(cwd: string): LockEntry[] | null {
  const p = join(cwd, "hattele.lock");
  if (!existsSync(p)) return null;
  const out: LockEntry[] = [];
  for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = line.match(/^dep "([^"]*)" version "([^"]*)" entry "([^"]*)" hash "([0-9a-f]{64})"$/);
    if (m) out.push({ dep: m[1], version: m[2], entry: m[3], hash: m[4] });
  }
  return out;
}
export function verifyLockfile(cwd: string = process.cwd()): string | null {
  const lockPath = join(cwd, "hattele.lock");
  if (!existsSync(lockPath)) return null;
  const tomlPath = join(cwd, "hattele.toml");
  if (!existsSync(tomlPath)) return "hattele.lock present but hattele.toml is missing (run hattele lock)";
  const proj = parseProjectToml(readFileSync(tomlPath, "utf8"));
  const locked = readLockfile(cwd) ?? [];
  for (const dep of proj.deps) {
    const entry = locked.find((l) => l.dep === dep);
    if (!entry) return `hattele.lock is missing dep "${dep}" (run hattele lock)`;
    const pin = splitDepPin(dep).version;
    if (pin && entry.version !== pin) return `hattele.lock version drift for dep "${dep}" (run hattele lock)`;
    const f = resolveDepEntry(dep, cwd);
    const h = depEntryHash(f);
    if (!h) return `dep "${dep}" entry not found: ${f} (run hattele lock)`;
    if (h !== entry.hash) return `hattele.lock out of date for dep "${dep}" (run hattele lock)`;
  }
  for (const l of locked) {
    if (!proj.deps.includes(l.dep)) return `hattele.lock lists removed dep "${l.dep}" (run hattele lock)`;
  }
  return null;
}
export function buildLockfile(cwd: string): string {
  const tomlPath = join(cwd, "hattele.toml");
  const proj = parseProjectToml(readFileSync(tomlPath, "utf8"));
  const lines = ["# hattele lockfile v1 — generated by `hattele lock`; do not edit by hand"];
  for (const dep of proj.deps) {
    const pin = splitDepPin(dep).version ?? "-";
    const entryFile = resolveDepEntry(dep, cwd);
    const hash = depEntryHash(entryFile);
    if (!hash) throw new Error(`dep "${dep}" entry not found: ${entryFile}`);
    const rel = relative(cwd, entryFile).split(sep).join("/");
    lines.push(`dep ${JSON.stringify(dep)} version ${JSON.stringify(pin)} entry ${JSON.stringify(rel)} hash ${JSON.stringify(hash)}`);
  }
  return lines.join("\n") + "\n";
}

async function parallelVerify(program: any, checker: Checker): Promise<Obligation[]> {
  const fns = collectCheckableFns(program);
  if (fns.length < 16) {
    checker.verifyAllDeferred();
    return checker.obligations;
  }
  try {
    const n = Math.min(4, Math.max(1, cpus().length));
    const chunks: number[][] = Array.from({ length: n }, () => []);
    fns.forEach((_, i) => chunks[i % n].push(i));
    const pending = chunks.filter((c) => c.length).map((indices) => new Promise<any[]>((resolve, reject) => {
      const wk = new Worker(new URL("./worker-verify.ts", import.meta.url), { type: "module" } as any);
      wk.onmessage = (e: any) => { wk.terminate(); resolve(e.data); };
      wk.onerror = (err: any) => { wk.terminate(); reject(err); };
      wk.postMessage({ program, indices });
    }));
    const results = await Promise.all(pending);
    const byIndex = new Map<number, Obligation[]>();
    for (const res of results) for (const r of res) byIndex.set(r.index, r.obligations);
    const out: Obligation[] = [];
    for (let i = 0; i < fns.length; i++) out.push(...(byIndex.get(i) ?? []));
    return out;
  } catch {
    checker.obligations.length = 0;
    checker.verifyAllDeferred();
    return checker.obligations;
  }
}

async function compileFilesParallel(files: string[], opts: { release?: boolean; verifyCache?: Map<string, Obligation[]> } = {}): Promise<CompileResult> {
  const { source, program } = loadProgramFromFiles(files);
  const t0 = performance.now();
  const hash = sha256(source + (opts.release ? ":release" : ":debug"));
  const checker = new Checker(program, { verifyCache: opts.verifyCache, deferVerify: true });
  checker.check();
  checker.obligations = await parallelVerify(program, checker);
  const compiler = new Compiler(program, checker, { release: !!opts.release });
  let bundle: Bundle | undefined;
  try {
    bundle = compiler.compile();
    bundle.source = source;
  } catch (e: any) {
    return {
      ok: false, diagnostics: checker.diags, obligations: checker.obligations,
      compilerErrors: [{ msg: String(e?.message ?? e), line: 1, col: 1, pos: 0 }],
      program, checker, source, hash, ms: performance.now() - t0,
    };
  }
  const hasError = checker.diags.some((d) => d.level === "error") || compiler.errors.length > 0 || bundle.main < 0;
  return {
    ok: !hasError, diagnostics: checker.diags, obligations: checker.obligations,
    compilerErrors: compiler.errors, bundle, program, checker,
    source, hash, ms: performance.now() - t0,
  };
}

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) return "";
  try {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  } catch { return ""; }
}

interface Flags { files: string[]; args: string[]; release: boolean; strict: boolean; noVerify: boolean; lenient: boolean; json: boolean; exe: boolean; check: boolean; out: string | null; input: string | null; native: boolean; target: string | null; denyNet: boolean; denyFs: boolean; denyFsWrite: boolean; denyExec: boolean; parallel: boolean; aot: boolean; sandbox: boolean; maxSteps: number | null; timeoutMs: number | null; maxMemoryBytes: number | null; library: boolean; fuzzRuns: number | null; fuzzSeed: number; platform: string | null; image: string | null; showMemStats: boolean; casesFile: string | null; harnessBench: boolean; triple: string | null; coverage: boolean; port: number | null; host: string | null; http: boolean; ssr: boolean; noSsr: boolean; registry: string | null; watchInterval: number; watchRun: boolean; certOut: string | null; certCheck: string | null; registryUrl: string | null; backtrace: boolean }

function findBun(): string {
  // Running as `bun run src/cli.ts` → execPath is bun itself.
  if (/\.(ts|js|mjs)$/.test(process.argv[1] ?? "")) return process.execPath;
  // Compiled binary → look for bun on PATH.
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(";")) {
    if (!dir) continue;
    for (const cand of ["bun.exe", "bun.cmd", "bun"]) {
      const p = join(dir, cand);
      if (existsSync(p)) return p;
    }
  }
  return "bun";
}
function runBunCmd(): string { return findBun(); }
function runJsFile(file: string, args: string[]): number {
  const bun = findBun();
  if (/\.(ts|js|mjs)$/.test(process.argv[1] ?? "") || bun !== "bun") {
    const r = spawnSync(bun, ["run", file, ...args], { stdio: "inherit" });
    return r.status ?? 1;
  }
  const node = process.platform === "win32" ? "node.exe" : "node";
  const r = spawnSync(node, [file, ...args], { stdio: "inherit" });
  if (r.error) { process.stderr.write("error: --native needs bun (or node) on PATH to execute generated JS\n"); return 1; }
  return r.status ?? 1;
}

export function parseBytes(s: string): number | null {
  const m = String(s).trim().match(/^(\d+(?:\.\d+)?)\s*(KB|MB|GB|B)?$/i);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const unit = (m[2] ?? "B").toUpperCase();
  const mult = unit === "KB" ? 1024 : unit === "MB" ? 1024 * 1024 : unit === "GB" ? 1024 * 1024 * 1024 : 1;
  return Math.floor(n * mult);
}

function parseFlags(argv: string[]): Flags {
  const f: Flags = { files: [], args: [], release: false, strict: false, noVerify: false, lenient: false, json: false, exe: false, check: false, out: null, input: null, native: false, target: null, denyNet: false, denyFs: false, denyFsWrite: false, denyExec: false, parallel: false, aot: false, sandbox: false, maxSteps: null, timeoutMs: null, maxMemoryBytes: null, library: false, fuzzRuns: null, fuzzSeed: 42, platform: null, image: null, showMemStats: false, casesFile: null, harnessBench: false, triple: null, coverage: false, port: null, host: null, http: false, ssr: false, noSsr: false, registry: null, watchInterval: 0, watchRun: false, certOut: null, certCheck: null, registryUrl: null, backtrace: false };
  let seenDashDash = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (seenDashDash) { f.args.push(a); continue; }
    if (a === "--") { seenDashDash = true; continue; }
    else if (a === "--release" || a === "-O") f.release = true;
    else if (a === "--strict") f.strict = true;
    else if (a === "--no-verify") f.noVerify = true;
    else if (a === "--lenient") f.lenient = true;
    else if (a === "--json") f.json = true;
    else if (a === "--exe") f.exe = true;
    else if (a === "--check") f.check = true;
    else if (a === "-o" || a === "--out") f.out = argv[++i] ?? null;
    else if (a === "--input") f.input = argv[++i] ?? null;
    else if (a === "--native") f.native = true;
    else if (a === "--deny-net") f.denyNet = true;
    else if (a === "--deny-fs") f.denyFs = true;
    else if (a === "--deny-exec") f.denyExec = true;
    else if (a === "--parallel") f.parallel = true;
    else if (a === "--aot") f.aot = true;
    else if (a === "--deny-fs-write") f.denyFsWrite = true;
    else if (a === "--sandbox") f.sandbox = true;
    else if (a === "--max-steps") f.maxSteps = parseInt(argv[++i] ?? "", 10) || null;
    else if (a === "--timeout-ms") f.timeoutMs = parseInt(argv[++i] ?? "", 10) || null;
    else if (a === "--max-memory") f.maxMemoryBytes = parseBytes(argv[++i] ?? "");
    else if (a === "--library") f.library = true;
    else if (a === "--mem-stats") f.showMemStats = true;
    else if (a === "--cases") f.casesFile = argv[++i] ?? null;
    else if (a.startsWith("--cases=")) f.casesFile = a.slice("--cases=".length);
    else if (a === "--bench") f.harnessBench = true;
    else if (a === "--coverage") f.coverage = true;
    else if (a === "--registry") f.registry = argv[++i] ?? null;
    else if (a.startsWith("--registry=")) f.registry = a.slice("--registry=".length);
    else if (a === "--backtrace") f.backtrace = true;
    else if (a === "--interval") f.watchInterval = parseInt(argv[++i] ?? "", 10) || 0;
    else if (a === "--run") f.watchRun = true;
    else if (a === "--cert-out") f.certOut = argv[++i] ?? null;
    else if (a.startsWith("--cert-out=")) f.certOut = a.slice("--cert-out=".length);
    else if (a === "--check-cert") f.certCheck = argv[++i] ?? null;
    else if (a.startsWith("--check-cert=")) f.certCheck = a.slice("--check-cert=".length);
    else if (a === "--registry-url") f.registryUrl = argv[++i] ?? null;
    else if (a.startsWith("--registry-url=")) f.registryUrl = a.slice("--registry-url=".length);
    else if (a === "--port") { const n = parseInt(argv[++i] ?? "", 10); f.port = n >= 0 ? n : null; }
    else if (a === "--host") f.host = argv[++i] ?? null;
    else if (a === "--http") f.http = true;
    else if (a === "--ssr") f.ssr = true;
    else if (a === "--no-ssr") f.noSsr = true;
    else if (a === "--triple") f.triple = argv[++i] ?? null;
    else if (a.startsWith("--triple=")) f.triple = a.slice("--triple=".length);
    else if (a === "--runs") f.fuzzRuns = parseInt(argv[++i] ?? "", 10) || null;
    else if (a === "--seed") f.fuzzSeed = parseInt(argv[++i] ?? "", 10) || 0;
    else if (a === "--platform") f.platform = argv[++i] ?? null;
    else if (a.startsWith("--platform=")) f.platform = a.slice("--platform=".length);
    else if (a === "--image") f.image = argv[++i] ?? null;
    else if (a === "--target") f.target = argv[++i] ?? null;
    else if (a.startsWith("--target=")) f.target = a.slice("--target=".length);
    else if (a.startsWith("-") && a !== "-") { /* unknown flag: ignore */ }
    else f.files.push(a);
  }
  return f;
}

function vmOptsFromFlags(flags: Flags): { denyNet: boolean; denyFs: boolean; denyFsWrite: boolean; denyExec: boolean; maxSteps?: number; timeoutMs?: number; maxMemoryBytes?: number; backtrace?: boolean } {
  return {
    denyNet: flags.denyNet || flags.sandbox,
    denyFs: flags.denyFs,
    denyFsWrite: flags.denyFsWrite || flags.sandbox,
    denyExec: flags.denyExec || flags.sandbox,
    maxSteps: flags.maxSteps ?? undefined,
    timeoutMs: flags.timeoutMs ?? undefined,
    maxMemoryBytes: flags.maxMemoryBytes ?? undefined,
    backtrace: flags.backtrace || undefined,
  };
}

async function cmdRun(flags: Flags, files: string[]): Promise<number> {
  if (!files.length) {
    const pf = projectFiles();
    if (pf) { files = pf; const lockErr = verifyLockfile(process.cwd()); if (lockErr) { process.stderr.write(lockErr + "\n"); return 1; } }
  }
  const file = files[0];
  if (!file) { process.stderr.write("hattele run: missing file (or a hattele.toml project in this directory)\n"); return 2; }
  let res: CompileResult;
  try { res = flags.parallel ? await compileFilesParallel(files, { release: flags.release }) : compileFiles(files, { release: flags.release }); }
  catch (e: any) { process.stderr.write(`error: ${e.message}\n`); return 1; }
  printDiagnostics(res, file);
  if (!gate(res, flags, file)) return 1;
  if (flags.native) {
    if (flags.showMemStats) process.stderr.write("note: --mem-stats is VM-backend only; the JS/native backend uses the host GC (run without --native for allocator stats)\n");
    if (flags.denyNet || flags.sandbox) process.env.HATTELE_DENY_NET = "1";
    if (flags.denyFs) process.env.HATTELE_DENY_FS = "1";
    if (flags.denyFsWrite || flags.sandbox) process.env.HATTELE_DENY_FS_WRITE = "1";
    if (flags.denyExec || flags.sandbox) process.env.HATTELE_DENY_EXEC = "1";
    const transpile = await loadTranspile();
    const js = transpile(res.program, res.checker!, { sourceName: basename(file) });
    const dir = join(process.cwd(), ".hattele-native");
    mkdirSync(dir, { recursive: true });
    const file2 = join(dir, `${sha256(js)}.mjs`);
    if (!existsSync(file2)) writeFileSync(file2, js);
    pruneNativeCache(dir);
    if (flags.input) {
      const inputText = readFileSync(flags.input, "utf8");
      const r = spawnSync(runBunCmd(), ["run", file2, ...flags.args], { input: inputText, stdio: ["pipe", "inherit", "inherit"] });
      return r.status ?? 1;
    }
    return runJsFile(file2, flags.args);
  }
  const inputText = flags.input ? readFileSync(flags.input, "utf8") : undefined;
  const vm = new VM(res.bundle!, { args: flags.args, input: inputText, release: flags.release, ...vmOptsFromFlags(flags) });
  try {
    const r = vm.run();
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    if (flags.showMemStats) {
      const s = vm.memStats();
      process.stderr.write(`mem-stats: live=${s.liveBytes}B total=${s.totalAllocBytes}B peak=${s.peakLiveBytes}B allocs=${s.allocCount} arena_freed=${s.arenaFreedBytes}B pool_reuse=${s.poolReuse} pool_put=${s.poolPut}\n`);
    }
    return r.exitCode;
  } catch (e: any) {
    if (flags.showMemStats) {
      const s = vm.memStats();
      process.stderr.write(`mem-stats: live=${s.liveBytes}B total=${s.totalAllocBytes}B peak=${s.peakLiveBytes}B allocs=${s.allocCount} arena_freed=${s.arenaFreedBytes}B pool_reuse=${s.poolReuse} pool_put=${s.poolPut}\n`);
    }
    process.stdout.write(vm.stdout);
    process.stderr.write(vm.stderr);
    if (e instanceof VmTrap) {
      process.stderr.write(`error: ${e.message}\n`);
      if (e.frames?.length) for (const fr of e.frames) process.stderr.write(`  at ${fr.fn} (line ${fr.line})\n`);
      return 1;
    }
    process.stderr.write(`error: ${e?.stack ?? e}\n`);
    return 1;
  }
}

async function cmdCheck(flags: Flags, files: string[]): Promise<number> {
  if (!files.length) {
    const pf = projectFiles();
    if (pf) {
      files = pf;
      const lockErr = verifyLockfile(process.cwd());
      if (lockErr) {
        if (flags.json) console.log(JSON.stringify({ ok: false, error: lockErr }));
        else process.stderr.write(lockErr + "\n");
        return 1;
      }
    }
  }
  if (!files.length) { process.stderr.write("hattele check: missing file (or a hattele.toml project in this directory)\n"); return 2; }
  let res: CompileResult;
  try { res = flags.parallel ? await compileFilesParallel(files, { release: flags.release }) : compileFiles(files, { release: flags.release }); }
  catch (e: any) {
    if (flags.json) console.log(JSON.stringify({ ok: false, error: e.message }));
    else process.stderr.write(`error: ${e.message}\n`);
    return 1;
  }
  const file = files[0];
  const summary = obligationSummary(res.obligations);
  const failed = failedObs(res);
  const passed = res.ok && (flags.noVerify || flags.lenient || failed.length === 0) && (!flags.strict || unknownObs(res).length === 0 || flags.noVerify);
  if (flags.json) {
    console.log(JSON.stringify({
      ok: passed,
      file,
      hash: res.hash,
      diagnostics: res.diagnostics.map((d) => diagToJson(d, file)),
      compilerErrors: res.compilerErrors,
      parseError: res.parseError,
      obligations: res.obligations,
      summary,
      compileMs: res.ms,
      functions: res.bundle?.functions.map((f) => f.name) ?? [],
    }, null, 2));
  } else {
    printDiagnostics(res, file);
    for (const o of failed) process.stderr.write(`${file}:${o.line}:${o.col}: error: verification failed [${o.kind}] in \`${o.fn}\`: ${o.msg}\n`);
    if (flags.strict) for (const o of unknownObs(res)) process.stderr.write(`${file}:${o.line}:${o.col}: error: unproven obligation [${o.kind}] in \`${o.fn}\`: ${o.msg}\n`);
    if (passed) console.log(`ok — ${summary.proved} obligations proved, ${summary.failed} failed, ${summary.unknown} unknown (${res.ms.toFixed(1)} ms)`);
  }
  return passed ? 0 : 1;
}

function cmdVerify(flags: Flags, files: string[]): number {
  if (!files.length) { process.stderr.write("hattele verify: missing file\n"); return 2; }
  let res: CompileResult;
  try { res = compileFiles(files, { release: flags.release }); }
  catch (e: any) {
    process.stderr.write(`error: ${e.message}\n`);
    if (flags.certOut) {
      // Parse failure: still write a certificate, marked incomplete, bound to what was on disk.
      let text = "";
      try { text = files.map((f) => readFileSync(f, "utf8")).join("\n"); } catch { /* unreadable */ }
      try {
        const cert = buildCertificate({ sourceHash: sourceHashOf(text), obligations: [], summary: obligationSummary([]), hatteleVersion: VERSION, signKey: process.env.HATTELE_CERT_KEY || undefined, compileOk: false });
        writeFileSync(flags.certOut, JSON.stringify(cert, null, 2) + "\n");
        console.log(`wrote certificate ${flags.certOut} (incomplete, 0 obligations)`);
      } catch { /* writing is best effort here; the compile error is the reason for exit 1 */ }
    }
    return 1;
  }
  const file = files[0];
  const summary = obligationSummary(res.obligations);
  if (flags.json) {
    console.log(JSON.stringify({ ok: res.ok && summary.failed === 0, summary, obligations: res.obligations, diagnostics: res.diagnostics.map((d) => diagToJson(d, file)) }, null, 2));
  } else {
    printDiagnostics(res, file);
    const byFn = new Map<string, Obligation[]>();
    for (const o of res.obligations) {
      const arr = byFn.get(o.fn) ?? [];
      arr.push(o); byFn.set(o.fn, arr);
    }
    for (const [fnName, obs] of byFn) {
      console.log(`fn ${fnName}:`);
      for (const o of obs) console.log(`  ${o.status === "proved" ? "✓" : o.status === "failed" ? "✗" : "?"} [${o.kind}] line ${o.line}: ${o.msg}`);
    }
    console.log(`verification: ${summary.proved} proved, ${summary.failed} failed, ${summary.unknown} unknown`);
  }
  const sourceHash = sourceHashOf(res.source ?? "");
  const compileOk = res.ok && !res.parseError;
  const certKey = process.env.HATTELE_CERT_KEY || undefined;
  if (flags.certOut) {
    const cert = buildCertificate({ sourceHash, obligations: res.obligations, summary, hatteleVersion: VERSION, signKey: certKey, compileOk });
    try {
      writeFileSync(flags.certOut, JSON.stringify(cert, null, 2) + "\n");
      console.log(`wrote certificate ${flags.certOut} (${cert.complete ? "complete" : "incomplete"}, ${cert.obligations.length} obligations${cert.hmacSha256 ? ", HMAC-signed" : ""})`);
    } catch (e: any) {
      process.stderr.write(`hattele verify: cannot write certificate: ${e?.message ?? e}\n`);
      return 1;
    }
  }
  if (flags.certCheck) {
    let cert: any;
    try { cert = JSON.parse(readFileSync(flags.certCheck, "utf8").replace(/^\uFEFF/, "")); }
    catch (e: any) {
      process.stderr.write(`hattele verify: cannot read certificate ${flags.certCheck}: ${e?.message ?? e}\n`);
      return 1;
    }
    const v = verifyCertificate(cert, { sourceHash, obligations: res.obligations, summary, compileOk }, certKey);
    if (v.ok) console.log(`certificate ok: ${flags.certCheck} matches a fresh verification (${cert.obligations?.length ?? 0} obligations)`);
    else for (const p of v.problems) process.stderr.write(`certificate problem: ${p}\n`);
    if (!v.ok) return 1;
  }
  return res.ok && summary.failed === 0 ? 0 : 1;
}

function cmdFmt(flags: Flags, files: string[]): number {
  const file = files[0];
  if (!file) { process.stderr.write("hattele fmt: missing file (or '-' for stdin)\n"); return 2; }
  const source = file === "-" ? readFileSync(0, "utf8") : readFileSync(file, "utf8");
  let formatted: string;
  try {
    const lexer = new Lexer();
    const prog = parseSource(lexer.tokenize(source), lexer);
    formatted = formatProgram(prog);
  } catch (e: any) {
    process.stderr.write(`${file}:${e.line ?? 1}:${e.col ?? 1}: error: ${e.message}\n`);
    return 1;
  }
  if (flags.check) {
    // Git may check files out with CRLF on Windows; line endings are not formatting.
    if (formatted !== source.replace(/\r\n/g, "\n")) { process.stderr.write(`${file}: not formatted\n`); return 1; }
    return 0;
  }
  if (file === "-") process.stdout.write(formatted);
  else writeFileSync(file, formatted);
  return 0;
}

function findRustc(): { cmd: string; toolchainArg: string } | null {
  const tryVersion = (cmd: string, extra: string[]): boolean => {
    try {
      const r = spawnSync(cmd, [...extra, "--version"], { encoding: "utf8" });
      return !r.error && r.status === 0;
    } catch { return false; }
  };
  const candidates: string[] = [];
  if (process.env.RUSTC) candidates.push(process.env.RUSTC);
  candidates.push("rustc");
  candidates.push(join(homedir(), ".cargo", "bin", process.platform === "win32" ? "rustc.exe" : "rustc"));
  for (const cmd of candidates) {
    if (!tryVersion(cmd, [])) continue;
    if (process.platform === "win32" && tryVersion(cmd, ["+stable-x86_64-pc-windows-gnu"])) {
      return { cmd, toolchainArg: "+stable-x86_64-pc-windows-gnu" };
    }
    return { cmd, toolchainArg: "" };
  }
  return null;
}

type RustcInfo = { cmd: string; toolchainArg: string };

function rustcVersion(found: RustcInfo): string {
  try {
    const r = spawnSync(found.cmd, [...(found.toolchainArg ? [found.toolchainArg] : []), "--version"], { encoding: "utf8" });
    return String(r.stdout ?? "").trim() || "unknown";
  } catch { return "unknown"; }
}

const RLIB_CACHE_KEEP = 4;
/** Keep the prelude cache small: the current entry and the newest few others (older Hattele versions). */
function pruneRustPreludeCache(cacheRoot: string, keepKey: string): void {
  try {
    const others = readdirSync(cacheRoot, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== keepKey);
    if (others.length <= RLIB_CACHE_KEEP) return;
    const aged = others.map((e) => { let m = 0; try { m = statSync(join(cacheRoot, e.name)).mtimeMs; } catch { /* gone */ } return { name: e.name, m }; });
    aged.sort((a, b) => b.m - a.m);
    for (const e of aged.slice(RLIB_CACHE_KEEP)) {
      try { rmSync(join(cacheRoot, e.name), { recursive: true, force: true }); } catch { /* best effort */ }
    }
  } catch { /* best effort */ }
}

// Compile the Rust prelude once into a cached rlib keyed by rustc version,
// target triple, panic mode and prelude source. Later builds link against it.
function ensureRustPreludeRlib(found: RustcInfo, prelude: string, libSource: string, triple: string | null | undefined, panicAbort: boolean): string | null {
  const cacheRoot = process.env.HATTELE_AOT_CACHE || join(homedir(), ".hattele", "cache", "aot");
  const key = sha256(["v1", rustcVersion(found), triple ?? "host", panicAbort ? "abort" : "unwind", prelude].join("\n"));
  const dir = join(cacheRoot, key);
  const rlib = join(dir, "libht_prelude.rlib");
  if (existsSync(rlib)) { pruneRustPreludeCache(cacheRoot, key); return rlib; }
  try {
    mkdirSync(dir, { recursive: true });
    const srcFile = join(dir, "ht_prelude.rs");
    const tmpRlib = join(dir, `libht_prelude-${process.pid}-${Date.now()}.rlib`);
    writeFileSync(srcFile, libSource);
    const args = [
      ...(found.toolchainArg ? [found.toolchainArg] : []),
      "--edition", "2021", "--crate-type", "rlib", "--crate-name", "ht_prelude",
      "-O", "-C", "opt-level=2", "-C", "codegen-units=1", "-C", "strip=debuginfo",
      ...(panicAbort ? ["-C", "panic=abort"] : []),
      ...(triple ? ["--target", triple] : []),
      srcFile, "-o", tmpRlib,
    ];
    const r = spawnSync(found.cmd, args, { stdio: "inherit" });
    if (r.status !== 0 || !existsSync(tmpRlib)) {
      try { rmSync(tmpRlib, { force: true }); } catch { /* best effort */ }
      return null;
    }
    try { renameSync(tmpRlib, rlib); } catch { try { rmSync(tmpRlib, { force: true }); } catch { /* another build won */ } }
    if (!existsSync(rlib)) return null;
    pruneRustPreludeCache(cacheRoot, key);
    return rlib;
  } catch { return null; }
}

function needsUnwind(rsSource: string): boolean {
  return rsSource.slice(rsSource.indexOf("// __HT_PRELUDE_END__")).includes("__serve(");
}

async function buildAotBinary(rsSource: string, out: string, hash: string, triple?: string | null): Promise<number> {
  const tmpDir = join(process.cwd(), ".hattele-build");
  mkdirSync(tmpDir, { recursive: true });
  const rsFile = join(tmpDir, `aot-${hash}.rs`);
  writeFileSync(rsFile, rsSource);
  const found = findRustc();
  if (!found) {
    process.stderr.write("error: AOT compile requires rustc on PATH (install Rust via https://rustup.rs) or use --target rust to emit source only\n");
    return 1;
  }
  const { splitRustPrelude, rustPreludeLibrarySource, rustProgramSource } = await import("./rust-transpiler.ts");
  const split = process.env.HATTELE_NO_CACHE ? null : splitRustPrelude(rsSource);
  // A server must survive a failing request, which takes unwinding; the rest gets smaller code.
  const abort = !needsUnwind(rsSource);
  const common = [
    "--edition", "2021", "-O", "-C", "opt-level=2", "-C", "codegen-units=1", "-C", "strip=symbols",
    `--remap-path-prefix=${tmpDir}=.`, ...(triple ? ["--target", triple] : []),
  ];
  if (split) {
    // Fast path: link the program against the cached prelude rlib (no LTO).
    const mainFile = join(tmpDir, `aot-${hash}-main.rs`);
    writeFileSync(mainFile, rustProgramSource(split.program));
    const libSource = rustPreludeLibrarySource(split.prelude);
    for (const panicAbort of abort ? [true, false] : [false]) {
      const rlib = ensureRustPreludeRlib(found, split.prelude, libSource, triple, panicAbort);
      if (!rlib) continue;
      const args = [
        ...(found.toolchainArg ? [found.toolchainArg] : []), ...common,
        ...(panicAbort ? ["-C", "panic=abort"] : []),
        "--extern", `ht_prelude=${rlib}`, mainFile, "-o", out,
      ];
      const r = spawnSync(found.cmd, args, { stdio: "inherit" });
      if (r.status === 0) return 0;
    }
    // Fast path failed (prelude compile or program link): fall through to a
    // full single-file compile, which is always available as a fallback.
  }
  const baseArgs = [
    ...(found.toolchainArg ? [found.toolchainArg] : []), "--edition", "2021", "-O", "-C", "opt-level=2",
    "-C", "lto=fat", "-C", "codegen-units=1", "-C", "strip=symbols",
    `--remap-path-prefix=${tmpDir}=.`, ...(triple ? ["--target", triple] : []),
  ];
  let r = spawnSync(found.cmd, [...baseArgs, ...(abort ? ["-C", "panic=abort"] : []), rsFile, "-o", out], { stdio: "inherit" });
  if (r.status !== 0) {
    r = spawnSync(found.cmd, [...baseArgs, rsFile, "-o", out], { stdio: "inherit" });
  }
  return r.status ?? 1;
}

function htmlEscCli(s: string): string {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function webContentType(path: string): string {
  const ext = extname(path).toLowerCase();
  const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".json": "application/json",
    ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
    ".webp": "image/webp", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".woff2": "font/woff2",
  };
  return types[ext] ?? "application/octet-stream";
}
function webHtmlShell(title: string, ssrHtml: string, scripts: string): string {
  return `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${htmlEscCli(title)}</title>\n</head>\n<body>\n<div id="app">${ssrHtml}</div>\n${scripts}\n</body>\n</html>\n`;
}
function makeSsrServerSource(title: string): string {
  const head = `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${htmlEscCli(title)}</title>\n</head>\n<body>\n<div id="app">`;
  const tail = `</div>\n<script type="module" src="/app.mjs"></script>\n</body>\n</html>\n`;
  return [
    "// Generated by hattele build --target web --ssr: Bun SSR server for this Hattele app.",
    'import { existsSync, readFileSync, statSync } from "node:fs";',
    'import { dirname, extname, join, resolve, sep } from "node:path";',
    'import { fileURLToPath, pathToFileURL } from "node:url";',
    "const here = dirname(fileURLToPath(import.meta.url));",
    "const args = process.argv.slice(2);",
    'function flag(name, def) { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : def; }',
    'const port = Number(flag("--port", process.env.PORT || "3000"));',
    'const host = flag("--host", "127.0.0.1");',
    'const HEAD = ' + JSON.stringify(head) + ';',
    'const TAIL = ' + JSON.stringify(tail) + ';',
    'const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".woff2": "font/woff2" };',
    'await import(pathToFileURL(join(here, "app.mjs")).href + "?v=" + Date.now());',
    "const server = Bun.serve({",
    "  hostname: host, port,",
    "  async fetch(req) {",
    "    const url = new URL(req.url);",
    "    const pathname = url.pathname;",
    '    if (pathname === "/app.mjs") {',
    '      return new Response(readFileSync(join(here, "app.mjs"), "utf8"), { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" } });',
    "    }",
    '    if (pathname !== "/" && pathname !== "/index.html") {',
    '      if (pathname === "/favicon.ico") return new Response(null, { status: 204 });',
    "      let rel = pathname;",
    "      try { rel = decodeURIComponent(rel); } catch (e) {}",
    '      rel = rel.split("/").filter(function (s) { return s.length > 0; }).join("/");',
    "      const base = resolve(here);",
    "      const cand = resolve(here, rel);",
    "      const inside = cand === base || cand.startsWith(base + sep);",
    '      const blocked = cand.endsWith("server.mjs") || cand.endsWith("index.html") || cand.endsWith(".ht");',
    "      if (inside && !blocked && existsSync(cand)) {",
    "        try {",
    "          if (statSync(cand).isFile()) return new Response(readFileSync(cand), { headers: { \"content-type\": TYPES[extname(cand).toLowerCase()] || \"application/octet-stream\" } });",
    "        } catch (e) {}",
    "      }",
    "    }",
    '    let ssr = "";',
    "    try {",
    '      if (typeof globalThis.__hatteleSsrRender === "function") ssr = globalThis.__hatteleSsrRender(pathname + url.search);',
    '    } catch (e) { console.error("SSR error:", e); }',
    '    return new Response(HEAD + ssr + TAIL, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });',
    "  },",
    "});",
    'console.log("hattele ssr server listening on http://" + host + ":" + server.port);',
    "",
  ].join("\n");
}
async function cmdDev(flags: Flags, files: string[]): Promise<number> {
  const file = files[0];
  if (!file) { process.stderr.write("hattele dev: missing file\n"); return 2; }
  const BunGlobal = (globalThis as any).Bun;
  if (!BunGlobal || typeof BunGlobal.serve !== "function") {
    process.stderr.write("hattele dev needs the Bun runtime (run with: bun run src/cli.ts dev <file.ht>)\n");
    return 1;
  }
  const target = resolve(file);
  if (!existsSync(target)) { process.stderr.write(`hattele dev: file not found: ${file}\n`); return 1; }
  const appDir = dirname(target);
  const title = basename(file).replace(/\.ht$/, "");
  const buildDir = join(process.cwd(), ".hattele-build");
  mkdirSync(buildDir, { recursive: true });
  const port = flags.port ?? 3000;
  const host = flags.host ?? "127.0.0.1";
  const useSSR = !flags.noSsr;
  let version = 0;
  let modulePath = "";
  const clients = new Set<any>();
  const encoder = new TextEncoder();
  const sendEvent = (event: string, data: string) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(String(data))}\n\n`;
    for (const c of Array.from(clients)) {
      try { c.enqueue(encoder.encode(payload)); } catch { clients.delete(c); }
    }
  };
  const compileAndLoad = async (isReload: boolean): Promise<boolean> => {
    let res: CompileResult;
    try { res = compileFiles([target], { release: flags.release }); }
    catch (e: any) {
      const msg = String(e?.message ?? e);
      process.stderr.write(`[hattele dev] compile error: ${msg}\n`);
      if (isReload) sendEvent("compile-error", msg);
      return false;
    }
    if (!res.ok || !res.program || !res.checker) {
      const msg = [...res.diagnostics.map((d) => `${d.line}:${d.col}: ${d.msg}`), ...res.compilerErrors.map((e) => `${e.line}:${e.col}: ${e.msg}`)].join("\n") || "compile failed";
      if (isReload) { process.stderr.write(`[hattele dev] compile error:\n${msg}\n`); sendEvent("compile-error", msg); }
      else printDiagnostics(res, file);
      return false;
    }
    const transpile = await loadTranspile();
    const js = transpile(res.program, res.checker, { sourceName: basename(file) });
    version++;
    modulePath = join(buildDir, `dev-${process.pid}-${version}.mjs`);
    writeFileSync(modulePath, js);
    try {
      try { delete (globalThis as any).__hatteleSSRRoot; } catch { /* ignore */ }
      await import(pathToFileURL(modulePath).href + `?v=${version}`);
    } catch (e: any) {
      const msg = "app init error: " + String(e?.stack ?? e?.message ?? e);
      process.stderr.write(`[hattele dev] ${msg}\n`);
      if (isReload) sendEvent("compile-error", msg);
      return false;
    }
    if (isReload) {
      process.stderr.write(`[hattele dev] rebuilt (${res.hash}); reloading clients\n`);
      sendEvent("reload", String(version));
    }
    return true;
  };
  const ok = await compileAndLoad(false);
  if (!ok) return 1;
  const reloadScript = "<script>(function(){try{var es=new EventSource(\"/__hattele/reload\");es.addEventListener(\"reload\",function(){location.reload();});es.addEventListener(\"compile-error\",function(ev){try{var d=JSON.parse(ev.data);var p=document.getElementById(\"ht-dev-error\");if(!p){p=document.createElement(\"pre\");p.id=\"ht-dev-error\";p.style.cssText=\"position:fixed;left:0;right:0;bottom:0;margin:0;padding:12px;background:#220d0d;color:#ffb4b4;font:12px monospace;z-index:99999;white-space:pre-wrap;\";document.body.appendChild(p);}p.textContent=d;}catch(e){}});}catch(e){}})();</script>";
  const server = BunGlobal.serve({
    hostname: host, port,
    async fetch(req: any) {
      const url = new URL(req.url);
      const pathname = url.pathname;
      if (pathname === "/__hattele/reload") {
        let ctrl: any = null;
        const stream = new ReadableStream({
          start(controller: any) {
            ctrl = controller;
            clients.add(controller);
            try { controller.enqueue(encoder.encode(": connected\n\n")); } catch { /* ignore */ }
          },
          cancel() { if (ctrl) clients.delete(ctrl); },
        });
        try { req.signal?.addEventListener?.("abort", () => { if (ctrl) clients.delete(ctrl); }); } catch { /* ignore */ }
        return new Response(stream as any, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "connection": "keep-alive" } });
      }
      if (pathname === "/__hattele/app.mjs") {
        const js = existsSync(modulePath) ? readFileSync(modulePath, "utf8") : "";
        return new Response(js, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" } });
      }
      if (pathname !== "/" && pathname !== "/index.html") {
        if (pathname === "/favicon.ico") return new Response(null, { status: 204 });
        let rel = pathname;
        try { rel = decodeURIComponent(rel); } catch { /* ignore */ }
        rel = rel.split("/").filter((x) => x.length > 0).join("/");
        const base = resolve(appDir);
        const cand = resolve(appDir, rel);
        const inside = cand === base || cand.startsWith(base + sep);
        if (inside && existsSync(cand)) {
          try {
            if (statSync(cand).isFile() && extname(cand).toLowerCase() !== ".ht") {
              return new Response(readFileSync(cand), { headers: { "content-type": webContentType(cand), "cache-control": "no-store" } });
            }
          } catch { /* ignore */ }
        }
      }
      let ssr = "";
      if (useSSR) {
        try {
          const fn = (globalThis as any).__hatteleSsrRender;
          if (typeof fn === "function") ssr = fn(pathname + url.search);
        } catch (e: any) {
          ssr = `<pre class="ht-error" style="color:#b00020;white-space:pre-wrap">SSR error: ${htmlEscCli(String(e?.stack ?? e?.message ?? e))}</pre>`;
          process.stderr.write(`[hattele dev] SSR error: ${String(e?.stack ?? e?.message ?? e)}\n`);
        }
      }
      const scripts = `<script type="module" src="/__hattele/app.mjs"></script>\n${reloadScript}`;
      return new Response(webHtmlShell(title, ssr, scripts), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    },
  });
  console.log(`hattele dev: http://${host}:${server.port} (SSR ${useSSR ? "on" : "off"}, live reload on; watching ${file})`);
  let timer: any = null;
  try {
    watch(target, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { void compileAndLoad(true); }, 120);
    });
  } catch (e: any) {
    process.stderr.write(`[hattele dev] warning: file watch failed (${e?.message ?? e}); reload manually\n`);
  }
  return await new Promise<number>(() => { /* runs until killed */ });
}

async function cmdBuild(flags: Flags, files: string[]): Promise<number> {
  const file = files[0];
  if (!file) { process.stderr.write("hattele build: missing file\n"); return 2; }
  let res: CompileResult;
  try { res = compileFiles([file], { release: flags.release }); }
  catch (e: any) { process.stderr.write(`error: ${e.message}\n`); return 1; }
  printDiagnostics(res, file);
  if (!gate(res, flags, file)) return 1;
  const bundle = res.bundle!;
  if (flags.target === "web") {
    const transpile = await loadTranspile();
    const js = transpile(res.program, res.checker!, { sourceName: basename(file) });
    const title = basename(file).replace(/\.ht$/, "");
    const htmlShell = (scriptTag: string) => webHtmlShell(title, "", scriptTag);
    const out = flags.out ?? (flags.ssr ? file.replace(/\.ht$/, "") : file.replace(/\.ht$/, ".html"));
    if (flags.ssr) {
      if (/\.html?$/i.test(out)) {
        process.stderr.write("hattele build: --target web --ssr needs an output directory (for example -o dist)\n");
        return 1;
      }
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "app.mjs"), js);
      writeFileSync(join(out, "index.html"), htmlShell('<script src="./app.mjs" type="module"></script>'));
      if (flags.aot) {
        const { transpileRust } = await import("./rust-transpiler.ts");
        const rs = transpileRust(res.program, res.checker!, { ssrServe: { title, port: 3000 } });
        const exe = join(out, process.platform === "win32" ? "server.exe" : "server");
        const code = await buildAotBinary(rs, exe, res.hash + "-ssr");
        if (code !== 0) return 1;
        console.log(`built ${out}/app.mjs + index.html + ${basename(exe)} (SSR web app, AOT server, ${res.hash})`);
        return 0;
      }
      writeFileSync(join(out, "server.mjs"), makeSsrServerSource(title));
      console.log(`built ${out}/app.mjs + index.html + server.mjs (SSR web app, ${res.hash})`);
      return 0;
    }
    if (/\.html?$/i.test(out)) {
      const inlineScript = "<script type=\"module\">\n" + js.replace(/<\/script/gi, "<\\/script") + "\n</script>";
      writeFileSync(out, htmlShell(inlineScript));
      console.log(`built ${out} (web app, self-contained, ${res.hash})`);
    } else {
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "app.mjs"), js);
      writeFileSync(join(out, "index.html"), htmlShell('<script src="./app.mjs" type="module"></script>'));
      console.log(`built ${out}/index.html + app.mjs (web app, ${res.hash})`);
    }
    return 0;
  }
  if (flags.target === "browser") {
    const out = flags.out ?? file.replace(/\.ht$/, ".mjs");
    const transpile = await loadTranspile();
    writeFileSync(out, transpile(res.program, res.checker!, { sourceName: basename(file), library: true }));
    console.log(`built ${out} (browser-ready JS module, ${res.hash})`);
    return 0;
  }
  if (flags.target === "js") {
    const out = flags.out ?? file.replace(/\.ht$/, ".mjs");
    const transpile = await loadTranspile();
    writeFileSync(out, transpile(res.program, res.checker!, { sourceName: basename(file), library: flags.library }));
    console.log(`built ${out} (native JS backend, ${res.hash})`);
    return 0;
  }
  if (flags.target === "wasm") {
    const { transpileRust } = await import("./rust-transpiler.ts");
    const rs = transpileRust(res.program, res.checker!);
    const out = flags.out ?? file.replace(/\.ht$/, ".wasm");
    const code = await buildAotBinary(rs, out, res.hash, "wasm32-wasip1");
    if (code === 0) console.log(`built ${out} (WebAssembly WASI binary, ${res.hash})`);
    return code;
  }
  if (flags.target === "rust" || flags.aot) {
    const { transpileRust } = await import("./rust-transpiler.ts");
    const rs = transpileRust(res.program, res.checker!);
    if (flags.target === "rust" && !flags.aot) {
      const out = flags.out ?? file.replace(/\.ht$/, ".rs");
      writeFileSync(out, rs);
      console.log(`built ${out} (Rust AOT source, ${res.hash})`);
      return 0;
    }
    const out = flags.out ?? file.replace(/\.ht$/, process.platform === "win32" ? ".exe" : "");
    return buildAotBinary(rs, out, res.hash, flags.triple);
  }
  if (flags.exe) {
    const out = flags.out ?? file.replace(/\.ht$/, ".exe");
    const tmpDir = join(process.cwd(), ".hattele-build");
    mkdirSync(tmpDir, { recursive: true });
    const launcher = join(tmpDir, `launcher-${res.hash}.mjs`);
    const transpile = await loadTranspile();
    writeFileSync(launcher, transpile(res.program, res.checker!, { sourceName: basename(file) }));
    const bun = findBun();
    const r = spawnSync(bun, ["build", launcher, "--compile", "--outfile", out], { stdio: "inherit" });
    return r.status ?? 1;
  }
  const out = flags.out ?? file.replace(/\.ht$/, ".htb");
  writeFileSync(out, serializeBundle(bundle));
  console.log(`built ${out} (${res.hash})`);
  return 0;
}

function cmdDisasm(flags: Flags, files: string[]): number {
  const file = files[0];
  if (!file) { process.stderr.write("hattele disasm: missing file\n"); return 2; }
  let res: CompileResult;
  try { res = compileFiles([file], { release: flags.release }); }
  catch (e: any) { process.stderr.write(`error: ${e.message}\n`); return 1; }
  printDiagnostics(res, file);
  if (!res.bundle) return 1;
  const compiler = new Compiler(res.program, res.checker!, { release: flags.release });
  void compiler;
  // disassemble from the bundle by reconstructing a Compiler-shaped view:
  // bundle functions already carry code/consts, and Compiler.disassemble reads them.
  const fake: any = Object.create(Compiler.prototype);
  fake.functions = res.bundle.functions;
  console.log(Compiler.prototype.disassemble.call(fake));
  return 0;
}

async function cmdRepl(): Promise<number> {
  const { createInterface } = await import("node:readline");
  const { ReplSession } = await import("./repl.ts");
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "hattele> " });
  const session = new ReplSession();
  console.log("Hattele REPL — type Hattele statements or items. `.exit` to quit. (state is replayed from history)");
  for await (const rawLine of rl) {
    const trimmed = rawLine.trim();
    if (!session.pending && (trimmed === ".exit" || trimmed === ".quit")) break;
    const r = session.evalLine(rawLine);
    if (r.stdout) process.stdout.write(r.stdout);
    for (const d of r.diagnostics) console.log(d);
    if (r.pending) process.stdout.write("... ");
    rl.prompt();
  }
  return 0;
}

class SyncLineReader {
  private buf: Buffer = Buffer.alloc(0);
  readLine(): string | null {
    while (true) {
      const idx = this.buf.indexOf("\n");
      if (idx >= 0) {
        const line = this.buf.subarray(0, idx).toString("utf8").replace(/\r$/, "");
        this.buf = this.buf.subarray(idx + 1);
        return line;
      }
      const chunk = Buffer.alloc(4096);
      let n = 0;
      try { n = readSync(0, chunk, 0, 4096, null); } catch { return null; }
      if (n === 0) {
        if (this.buf.length) { const rest = this.buf.toString("utf8"); this.buf = Buffer.alloc(0); return rest; }
        return null;
      }
      this.buf = Buffer.concat([this.buf, chunk.subarray(0, n)]);
    }
  }
}

async function cmdDebug(flags: Flags, files: string[]): Promise<number> {
  if (!files.length) {
    const pf = projectFiles();
    if (pf) files = pf;
  }
  if (!files.length) { process.stderr.write("hattele debug: missing file\n"); return 2; }
  let res: CompileResult;
  try { res = compileFiles(files, { release: flags.release }); }
  catch (e: any) { process.stderr.write(`error: ${e.message}\n`); return 1; }
  printDiagnostics(res, files[0]);
  if (!res.ok || !res.bundle) return 1;
  const breakpoints = new Set<number>();
  let stepOnce = false;
  let first = true;
  let quit = false;
  const reader = new SyncLineReader();
  const help = "commands: break <line> | continue | step | print | locals | quit";
  const onStep = (info: { fn: string; line: number; frame: any }) => {
    const atBreak = breakpoints.has(info.line);
    const stepping = stepOnce;
    if (!first && !atBreak && !stepping) return;
    first = false;
    stepOnce = false;
    while (true) {
      process.stdout.write(`(hattele) ${info.fn}:${info.line}> `);
      const raw = reader.readLine();
      if (raw === null) { breakpoints.clear(); return; }
      const parts = raw.trim().split(/\s+/).filter(Boolean);
      const cmd = parts[0] ?? "";
      if (cmd === "break" || cmd === "b") {
        const n = parseInt(parts[1] ?? "", 10);
        if (Number.isInteger(n)) breakpoints.add(n);
        continue;
      }
      if (cmd === "continue" || cmd === "c") return;
      if (cmd === "step" || cmd === "s") { stepOnce = true; return; }
      if (cmd === "print" || cmd === "p" || cmd === "locals" || cmd === "l") {
        const names: string[] = info.frame?.fn?.params ?? [];
        const locals: any[] = info.frame?.locals ?? [];
        if (!locals.length) process.stdout.write("  (no locals)\n");
        locals.forEach((v: any, i: number) => {
          const nm = names[i] ?? `#${i}`;
          process.stdout.write(`  ${nm} = ${toDisplay(v)}\n`);
        });
        continue;
      }
      if (cmd === "quit" || cmd === "q") { quit = true; throw new Error("__debug_quit"); }
      if (cmd === "help" || cmd === "h") { process.stdout.write(help + "\n"); continue; }
      if (cmd === "") continue;
      process.stdout.write(help + "\n");
    }
  };
  const vm = new VM(res.bundle, { args: flags.args, ...vmOptsFromFlags(flags), onStep });
  try {
    const r = vm.run();
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    return quit ? 0 : r.exitCode;
  } catch (e: any) {
    process.stdout.write(vm.stdout);
    if (e?.message === "__debug_quit") return 0;
    if (e instanceof VmTrap) {
      process.stderr.write(`error: ${e.message}\n`);
      if (e.frames?.length) for (const fr of e.frames) process.stderr.write(`  at ${fr.fn} (line ${fr.line})\n`);
      return 1;
    }
    process.stderr.write(`error: ${e?.stack ?? e}\n`);
    return 1;
  }
}
async function cmdServe(): Promise<number> {
  const cache = new Map<string, CompileResult>();
  const verifyCache = new Map<string, Obligation[]>();
  const replSessions = new Map<string, any>();
  let replCounter = 0;
  const getSource = (params: any): string => {
    if (typeof params?.source === "string") return params.source;
    if (typeof params?.path === "string") return readFileSync(params.path, "utf8");
    throw new Error("expected params.source or params.path");
  };
  const compileCached = (source: string, release: boolean) => {
    const key = sha256(source + (release ? ":r" : ":d"));
    const hit = cache.get(key);
    if (hit) return { res: hit, cached: true };
    const res = compileSource(source, { release, verifyCache });
    cache.set(key, res);
    return { res, cached: false };
  };
  const respond = (id: any, ok: boolean, payload: any) => {
    process.stdout.write(JSON.stringify({ id, ok, ...payload }) + "\n");
  };
  const rl = (await import("node:readline")).createInterface({ input: process.stdin, terminal: false });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let req: any;
    try { req = JSON.parse(line); } catch { respond(null, false, { error: "invalid JSON" }); continue; }
    const { id, method, params } = req;
    const t0 = performance.now();
    try {
      switch (method) {
        case "ping":
          respond(id, true, { result: { version: VERSION, pid: process.pid, methods: ["compile", "run", "check", "verify", "format", "disasm", "symbols", "harness", "repl_eval"] } });
          break;
        case "compile": case "check": case "verify": {
          const release = !!params?.release;
          const source = getSource(params ?? {});
          const { res, cached } = compileCached(source, release);
          const summary = obligationSummary(res.obligations);
          respond(id, true, {
            result: {
              ok: res.ok && summary.failed === 0,
              hash: res.hash,
              cached,
              timingMs: cached ? 0.0 : res.ms,
              diagnostics: res.diagnostics.map((d) => ({ line: d.line, column: d.col, severity: d.level, message: d.msg, code: d.code })),
              compilerErrors: res.compilerErrors,
              parseError: res.parseError,
              obligations: res.obligations,
              summary,
              functions: res.bundle?.functions.map((f) => ({ name: f.name, params: f.params.length, locals: f.locals })) ?? [],
              bundleBytes: res.bundle ? serializeBundle(res.bundle).length : 0,
              wallMs: performance.now() - t0,
            },
          });
          break;
        }
        case "run": {
          const release = !!params?.release;
          const source = getSource(params ?? {});
          const { res, cached } = compileCached(source, release);
          if (!res.ok || !res.bundle) {
            respond(id, true, { result: { ok: false, cached, diagnostics: res.diagnostics, parseError: res.parseError, compilerErrors: res.compilerErrors } });
            break;
          }
          const failed = res.obligations.filter((o) => o.status === "failed");
          if (failed.length && !params?.lenient) {
            respond(id, true, { result: { ok: false, cached, error: "verification failed", obligations: failed } });
            break;
          }
          const vm = new VM(res.bundle, { args: params?.args ?? [], input: params?.input ?? "", release, denyNet: !!(params?.sandbox || params?.denyNet), denyFs: !!params?.denyFs, denyFsWrite: !!(params?.sandbox || params?.denyFsWrite), denyExec: !!(params?.sandbox || params?.denyExec), maxSteps: typeof params?.maxSteps === "number" ? params.maxSteps : undefined, timeoutMs: typeof params?.timeoutMs === "number" ? params.timeoutMs : undefined, maxMemoryBytes: typeof params?.maxMemoryBytes === "number" ? params.maxMemoryBytes : undefined });
          try {
            const r = vm.run();
            respond(id, true, { result: { ok: r.exitCode === 0, stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, cached, wallMs: performance.now() - t0 } });
          } catch (e: any) {
            respond(id, true, { result: { ok: false, stdout: vm.stdout, stderr: vm.stderr, error: String(e?.message ?? e), cached } });
          }
          break;
        }
        case "format": {
          const source = getSource(params ?? {});
          const lexer = new Lexer();
          const prog = parseSource(lexer.tokenize(source), lexer);
          respond(id, true, { result: { formatted: formatProgram(prog) } });
          break;
        }
        case "disasm": {
          const source = getSource(params ?? {});
          const { res } = compileCached(source, false);
          if (!res.bundle) { respond(id, true, { result: { ok: false, error: "compile failed" } }); break; }
          const fake: any = Object.create(Compiler.prototype);
          fake.functions = res.bundle.functions;
          respond(id, true, { result: { disassembly: Compiler.prototype.disassemble.call(fake) } });
          break;
        }
        case "symbols": {
          const source = getSource(params ?? {});
          const { res } = compileCached(source, false);
          const prog = res.program;
          respond(id, true, {
            result: {
              functions: (prog?.items ?? []).filter((i: any) => i.k === "fn").map((i: any) => i.name),
              structs: (prog?.items ?? []).filter((i: any) => i.k === "struct").map((i: any) => i.name),
              enums: (prog?.items ?? []).filter((i: any) => i.k === "enum").map((i: any) => i.name),
              consts: (prog?.items ?? []).filter((i: any) => i.k === "const").map((i: any) => i.name),
            },
          });
          break;
        }
        case "harness": {
          const release = !!params?.release;
          const source = getSource(params ?? {});
          const { res, cached } = compileCached(source, release);
          const { report } = await runHarnessReport({
            source, precompiled: res, release,
            cases: params?.cases !== undefined ? validateCases(params.cases) : undefined,
            input: typeof params?.input === "string" ? params.input : undefined,
            args: params?.args !== undefined ? validateArgs(params.args) : undefined,
            native: !!params?.native, bench: !!params?.bench,
            strict: !!params?.strict, lenient: !!params?.lenient,
            timeoutMs: typeof params?.timeoutMs === "number" ? params.timeoutMs : undefined,
            maxSteps: typeof params?.maxSteps === "number" ? params.maxSteps : undefined,
            maxMemoryBytes: typeof params?.maxMemoryBytes === "number" ? params.maxMemoryBytes : undefined,
          });
          respond(id, true, { result: { ...report, cached } });
          break;
        }
        case "repl_eval": {
          const { ReplSession } = await import("./repl.ts");
          const sid = typeof params?.session === "string" ? params.session : `repl-${++replCounter}`;
          if (!replSessions.has(sid)) replSessions.set(sid, new ReplSession());
          const sess = replSessions.get(sid);
          const r = sess.evalLine(String(params?.line ?? ""));
          respond(id, true, { result: { session: sid, stdout: r.stdout, diagnostics: r.diagnostics, pending: r.pending } });
          break;
        }
        default:
          respond(id, false, { error: `unknown method ${method}` });
      }
    } catch (e: any) {
      respond(id, false, { error: String(e?.message ?? e) });
    }
  }
  return 0;
}

// ---- MCP server (Model Context Protocol over stdio) ----
// Works with Claude Code/Desktop, Cursor, VS Code (Copilot agents), and any
// MCP client: `hattele mcp` (see .mcp.json / .cursor/mcp.json / .vscode/mcp.json).
const MCP_TIMEOUT_MS = 30_000; // a program that never ends must not hang the server
const MCP_MEMORY_BYTES = 512 * 1024 * 1024;
const MCP_TOOLS: any[] = [
  { name: "hattele_check", description: "Parse, type-check and verify Hattele source. Returns JSON {ok, hash, cached, diagnostics, obligations, summary, compileMs}. Fix every failed obligation before running.", inputSchema: { type: "object", properties: { source: { type: "string", description: "Hattele source code" }, path: { type: "string", description: "Path to a .ht file (alternative to source)" }, release: { type: "boolean" } } } },
  { name: "hattele_run", description: "Compile and run a Hattele program on the VM backend. Returns JSON {stdout, stderr, exitCode, diagnostics}. Input lines are fed via `input`; program args via `args`.", inputSchema: { type: "object", properties: { source: { type: "string" }, path: { type: "string" }, args: { type: "array", items: { type: "string" } }, input: { type: "string" }, release: { type: "boolean" }, lenient: { type: "boolean" }, sandbox: { type: "boolean", description: "Block network, processes and file writes" }, timeoutMs: { type: "integer", description: "Default 30000" }, maxSteps: { type: "integer" } } } },
  { name: "hattele_verify", description: "Run only the mathematical verifier: returns every proof obligation (overflow, division, indexing, ensures, termination, ghost invariants) with status proved/failed/unknown.", inputSchema: { type: "object", properties: { source: { type: "string" }, path: { type: "string" } } } },
  { name: "hattele_format", description: "Format Hattele source canonically (idempotent).", inputSchema: { type: "object", properties: { source: { type: "string" }, path: { type: "string" } } } },
  { name: "hattele_disasm", description: "Disassemble a Hattele program to bytecode listings.", inputSchema: { type: "object", properties: { source: { type: "string" }, path: { type: "string" } } } },
  { name: "hattele_symbols", description: "List top-level functions, structs, enums and consts in Hattele source.", inputSchema: { type: "object", properties: { source: { type: "string" }, path: { type: "string" } } } },
  { name: "hattele_repl", description: "Evaluate one line in a persistent Hattele REPL session (state replays from session history). Pass session id to continue a session.", inputSchema: { type: "object", properties: { line: { type: "string" }, session: { type: "string" } }, required: ["line"] } },
  { name: "hattele_harness", description: "Run the full Hattele Harness evaluation loop and return one structured verdict: compile (diagnostics + fixable count) -> verify (obligations proved/failed/unknown) -> smart-memory report -> sandboxed VM run (single input or case-based: cases=[{name?,input?,args?,expectedStdout?,expectedExitCode?}]) -> optional native-backend parity (--native) and compile bench (--bench). Returns {ok, verdict, failures, hash, durationMs, limits{timeoutMs,maxSteps,maxMemoryBytes}, stages{compile,verify,mem,run,cases,parity,bench}}. Use this as the single submit-and-check step in an agent loop: fix failures by stage/code and resubmit.", inputSchema: { type: "object", properties: { source: { type: "string" }, path: { type: "string" }, cases: { type: "array", items: { type: "object", properties: { name: { type: "string" }, input: { type: "string" }, args: { type: "array", items: { type: "string" } }, expectedStdout: { type: "string" }, expectedExitCode: { type: "integer" } } } }, input: { type: "string" }, args: { type: "array", items: { type: "string" } }, native: { type: "boolean" }, bench: { type: "boolean" }, strict: { type: "boolean" }, lenient: { type: "boolean" }, release: { type: "boolean" }, timeoutMs: { type: "integer" }, maxSteps: { type: "integer" }, maxMemoryBytes: { type: "integer" } } } },
];

// Only running a program can have effects; everything else just reads its input.
for (const t of MCP_TOOLS) {
  const runs = t.name === "hattele_run" || t.name === "hattele_repl";
  t.title = "Hattele " + t.name.slice("hattele_".length);
  t.annotations = { title: t.title, readOnlyHint: !runs, destructiveHint: runs, idempotentHint: !runs, openWorldHint: runs };
}

const MCP_RESOURCES = [
  { uri: "hattele://schema", name: "Hattele language schema", description: "Machine-readable language schema: commands, builtins, types, effects, diagnostic codes (same as `hattele schema`).", mimeType: "application/json" },
  { uri: "hattele://spec", name: "Hattele specification", description: "Full language specification (docs/SPEC.md).", mimeType: "text/markdown" },
  { uri: "hattele://examples", name: "Hattele examples index", description: "List of runnable example programs shipped with Hattele.", mimeType: "text/plain" },
  { uri: "hattele://version", name: "Hattele version", description: "CLI version string.", mimeType: "text/plain" },
];
const MCP_PROMPTS = [
  {
    name: "hattele-verified-fn",
    description: "Write a Hattele function with contracts that the verifier discharges.",
    arguments: [
      { name: "signature", description: "Desired fn signature, e.g. fn clamp_pct(x: i64) -> i64", required: true },
      { name: "contracts", description: "Desired requires/ensures bounds, or 'auto' to infer safe ones", required: false },
    ],
  },
  {
    name: "hattele-webapp",
    description: "Scaffold a Hattele full-stack web app (serve + SQLite + JSON API).",
    arguments: [
      { name: "routes", description: "Routes and behavior, e.g. POST /items creates a row, GET /items lists them", required: true },
    ],
  },
  {
    name: "hattele-fix-failures",
    description: "Fix Hattele harness failures stage by stage.",
    arguments: [
      { name: "diagnostics", description: "The harness JSON verdict or check --json output to fix", required: true },
    ],
  },
];
function repoPath(rel: string): string {
  // Repo-relative file lookup: works from source (`bun run src/cli.ts`), from a
  // compiled exe whose cwd is the project, and next to the executable.
  const cands: string[] = [];
  try {
    const p = decodeURIComponent(new URL("../" + rel, import.meta.url).pathname);
    cands.push(p.replace(/^\/([A-Za-z]:)/, "$1"));
  } catch { /* not a file URL */ }
  cands.push(join(process.cwd(), rel));
  try { cands.push(join(dirname(process.execPath), rel)); } catch { /* ignore */ }
  for (const c of cands) if (existsSync(c)) return c;
  return cands[0] ?? join(process.cwd(), rel);
}
function mcpResourceRead(uri: string): { uri: string; mimeType: string; text: string } {
  switch (uri) {
    case "hattele://schema":
      return { uri, mimeType: "application/json", text: JSON.stringify(buildSchema(), null, 2) };
    case "hattele://spec": {
      let text: string;
      try { text = readFileSync(repoPath("docs/SPEC.md"), "utf8"); }
      catch { throw Object.assign(new Error("resource not available: docs/SPEC.md was not found next to the Hattele CLI (run from a Hattele checkout, or use hattele://schema)"), { rpcCode: -32002 }); }
      return { uri, mimeType: "text/markdown", text };
    }
    case "hattele://examples": {
      const names = readdirSyncSafe(repoPath("examples"));
      return { uri, mimeType: "text/plain", text: names.filter((n: string) => n.endsWith(".ht")).map((n: string) => `examples/${n}`).join("\n") + "\n" };
    }
    case "hattele://version":
      return { uri, mimeType: "text/plain", text: VERSION + "\n" };
    default:
      throw Object.assign(new Error(`resource not found: ${uri}`), { rpcCode: -32002 });
  }
}
function readdirSyncSafe(dir: string): string[] {
  try { return readdirSync(dir) as unknown as string[]; } catch { return []; }
}
function mcpPromptGet(name: string, args: Record<string, string>): any {
  const need = (k: string) => {
    const v = args?.[k];
    if (v === undefined || v === "") throw Object.assign(new Error(`prompt '${name}' requires argument '${k}'`), { rpcCode: -32602 });
    return v;
  };
  switch (name) {
    case "hattele-verified-fn": {
      const sig = need("signature");
      const contracts = args?.contracts || "auto";
      return {
        description: "Write a verified Hattele function",
        messages: [{
          role: "user",
          content: { type: "text", text: `Write exactly one Hattele function with this signature: ${sig}\nContracts requested: ${contracts}\n\nRules: use Rust-like Hattele syntax (let mut, Vec/Map/Option/Result). Add requires/ensures/decreases contracts strong enough that every obligation (overflow, division, indexing, termination) is proved by hattele_check — strengthen bounds instead of using allow/unsafe escapes. Keep the function total where possible (#[total]). Then verify with hattele_harness and fix every failed obligation before presenting the final code.` },
        }],
      };
    }
    case "hattele-webapp": {
      const routes = need("routes");
      return {
        description: "Scaffold a Hattele web app",
        messages: [{
          role: "user",
          content: { type: "text", text: `Write a complete Hattele web backend for these routes: ${routes}\n\nUse serve(port, |req| ...) with the port from int(env_or("PORT", "3000")), respond/json_response helpers, synchronous SQLite (db_open/db_exec/db_query_p with bound parameters — never interpolate user input into SQL), password hashing via password_hash/password_verify and jwt_sign/jwt_verify for auth when relevant, and log_info for request logs. Add requires contracts on pure helpers. Verify with hattele_harness (add cases for each route) and fix all failures.` },
        }],
      };
    }
    case "hattele-fix-failures": {
      const diagnostics = need("diagnostics");
      return {
        description: "Fix Hattele harness failures",
        messages: [{
          role: "user",
          content: { type: "text", text: `Here is a Hattele harness/check verdict:\n\n${diagnostics}\n\nFix the underlying code stage by stage: compile diagnostics first (by stable code), then failed obligations (strengthen requires bounds), then case diffs/traps. Do not weaken contracts or delete checks to silence failures. Re-run hattele_harness after each fix round until the verdict is pass.` },
        }],
      };
    }
    default:
      throw Object.assign(new Error(`prompt not found: ${name}`), { rpcCode: -32602 });
  }
}

async function cmdMcp(flags: Flags): Promise<number> {
  // Over HTTP the caller may be another program or machine: always sandboxed, and no local files.
  const http = flags.http, confined = http || flags.sandbox;
  const replSessions = new Map<string, any>();
  let replCounter = 0;
  const cache = new Map<string, CompileResult>();
  const verifyCache = new Map<string, Obligation[]>();
  const compileCached = (source: string, release: boolean) => {
    const key = sha256(source + (release ? ":r" : ":d"));
    const hit = cache.get(key);
    if (hit) return { res: hit, cached: true };
    const res = compileSource(source, { release, verifyCache });
    if (cache.size >= 200) cache.delete(cache.keys().next().value!);
    cache.set(key, res);
    return { res, cached: false };
  };
  const srcOf = (a: any): string => {
    if (typeof a?.source === "string") return a.source;
    if (typeof a?.path === "string") {
      if (http) throw new Error("`path` is not available over HTTP: send the program as `source`");
      return readFileSync(a.path, "utf8");
    }
    throw new Error("tool requires `source` or `path`");
  };
  const num = (v: unknown): number | undefined => (typeof v === "number" && v > 0 ? v : undefined);
  // A remote caller may ask for less than the limits, never for more.
  const timeout = (v: unknown, otherwise?: number) => { const n = num(v) ?? otherwise; return http && n !== undefined ? Math.min(n, MCP_TIMEOUT_MS) : n; };
  const memory = (v: unknown) => (http ? Math.min(num(v) ?? MCP_MEMORY_BYTES, MCP_MEMORY_BYTES) : num(v));
  const jsonText = (obj: any) => ({ content: [{ type: "text", text: JSON.stringify(obj) }] });
  const textText = (t: string) => ({ content: [{ type: "text", text: t }] });

  const callTool = async (name: string, a: any): Promise<any> => {
    switch (name) {
      case "hattele_check": {
        const { res, cached } = compileCached(srcOf(a), !!a?.release);
        const summary = obligationSummary(res.obligations);
        return jsonText({
          ok: res.ok && summary.failed === 0, hash: res.hash, cached, compileMs: res.ms,
          diagnostics: res.diagnostics.map((d) => ({ line: d.line, column: d.col, severity: d.level, message: d.msg, code: d.code })),
          compilerErrors: res.compilerErrors, parseError: res.parseError,
          obligations: res.obligations, summary,
          functions: res.bundle?.functions.map((f) => f.name) ?? [],
        });
      }
      case "hattele_verify": {
        const { res } = compileCached(srcOf(a), !!a?.release);
        return jsonText({ ok: res.ok && obligationSummary(res.obligations).failed === 0, summary: obligationSummary(res.obligations), obligations: res.obligations, diagnostics: res.diagnostics });
      }
      case "hattele_run": {
        const release = !!a?.release;
        const { res, cached } = compileCached(srcOf(a), release);
        if (!res.ok || !res.bundle) return { ...jsonText({ ok: false, cached, diagnostics: res.diagnostics, parseError: res.parseError, compilerErrors: res.compilerErrors }), isError: true };
        const failed = res.obligations.filter((o) => o.status === "failed");
        if (failed.length && !a?.lenient) return { ...jsonText({ ok: false, cached, error: "verification failed", obligations: failed }), isError: true };
        const vm = new VM(res.bundle, { args: a?.args ?? [], input: a?.input ?? "", release, denyNet: !!(confined || a?.sandbox || a?.denyNet), denyFs: !!(http || a?.denyFs), denyFsWrite: !!(confined || a?.sandbox || a?.denyFsWrite), denyExec: !!(confined || a?.sandbox || a?.denyExec), maxSteps: num(a?.maxSteps), timeoutMs: timeout(a?.timeoutMs, MCP_TIMEOUT_MS), maxMemoryBytes: memory(a?.maxMemoryBytes) });
        try {
          const r = vm.run();
          return jsonText({ ok: r.exitCode === 0, stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, cached });
        } catch (e: any) {
          return { ...jsonText({ ok: false, stdout: vm.stdout, stderr: vm.stderr, error: String(e?.message ?? e), cached }), isError: true };
        }
      }
      case "hattele_format": {
        const source = srcOf(a);
        const lexer = new Lexer();
        const prog = parseSource(lexer.tokenize(source), lexer);
        return textText(formatProgram(prog));
      }
      case "hattele_disasm": {
        const { res } = compileCached(srcOf(a), false);
        if (!res.bundle) return { ...jsonText({ ok: false, error: "compile failed", diagnostics: res.diagnostics }), isError: true };
        const fake: any = Object.create(Compiler.prototype);
        fake.functions = res.bundle.functions;
        return textText(Compiler.prototype.disassemble.call(fake));
      }
      case "hattele_symbols": {
        const { res } = compileCached(srcOf(a), false);
        const prog = res.program;
        return jsonText({
          functions: (prog?.items ?? []).filter((i: any) => i.k === "fn").map((i: any) => i.name),
          structs: (prog?.items ?? []).filter((i: any) => i.k === "struct").map((i: any) => i.name),
          enums: (prog?.items ?? []).filter((i: any) => i.k === "enum").map((i: any) => i.name),
          consts: (prog?.items ?? []).filter((i: any) => i.k === "const").map((i: any) => i.name),
        });
      }
      case "hattele_harness": {
        const release = !!a?.release;
        const source = srcOf(a);
        const { res, cached } = compileCached(source, release);
        const { report } = await runHarnessReport({
          source, precompiled: res, release,
          cases: a?.cases !== undefined ? validateCases(a.cases) : undefined,
          input: typeof a?.input === "string" ? a.input : undefined,
          args: a?.args !== undefined ? validateArgs(a.args) : undefined,
          native: !!a?.native && !http, denyFs: http, bench: !!a?.bench,
          strict: !!a?.strict, lenient: !!a?.lenient,
          timeoutMs: timeout(a?.timeoutMs),
          maxSteps: num(a?.maxSteps),
          maxMemoryBytes: http && a?.maxMemoryBytes !== undefined ? memory(a.maxMemoryBytes) : num(a?.maxMemoryBytes),
        });
        return { ...jsonText({ ...report, cached }), ...(report.ok ? {} : { isError: true }) };
      }
      case "hattele_repl": {
        const { ReplSession } = await import("./repl.ts");
        const sid = typeof a?.session === "string" ? a.session : `repl-${++replCounter}`;
        if (!replSessions.has(sid)) {
          if (replSessions.size >= 100) replSessions.delete(replSessions.keys().next().value!);
          replSessions.set(sid, new ReplSession({ denyNet: confined, denyFs: http, denyFsWrite: confined, denyExec: confined, timeoutMs: MCP_TIMEOUT_MS, maxMemoryBytes: memory(undefined) }));
        }
        const r = replSessions.get(sid).evalLine(String(a?.line ?? ""));
        return jsonText({ session: sid, stdout: r.stdout, diagnostics: r.diagnostics, pending: r.pending });
      }
      default:
        throw Object.assign(new Error(`Unknown tool: ${name}`), { rpcCode: -32602 });
    }
  };

  const server: McpServer = {
    name: "hattele", version: VERSION, tools: MCP_TOOLS, resources: MCP_RESOURCES, prompts: MCP_PROMPTS,
    instructions: "Hattele: Rust-like language with mathematical verification for AI agents. Prefer hattele_harness as the single evaluation loop (compile+verify+mem+sandboxed run/cases+optional native parity) and fix failures by stage; or call hattele_check/hattele_verify before hattele_run. Diagnostics carry stable codes; obligations are proved/failed/unknown.",
    callTool, readResource: mcpResourceRead, getPrompt: mcpPromptGet,
  };
  if (!http) { await serveStdio(server); return 0; }
  const host = flags.host ?? "127.0.0.1";
  let port: number;
  try {
    port = await serveHttp(server, {
      port: flags.port ?? 3333, host, token: process.env.HATTELE_MCP_TOKEN || null,
      origins: (process.env.HATTELE_MCP_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean),
    });
  } catch (e: any) { process.stderr.write(`hattele mcp: ${e?.message ?? e}\n`); return 1; }
  process.stderr.write(`hattele mcp: http://${host.includes(":") ? `[${host}]` : host}:${port}/mcp\n`);
  return new Promise<number>(() => {});
}

function cmdLock(): number {
  const cwd = process.cwd();
  const tomlPath = join(cwd, "hattele.toml");
  if (!existsSync(tomlPath)) { process.stderr.write("hattele lock: no hattele.toml in this directory\n"); return 1; }
  try {
    const text = buildLockfile(cwd);
    writeFileSync(join(cwd, "hattele.lock"), text);
    const n = text.split("\n").filter((l) => l.startsWith("dep ")).length;
    console.log(`wrote hattele.lock (${n} dep${n === 1 ? "" : "s"})`);
    return 0;
  } catch (e: any) {
    process.stderr.write(`hattele lock: ${e?.message ?? e}\n`);
    return 1;
  }
}

function cmdAudit(flags: Flags): number {
  const cwd = process.cwd();
  const tomlPath = join(cwd, "hattele.toml");
  if (!existsSync(tomlPath)) { process.stderr.write("hattele audit: no hattele.toml in this directory\n"); return 1; }
  const proj = parseProjectToml(readFileSync(tomlPath, "utf8"));
  const locked = readLockfile(cwd);
  const lockErr = verifyLockfile(cwd);
  const deps = proj.deps.map((dep) => {
    const pin = splitDepPin(dep);
    const entryFile = resolveDepEntry(dep, cwd);
    const hash = depEntryHash(entryFile);
    const lockEntry = locked?.find((l) => l.dep === dep);
    return {
      dep,
      version: pin.version,
      pinned: pin.version !== null,
      entry: relative(cwd, entryFile),
      entryExists: hash !== null,
      locked: !!lockEntry,
      hashOk: !!(lockEntry && hash && lockEntry.hash === hash),
    };
  });
  const problems: string[] = deps.filter((d) => !d.entryExists).map((d) => `dep "${d.dep}" entry not found: ${d.entry}`);
  if (lockErr) problems.push(lockErr);
  const warnings = deps.filter((d) => !d.pinned).map((d) => `dep "${d.dep}" is not version-pinned (add @x.y.z)`);
  const ok = problems.length === 0;
  if (flags.json) {
    console.log(JSON.stringify({ ok, deps, problems, warnings }, null, 2));
  } else {
    for (const d of deps) console.log(`dep ${d.dep} version=${d.version ?? "-"} entry=${d.entry} locked=${d.locked} hashOk=${d.hashOk}`);
    for (const w of warnings) console.log(`warning: ${w}`);
    for (const p of problems) console.log(`problem: ${p}`);
    console.log(ok ? `audit ok (${deps.length} dep${deps.length === 1 ? "" : "s"})` : `audit failed (${problems.length} problem${problems.length === 1 ? "" : "s"})`);
  }
  return ok ? 0 : 1;
}

async function cmdWatch(flags: Flags, files: string[]): Promise<number> {
  if (!files.length) {
    const pf = projectFiles();
    if (pf) files = pf;
  }
  if (!files.length) { process.stderr.write("hattele watch: missing file (or a hattele.toml project in this directory)\n"); return 2; }
  const interval = flags.watchInterval > 0 ? flags.watchInterval : 250;
  const stamp = (f: string): string => {
    try { const s = statSync(f); return `${s.mtimeMs}:${s.size}`; } catch { return "missing"; }
  };
  const checkOnce = (label: string): boolean => {
    let res: CompileResult;
    try { res = compileFiles(files, { release: flags.release }); }
    catch (e: any) { console.log(`[watch] ${label} error: ${e?.message ?? e}`); return false; }
    printDiagnostics(res, files[0]);
    const failed = failedObs(res);
    const ok = res.ok && (failed.length === 0 || flags.lenient) && (!flags.strict || unknownObs(res).length === 0 || flags.lenient);
    console.log(`[watch] ${label} ${ok ? "ok" : "FAILED"} (${res.hash})`);
    if (ok && flags.watchRun && res.bundle) {
      const vm = new VM(res.bundle, { args: flags.args, ...vmOptsFromFlags(flags) });
      try {
        const r = vm.run();
        process.stdout.write(r.stdout);
        process.stderr.write(r.stderr);
        console.log(`[watch] run exit=${r.exitCode}`);
      } catch (e: any) {
        process.stdout.write(vm.stdout);
        console.log(`[watch] run trapped: ${e?.message ?? e}`);
      }
    }
    return ok;
  };
  checkOnce("initial");
  let last = files.map(stamp);
  process.on("SIGINT", () => process.exit(0));
  for (;;) {
    await new Promise((r) => setTimeout(r, interval));
    const cur = files.map(stamp);
    if (cur.some((s, i) => s !== last[i])) {
      last = cur;
      checkOnce("change");
    }
  }
}

function cmdAdd(dep: string, registry?: string | null): number {
  let recordDep = dep;
  if (registry) {
    const pin = splitDepPin(dep);
    if (!pin.version) { process.stderr.write(`hattele add: --registry requires a version pin <name>@x.y.z (got '${dep}')\n`); return 2; }
    const srcDir = join(resolve(registry), pin.path, pin.version);
    if (!existsSync(srcDir) || !statSync(srcDir).isDirectory()) {
      process.stderr.write(`hattele add: registry package not found: ${srcDir}\n`);
      return 1;
    }
    const name = basename(pin.path.replace(/\/$/, ""));
    const dest = join(process.cwd(), ".hattele-packages", name);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(srcDir, dest, { recursive: true });
    recordDep = `.hattele-packages/${name}@${pin.version}`;
    console.log(`vendored ${name}@${pin.version} from registry to ${dest}`);
  } else if (dep.includes("@")) {
    const pin = splitDepPin(dep);
    if (!pin.version) {
      process.stderr.write(`hattele add: invalid version pin in '${dep}' (expected path@x.y.z)\n`);
      return 2;
    }
  }
  dep = recordDep;
  const tomlPath = join(process.cwd(), "hattele.toml");
  const quoted = JSON.stringify(dep);
  if (existsSync(tomlPath)) {
    let text = readFileSync(tomlPath, "utf8");
    if (text.includes(quoted)) { console.log(`hattele: ${dep} already in deps`); return 0; }
    if (/^\s*deps\s*=\s*\[/m.test(text)) {
      text = text.replace(/^(\s*deps\s*=\s*\[)/m, `$1${quoted}, `);
    } else {
      text = text.replace(/\s*$/, "") + `\ndeps = [${quoted}]\n`;
    }
    writeFileSync(tomlPath, text);
  } else {
    writeFileSync(tomlPath, `# Hattele project\nname = "${basename(process.cwd())}"\nentry = "main.ht"\ndeps = [${quoted}]\n`);
  }
  console.log(`added ${dep} to hattele.toml deps`);
  return 0;
}

function collectTestFns(program: any): any[] {
  const out: any[] = [];
  const visit = (items: any[]) => {
    for (const item of items ?? []) {
      if (item.k === "fn" && (item.attrs ?? []).some((a: string) => a === "test" || a.startsWith("test") || a === "proptest" || a.startsWith("proptest"))) out.push(item);
      else if (item.k === "mod" && item.inline) visit(item.inline);
      else if (item.k === "impl") for (const sub of item.items) if (sub.k === "fn" && (sub.attrs ?? []).some((a: string) => a === "test")) out.push(sub);
    }
  };
  visit(program.items ?? []);
  return out;
}

async function cmdTest(flags: Flags, files: string[]): Promise<number> {
  if (!files.length) {
    const pf = projectFiles();
    if (pf) {
      files = pf;
      const lockErr = verifyLockfile(process.cwd());
      if (lockErr) {
        if (flags.json) console.log(JSON.stringify({ ok: false, error: lockErr }));
        else process.stderr.write(lockErr + "\n");
        return 1;
      }
    }
  }
  if (!files.length) { process.stderr.write("hattele test: missing file (or a hattele.toml project in this directory)\n"); return 2; }
  let res: CompileResult;
  try { res = compileFiles(files, { release: flags.release }); }
  catch (e: any) { process.stderr.write(`error: ${e.message}\n`); return 1; }
  const file = files[0];
  printDiagnostics(res, file);
  if (!gate(res, flags, file)) return 1;
  const tests = collectTestFns(res.program);
  if (!tests.length) {
    if (flags.json) console.log(JSON.stringify({ ok: true, passed: 0, failed: 0, tests: [] }));
    else console.log("no #[test] functions found");
    return 0;
  }
  const results: { name: string; ok: boolean; ms: number; error?: string }[] = [];
  let covHits: Set<string> | null = null;
  if (flags.coverage && flags.native) process.stderr.write("note: --coverage runs on the VM backend; ignoring --native for coverage accounting\n");
  if (flags.native) {
    const transpile = await loadTranspile();
    const dir = join(process.cwd(), ".hattele-test");
    mkdirSync(dir, { recursive: true });
    for (const node of tests) {
      const t0 = performance.now();
      const syntheticMain = {
        k: "fn", name: "main", generics: [], params: [], ret: null,
        contracts: { requires: [], ensures: [], decreases: null, invariant: null },
        body: { k: "block", stmts: [{ k: "exprstmt", expr: { k: "call", f: { k: "name", name: node.name, sp: node.sp }, args: [], sp: node.sp }, sp: node.sp }], tail: null, sp: node.sp },
        attrs: [], pub: false, unsafe: false, sp: node.sp,
      };
      const prog2 = {
        k: "program",
        items: [...(res.program.items ?? []).filter((i: any) => !(i.k === "fn" && i.name === "main")), syntheticMain],
        imports: res.program.imports ?? [], crateAttrs: [],
      };
      const f = join(dir, `${sha256(node.name + res.hash)}.mjs`);
      writeFileSync(f, transpile(prog2, res.checker!));
      const r = spawnSync(findBun(), ["run", f], { encoding: "utf8" });
      const ms = performance.now() - t0;
      const ok = r.status === 0;
      const firstErr = ok ? undefined : String(r.stderr ?? "").split("\n").filter(Boolean).slice(-1)[0];
      results.push({ name: node.name, ok, ms, error: firstErr });
    }
  } else {
    covHits = new Set<string>();
    const covSet = covHits;
    const vm = new VM(res.bundle!, {
      args: [], ...vmOptsFromFlags(flags),
      ...(flags.coverage ? { onStep: (info: { fn: string; line: number }) => { if (info.line > 0) covSet.add(info.fn + ":" + info.line); } } : {}),
    });
    for (const node of tests) {
      const t0 = performance.now();
      const idx = res.bundle!.functions.findIndex((fn) => fn.node === node);
      if (idx < 0) {
        results.push({ name: node.name, ok: false, ms: 0, error: "test function not compiled" });
        continue;
      }
      const isProp = (node.attrs ?? []).some((a: string) => a === "proptest" || a.startsWith("proptest"));
      try {
        if (isProp) {
          const specs = vm.probePropSpecs(idx);
          if (!specs.length) {
            results.push({ name: node.name, ok: false, ms: performance.now() - t0, error: "proptest made no prop_* calls" });
            continue;
          }
          const runs = flags.fuzzRuns ?? 100;
          const seed = flags.fuzzSeed ?? 42;
          const rand = mulberry32(seed);
          let failure: { input: unknown; error: string } | null = null;
          let ranCases = 0;
          const runCase = (vals: unknown[]): boolean | string => {
            ranCases++;
            vm.setPropValues(vals as any[]);
            try {
              vm.invokeSync(idx, vals as any[], []);
              return true;
            } catch (e: any) {
              return String(e?.message ?? e);
            } finally {
              vm.setPropValues(null);
            }
          };
          for (let r = 0; r < runs; r++) {
            const values = specs.map((s) => genValue(s as any, rand));
            const verdict = runCase(values);
            if (verdict !== true) {
              let best = [...values];
              const fails = (trial: unknown[]): boolean => runCase(trial) !== true;
              let improved = true;
              let guard = 0;
              while (improved && guard++ < 64) {
                improved = false;
                for (let i = 0; i < best.length; i++) {
                  if (typeof best[i] === "number") {
                    const cur = best[i] as number;
                    const at = (v: number) => { const t = [...best]; t[i] = v; return fails(t); };
                    if (cur > 0 && at(0)) {
                      let lo = 0;
                      let hi = cur;
                      while (hi - lo > 1) { const mid = lo + Math.floor((hi - lo) / 2); if (at(mid)) hi = mid; else lo = mid; }
                      if (hi !== cur) { const t = [...best]; t[i] = hi; best = t; improved = true; continue; }
                    }
                  }
                  for (const cand of shrinkCandidates(best[i] as any)) {
                    const trial = [...best];
                    trial[i] = cand;
                    if (fails(trial)) {
                      if (JSON.stringify(trial[i]) !== JSON.stringify(best[i])) { best = trial; improved = true; }
                      break;
                    }
                  }
                }
              }
              failure = { input: best.length === 1 ? best[0] : best, error: String(verdict) };
              break;
            }
          }
          if (failure) {
            results.push({ name: node.name, ok: false, ms: performance.now() - t0, error: `proptest failed: input=${JSON.stringify(failure.input)} error=${failure.error} (seed=${seed}, cases=${ranCases})` });
          } else {
            results.push({ name: node.name, ok: true, ms: performance.now() - t0 });
          }
          continue;
        }
        vm.invokeSync(idx, [], []);
        results.push({ name: node.name, ok: true, ms: performance.now() - t0 });
      } catch (e: any) {
        results.push({ name: node.name, ok: false, ms: performance.now() - t0, error: String(e?.message ?? e) });
      }
    }
  }
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  let coverage: any = undefined;
  if (flags.coverage && covHits) {
    const exec = new Map<string, Set<number>>();
    for (const fn of res.bundle?.functions ?? []) {
      const s = exec.get(fn.name) ?? new Set<number>();
      for (const ln of fn.lines ?? []) if (ln > 0) s.add(ln);
      exec.set(fn.name, s);
    }
    let total = 0;
    let covered = 0;
    const uncovered: { fn: string; line: number }[] = [];
    for (const [fname, lines] of exec) {
      for (const ln of lines) {
        total++;
        if (covHits.has(fname + ":" + ln)) covered++;
        else uncovered.push({ fn: fname, line: ln });
      }
    }
    coverage = {
      percent: total ? Math.round((covered / total) * 10000) / 100 : 100,
      covered, total,
      uncoveredCount: uncovered.length,
      uncovered: uncovered.slice(0, 50),
    };
  }
  if (flags.json) {
    console.log(JSON.stringify({ ok: failed === 0, passed, failed, tests: results, ...(coverage ? { coverage } : {}) }, null, 2));
  } else {
    for (const r of results) {
      if (r.ok) console.log(`ok ${r.name} (${r.ms.toFixed(1)} ms)`);
      else console.log(`FAILED ${r.name}: ${r.error ?? "failed"}`);
    }
    console.log(`${passed} passed, ${failed} failed`);
    if (coverage) console.log(`coverage: ${coverage.percent}% (${coverage.covered}/${coverage.total} executable lines)`);
  }
  return failed === 0 ? 0 : 1;
}

function cmdDoc(flags: Flags, files: string[]): number {
  if (!files.length) {
    const pf = projectFiles();
    if (pf) files = pf;
  }
  if (!files.length) { process.stderr.write("hattele doc: missing file (or a hattele.toml project in this directory)\n"); return 2; }
  let res: CompileResult;
  try { res = compileFiles(files, { release: flags.release }); }
  catch (e: any) { process.stderr.write(`error: ${e.message}\n`); return 1; }
  const checker = res.checker!;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const sigLine = (node: any): string => {
    const docPrefix = node.doc ? `${node.doc}\n` : "";
    const params = (node.params ?? []).map((p: any) => {
      if (p.selfKind) return p.selfKind === "mutref" ? "&mut self" : p.selfKind === "ref" ? "&self" : "self";
      return p.name + (p.ty ? `: ${typeStr(p.ty)}` : "");
    }).join(", ");
    let sline = `fn ${node.name}(${params})`;
    if (node.ret) sline += ` -> ${typeStr(node.ret)}`;
    if (node.contracts) {
      for (const r of node.contracts.requires ?? []) sline += `\nrequires { ${formatExpr(r, 0, 0)} }`;
      for (const r of node.contracts.ensures ?? []) sline += `\nensures { ${formatExpr(r, 0, 0)} }`;
    }
    return docPrefix + sline;
  };
  const sections: string[] = [];
  const fnItems: any[] = [];
  const implGroups = new Map<string, any[]>();
  for (const item of res.program.items ?? []) {
    if (item.k === "fn") fnItems.push(item);
    else if (item.k === "impl") {
      const owner = baseType(typeStr(item.forType));
      const arr = implGroups.get(owner) ?? [];
      for (const sub of item.items) if (sub.k === "fn") arr.push(sub);
      implGroups.set(owner, arr);
    } else if (item.k === "mod" && item.inline) {
      for (const sub of item.inline) if (sub.k === "fn") fnItems.push(sub);
    }
  }
  if (fnItems.length) {
    sections.push(`<h2>Functions</h2>` + fnItems.map((f: any) => `<pre>${esc(sigLine(f))}</pre>`).join(""));
  }
  if (checker.structs.size) {
    let h = `<h2>Structs</h2>`;
    for (const [name, def] of checker.structs) {
      const fields = def.tupleFields
        ? def.tupleFields.map((t: string, i: number) => `  ${i}: ${esc(t)}`).join("\n")
        : [...def.fields.entries()].map(([fname, ft]: any) => `  ${fname}: ${esc(ft)}`).join("\n");
      const ghosts = (def.ghost ?? []).map((g: any) => `\n  ghost ${g.name}: { ${formatExpr(g.expr, 0, 0)} }`).join("");
      h += `<pre>struct ${esc(name)} {\n${fields}${ghosts ? esc(ghosts) : ghosts}\n}</pre>`;
    }
    sections.push(h);
  }
  if (checker.enums.size) {
    let h = `<h2>Enums</h2>`;
    for (const [name, vars] of checker.enums) {
      const varsStr = [...vars.entries()].map(([vname, vdef]: any) =>
        vdef.structFields ? `${vname} { ${[...vdef.structFields.entries()].map(([a, b]: any) => `${a}: ${b}`).join(", ")} }`
        : vdef.fields?.length ? `${vname}(${vdef.fields.join(", ")})` : vname).join(",\n  ");
      h += `<pre>enum ${esc(name)} {\n  ${esc(varsStr)}\n}</pre>`;
    }
    sections.push(h);
  }
  if (checker.consts.size) {
    let h = `<h2>Constants</h2>`;
    for (const [name, c] of checker.consts) h += `<pre>const ${esc(name)}: ${esc(c.ty)}</pre>`;
    sections.push(h);
  }
  for (const [owner, methods] of implGroups) {
    sections.push(`<h2>Impl ${esc(owner)}</h2>` + methods.map((m: any) => `<pre>${esc(sigLine(m))}</pre>`).join(""));
  }
  if (checker.traits.size) {
    let h = `<h2>Traits</h2>`;
    for (const [name, methods] of checker.traits) {
      h += `<pre>trait ${esc(name)} {` + [...methods.values()].map((m: any) => `\n  ${esc(sigLine(m.node))}`).join("") + `\n}</pre>`;
    }
    sections.push(h);
  }
  const out = flags.out ?? "hattele-doc.html";
  const html = `<!doctype html>\n<html><head><meta charset="utf-8"><title>Hattele documentation</title><style>body{font-family:ui-monospace,monospace;margin:2rem}pre{background:#f6f8fa;padding:.75rem;border-radius:.5rem;overflow:auto}</style></head><body><h1>Hattele documentation</h1>${sections.join("\n")}</body></html>\n`;
  writeFileSync(out, html);
  console.log(`wrote ${out}`);
  return res.ok ? 0 : 1;
}

function cmdFuzz(flags: Flags, files: string[]): number {
  if (!files.length) {
    const pf = projectFiles();
    if (pf) files = pf;
  }
  if (!files.length) { process.stderr.write("hattele fuzz: missing file\n"); return 2; }
  let res: CompileResult;
  try { res = compileFiles(files, { release: flags.release }); }
  catch (e: any) { process.stderr.write(`error: ${e.message}\n`); return 1; }
  printDiagnostics(res, files[0]);
  if (!res.ok || !res.bundle) return 1;
  const targets = collectCheckableFns(res.program).filter((f) => f.node.name === "fuzz_case" && (f.node.params ?? []).length === 1);
  if (!targets.length) {
    process.stderr.write("hattele fuzz: no `fn fuzz_case(x: str) -> ...` target found\n");
    return 2;
  }
  const target = targets[0].node;
  const idx = res.bundle.functions.findIndex((fn) => fn.node === target);
  if (idx < 0) { process.stderr.write("hattele fuzz: target was not compiled\n"); return 1; }
  const paramTy = target.params?.[0]?.ty ? typeStr(target.params[0].ty) : "str";
  const isIntParam = ["i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "usize", "isize", "int"].includes(paramTy);
  // seed corpus: string literals from the program + defaults
  const seeds: string[] = [];
  const seen = new Set<string>();
  const walk = (x: any): void => {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x)) { x.forEach(walk); return; }
    if (x.k === "lit" && x.litKind === "str" && typeof x.v === "string" && !seen.has(x.v)) {
      seen.add(x.v);
      if (seeds.length < 24) seeds.push(x.v);
    }
    for (const k in x) {
      if (k === "_sig" || k === "sp") continue;
      const v = x[k];
      if (v && typeof v === "object") walk(v);
    }
  };
  walk(res.program);
  for (const dflt of ["", "a", "hello", "xabc", "CRASH", "{\"k\":1}", "A".repeat(200), "-1", "99999999999999999999"]) {
    if (!seen.has(dflt)) { seen.add(dflt); seeds.push(dflt); }
  }
  let state = (flags.fuzzSeed >>> 0) || 42;
  const rng = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const mutate = (s: string): string => {
    let out = s;
    const ops = 1 + Math.floor(rng() * 3);
    for (let i = 0; i < ops; i++) {
      const op = Math.floor(rng() * 5);
      if (op === 0 && out.length) {
        const p = Math.floor(rng() * out.length);
        const c = String.fromCharCode(32 + Math.floor(rng() * 95));
        out = out.slice(0, p) + c + out.slice(p + 1);
      } else if (op === 1 && out.length) {
        out = out.slice(0, Math.floor(rng() * out.length));
      } else if (op === 2) {
        out = (out + out).slice(0, 4096);
      } else if (op === 3) {
        const p = Math.floor(rng() * (out.length + 1));
        out = out.slice(0, p) + String.fromCharCode(32 + Math.floor(rng() * 95)) + out.slice(p);
      } else if (op === 4 && out.length > 1) {
        const p = Math.floor(rng() * out.length);
        out = out.slice(0, p) + out.slice(p + 1);
      }
      if (out.length > 4096) out = out.slice(0, 4096);
    }
    return out;
  };
  const runs = flags.fuzzRuns ?? 1000;
  const crashes: { input: string; error: string }[] = [];
  for (let r = 0; r < runs && crashes.length < 5; r++) {
    const seed = r < seeds.length ? seeds[r] : seeds[Math.floor(rng() * seeds.length)];
    const input = r < seeds.length ? seed : mutate(seed);
    const argVal = isIntParam ? (parseInt(input, 10) || 0) : input;
    const vm = new VM(res.bundle, { maxSteps: 200000, ...vmOptsFromFlags(flags) });
    try {
      vm.invokeSync(idx, [argVal], []);
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (msg.includes("contract violation")) continue;
      crashes.push({ input, error: msg });
    }
  }
  if (flags.json) {
    console.log(JSON.stringify({ ok: crashes.length === 0, runs, crashes }, null, 2));
  } else {
    for (const c of crashes) console.log(`crash: input=${JSON.stringify(c.input)} error=${c.error}`);
    console.log(`fuzz: ${runs} runs, ${crashes.length} crash(es)`);
  }
  return crashes.length ? 1 : 0;
}

export function serviceCreateArgs(exePath: string, name = "Hattele"): string[] {
  return ["create", name, `binPath= "${exePath}"`, "start=", "auto"];
}

function cmdService(flags: Flags, files: string[]): number {
  const action = files[0];
  const name = files[2] ?? "Hattele";
  if (action !== "install" && action !== "uninstall") {
    process.stderr.write("usage: hattele service install <app.exe> [service-name] | hattele service uninstall [app.exe] [service-name]\n");
    return 2;
  }
  if (process.platform !== "win32") {
    process.stderr.write("hattele service is Windows-only (on Linux use the generated systemd unit from hattele package --platform systemd)\n");
    return 2;
  }
  if (action === "uninstall") {
    const r = spawnSync("sc.exe", ["delete", name], { stdio: "inherit" });
    return r.status ?? 1;
  }
  const exe = files[1];
  if (!exe) { process.stderr.write("hattele service install: missing <app.exe>\n"); return 2; }
  const resolved = resolve(exe);
  const r = spawnSync("sc.exe", serviceCreateArgs(resolved, name), { stdio: "inherit" });
  if (r.status !== 0) return r.status ?? 1;
  spawnSync("sc.exe", ["failure", name, "reset=", "86400", "actions=", "restart/5000/restart/10000"], { stdio: "inherit" });
  console.log(`installed Windows service "${name}" -> ${resolved} (start: net start ${name})`);
  return 0;
}

export function detectServePort(program: any): number {
  const letInits = new Map<string, any>();
  const collectLets = (x: any): void => {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x)) { x.forEach(collectLets); return; }
    if (x.k === "let" && (x.pat?.k === "pname" || x.pat?.k === "pname_or_variant") && x.init) letInits.set(x.pat.name, x.init);
    for (const k in x) {
      if (k === "_sig" || k === "sp") continue;
      const v = x[k];
      if (v && typeof v === "object") collectLets(v);
    }
  };
  collectLets(program);
  const portFromExpr = (e: any, depth = 0): number | null => {
    if (!e || depth > 4) return null;
    if (e.k === "lit" && typeof e.v === "number") return e.v;
    if (e.k === "name") {
      const init = letInits.get(e.name);
      return init ? portFromExpr(init, depth + 1) : null;
    }
    if (e.k === "call" && e.f?.k === "name" && e.f.name === "int") {
      const inner = e.args?.[0];
      if (inner?.k === "call" && inner.f?.k === "name" && inner.f.name === "env_or") {
        const litArg = inner.args?.[1];
        if (litArg?.k === "lit" && typeof litArg.v === "string") {
          const n = parseInt(litArg.v, 10);
          return Number.isInteger(n) ? n : null;
        }
        return null;
      }
      return portFromExpr(inner, depth + 1);
    }
    return null;
  };
  let found: number | null = null;
  const walk = (x: any): void => {
    if (found !== null || !x || typeof x !== "object") return;
    if (Array.isArray(x)) { x.forEach(walk); return; }
    if (x.k === "call" && x.f?.k === "name" && (x.f.name === "serve" || x.f.name === "serve_ws")) {
      found = portFromExpr(x.args?.[0]);
      return;
    }
    for (const k in x) {
      if (k === "_sig" || k === "sp") continue;
      const v = x[k];
      if (v && typeof v === "object") walk(v);
    }
  };
  walk(program);
  return found !== null && found >= 1 && found <= 65535 ? found : 3000;
}

async function cmdPackage(flags: Flags, files: string[]): Promise<number> {
  if (!files.length) {
    const pf = projectFiles();
    if (pf) files = pf;
  }
  if (!files.length) { process.stderr.write("hattele package: missing file (or a hattele.toml project in this directory)\n"); return 2; }
  const file = files[files.length - 1];
  let res: CompileResult;
  try { res = compileFiles(files, { release: flags.release }); }
  catch (e: any) { process.stderr.write(`error: ${e.message}\n`); return 1; }
  printDiagnostics(res, file);
  if (!gate(res, flags, file)) return 1;
  const platform = flags.platform ?? "docker";
  let aot = flags.aot || flags.target === "rust";
  if (platform === "shared" && aot) {
    process.stderr.write("warning: shared hosting (cPanel/Passenger/Hostinger Node) cannot run native binaries as web apps — packaging the JS backend instead\n");
    aot = false;
  }
  const port = detectServePort(res.program);
  const outDir = flags.out ?? join(process.cwd(), "dist-package");
  mkdirSync(outDir, { recursive: true });
  const srcDir = dirname(resolve(file));
  let hasFrontend = false;
  const frontendSrc = join(srcDir, "frontend");
  if (existsSync(frontendSrc)) {
    cpSync(frontendSrc, join(outDir, "frontend"), { recursive: true });
    hasFrontend = true;
  }
  const tomlSrc = join(srcDir, "hattele.toml");
  if (existsSync(tomlSrc)) writeFileSync(join(outDir, "hattele.toml"), readFileSync(tomlSrc, "utf8"));
  writeFileSync(join(outDir, ".dockerignore"), ".git\ndist-package\ndata\n*.db-wal\n*.db-shm\nnode_modules\n");

  if (aot) {
    if (res.source.includes("db_") || res.source.includes("serve_ws")) {
      process.stderr.write("warning: this program uses db_*/serve_ws, which are unavailable in the AOT backend — package with the JS backend for those features\n");
    }
    const { transpileRust } = await import("./rust-transpiler.ts");
    const rs = transpileRust(res.program, res.checker!);
    writeFileSync(join(outDir, "main.rs"), rs);
    const dockerfile = [
      "FROM rust:1-bookworm AS build",
      "WORKDIR /src",
      "COPY main.rs .",
      `RUN rustc --edition 2021 -O -C opt-level=2 -C lto=fat -C codegen-units=1 ${needsUnwind(rs) ? "" : "-C panic=abort "}main.rs -o app`,
      "FROM debian:bookworm-slim",
      "WORKDIR /app",
      "COPY --from=build /src/app ./app",
      ...(hasFrontend ? ["COPY frontend ./frontend"] : []),
      "RUN mkdir -p /app/data",
      `EXPOSE ${port}`,
      'CMD ["./app"]',
      "",
    ].join("\n");
    writeFileSync(join(outDir, "Dockerfile"), dockerfile);
  } else {
    const transpile = await loadTranspile();
    const js = transpile(res.program, res.checker!, { sourceName: basename(file) });
    writeFileSync(join(outDir, "app.mjs"), js);
    const dockerfile = [
      "FROM oven/bun:1",
      "WORKDIR /app",
      "COPY app.mjs ./",
      ...(hasFrontend ? ["COPY frontend ./frontend"] : []),
      "RUN mkdir -p /app/data",
      `EXPOSE ${port}`,
      'CMD ["bun", "run", "app.mjs"]',
      "",
    ].join("\n");
    writeFileSync(join(outDir, "Dockerfile"), dockerfile);
  }

  writeFileSync(join(outDir, "docker-compose.yml"), [
    "services:",
    "  app:",
    "    build: .",
    "    ports:",
    `      - "${port}:${port}"`,
    "    environment:",
    `      - PORT=${port}`,
    "    volumes:",
    "      - ./data:/app/data",
    "    restart: unless-stopped",
    "",
  ].join("\n"));
  writeFileSync(join(outDir, "Procfile"), aot ? "web: ./app\n" : "web: bun run app.mjs\n");
  writeFileSync(join(outDir, "ecosystem.config.cjs"), [
    "// PM2 process file — generated by hattele package",
    "module.exports = {",
    "  apps: [{",
    '    name: "hattele",',
    aot ? '    script: "./app",' : '    script: "./app.mjs",',
    ...(aot ? [] : ['    interpreter: "bun"']),
    "    instances: 1,",
    "    autorestart: true,",
    `    env: { PORT: "${port}", NODE_ENV: "production" },`,
    '    out_file: "./logs/out.log",',
    '    error_file: "./logs/err.log",',
    "  }],",
    "};",
    "",
  ].join("\n"));

  const writeIf = (cond: boolean, rel: string, content: string) => {
    if (!cond) return;
    const dest = join(outDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  };
  const wantAll = platform === "all";
  writeIf(wantAll || platform === "systemd", "systemd/hattele.service", [
    "[Unit]",
    "Description=Hattele server",
    "After=network.target",
    "",
    "[Service]",
    "Type=simple",
    "User=hattele",
    "WorkingDirectory=/opt/hattele",
    aot ? "ExecStart=/opt/hattele/app" : "ExecStart=/usr/local/bin/bun run /opt/hattele/app.mjs",
    `Environment=PORT=${port}`,
    "Restart=always",
    "RestartSec=3",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n"));
  writeIf(wantAll || platform === "windows", "windows/hattele.WinSW.xml", [
    "<service>",
    "  <id>Hattele</id>",
    "  <name>Hattele</name>",
    "  <description>Hattele server</description>",
    "  <executable>%BASE%\\app.exe</executable>",
    "  <workingdirectory>%BASE%</workingdirectory>",
    "  <logpath>%BASE%\\logs</logpath>",
    '  <log mode="roll-by-size">',
    "    <sizeThreshold>10240</sizeThreshold>",
    "    <keepFiles>3</keepFiles>",
    "  </log>",
    '  <onfailure action="restart" delay="5 sec"/>',
    '  <onfailure action="restart" delay="10 sec"/>',
    "</service>",
    "",
  ].join("\n"));
  writeIf(wantAll || platform === "windows", "windows/install-service.ps1", [
    "# Install the Hattele Windows service (run in PowerShell as Administrator).",
    "$ErrorActionPreference = 'Stop'",
    "$exe = Join-Path $PWD.Path 'app.exe'",
    "if (-not (Test-Path $exe)) { throw \"app.exe not found — build it first: hattele build <file.ht> --aot -o app.exe\" }",
    "$winsw = Join-Path $PWD.Path 'hattele.WinSW.exe'",
    "if (Test-Path $winsw) {",
    "  & $winsw install",
    "  & $winsw start",
    "} else {",
    "  Write-Warning 'hattele.WinSW.exe not found: falling back to sc.exe (a console exe may not start as a service without a wrapper like WinSW/NSSM)'",
    "  sc.exe create Hattele binPath= \"`\"$exe`\"\" start= auto",
    "  sc.exe failure Hattele reset= 86400 actions= restart/5000/restart/10000",
    "  sc.exe start Hattele",
    "}",
    "",
  ].join("\n"));
  writeIf(wantAll || platform === "windows", "windows/iis-web.config", [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<!-- IIS reverse-proxy for a Hattele backend on http://localhost:3000 (requires URL Rewrite + ARR) -->",
    '<configuration><system.webServer><rewrite><rules>',
    `  <rule name="HatteleAPI" stopProcessing="true"><match url="^(.*)$" /><action type="Rewrite" url="http://localhost:${port}/{R:1}" /></rule>`,
    "</rules></rewrite></system.webServer></configuration>",
    "",
  ].join("\n"));
  const ecsTask = {
    family: "hattele",
    networkMode: "awsvpc",
    requiresCompatibilities: ["FARGATE"],
    cpu: "256",
    memory: "512",
    executionRoleArn: "arn:aws:iam::REPLACE_ACCOUNT_ID:role/ecsTaskExecutionRole",
    containerDefinitions: [{
      name: "app",
      image: "REPLACE_ME.dkr.ecr.REGION.amazonaws.com/hattele:latest",
      essential: true,
      portMappings: [{ containerPort: port, protocol: "tcp" }],
      environment: [{ name: "PORT", value: String(port) }],
      logConfiguration: { logDriver: "awslogs", options: { "awslogs-group": "/ecs/hattele", "awslogs-region": "REPLACE_ME", "awslogs-stream-prefix": "hattele" } },
      mountPoints: [{ sourceVolume: "data", containerPath: "/app/data", readOnly: false }],
    }],
    volumes: [{ name: "data", efsVolumeConfiguration: { fileSystemId: "REPLACE_ME", transitEncryption: "ENABLED" } }],
  };
  writeIf(wantAll || platform === "aws" || platform === "ecs", "aws/ecs-task-definition.json", JSON.stringify(ecsTask, null, 2) + "\n");
  writeIf(wantAll || platform === "aws" || platform === "ecs", "aws/cloudformation.yaml", [
    "AWSTemplateFormatVersion: '2010-09-09'",
    "Description: Hattele on ECS Fargate (container service with public port)",
    "Parameters:",
    "  ImageURI:",
    "    Type: String",
    "    Description: ECR image URI for the Hattele app",
    `  ContainerPort: { Type: Number, Default: ${port} }`,
    "  DesiredCount: { Type: Number, Default: 1 }",
    "Resources:",
    "  LogGroup:",
    "    Type: AWS::Logs::LogGroup",
    "    Properties: { LogGroupName: /ecs/hattele, RetentionInDays: 30 }",
    "  Cluster:",
    "    Type: AWS::ECS::Cluster",
    "    Properties: { ClusterName: hattele }",
    "  ExecutionRole:",
    "    Type: AWS::IAM::Role",
    "    Properties:",
    "      AssumeRolePolicyDocument:",
    "        Statement: [{ Effect: Allow, Principal: { Service: ecs-tasks.amazonaws.com }, Action: sts:AssumeRole }]",
    "      ManagedPolicyArns: [arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy]",
    "  TaskDefinition:",
    "    Type: AWS::ECS::TaskDefinition",
    "    Properties:",
    "      Family: hattele",
    "      NetworkMode: awsvpc",
    "      RequiresCompatibilities: [FARGATE]",
    "      Cpu: '256'",
    "      Memory: '512'",
    "      ExecutionRoleArn: !GetAtt ExecutionRole.Arn",
    "      ContainerDefinitions:",
    "        - Name: app",
    "          Image: !Ref ImageURI",
    "          Essential: true",
    "          PortMappings: [{ ContainerPort: !Ref ContainerPort, Protocol: tcp }]",
    "          Environment: [{ Name: PORT, Value: !Ref ContainerPort }]",
    "          LogConfiguration:",
    "            LogDriver: awslogs",
    "            Options:",
    "              awslogs-group: !Ref LogGroup",
    "              awslogs-region: !Ref AWS::Region",
    "              awslogs-stream-prefix: hattele",
    "  Service:",
    "    Type: AWS::ECS::Service",
    "    Properties:",
    "      Cluster: !Ref Cluster",
    "      TaskDefinition: !Ref TaskDefinition",
    "      DesiredCount: !Ref DesiredCount",
    "      LaunchType: FARGATE",
    "      NetworkConfiguration:",
    "        AwsvpcConfiguration:",
    "          AssignPublicIp: ENABLED",
    "          SecurityGroups: [!Ref ServiceSG]",
    "  ServiceSG:",
    "    Type: AWS::EC2::SecurityGroup",
    "    Properties:",
    "      GroupDescription: Hattele service port",
    "      SecurityGroupIngress:",
    "        - IpProtocol: tcp",
    "          FromPort: !Ref ContainerPort",
    "          ToPort: !Ref ContainerPort",
    "          CidrIp: 0.0.0.0/0",
    "",
  ].join("\n"));
  writeIf(wantAll || platform === "fly", "fly.toml", [
    'app = "hattele-app"',
    'primary_region = "auto"',
    "",
    "[build]",
    '  dockerfile = "Dockerfile"',
    "",
    "[http_service]",
    `  internal_port = ${port}`,
    "  force_https = true",
    "  auto_stop_machines = false",
    "  min_machines_running = 1",
    "",
  ].join("\n"));
  writeIf(wantAll || platform === "nginx", "nginx/hattele.conf", [
    "# Nginx reverse proxy for a Hattele backend (generated by hattele package)",
    "# Copy to /etc/nginx/sites-available/hattele and symlink into sites-enabled/,",
    "# then: sudo nginx -t && sudo systemctl reload nginx (add TLS with certbot).",
    "server {",
    "    listen 80;",
    "    server_name _;",
    "",
    "    location / {",
    `        proxy_pass http://127.0.0.1:${port};`,
    "        proxy_http_version 1.1;",
    "        proxy_set_header Host $host;",
    "        proxy_set_header X-Real-IP $remote_addr;",
    "        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
    "        proxy_set_header X-Forwarded-Proto $scheme;",
    "        proxy_set_header Upgrade $http_upgrade;",
    '        proxy_set_header Connection "upgrade";',
    "    }",
    "}",
    "",
  ].join("\n"));
  writeIf(wantAll || platform === "shared", ".htaccess", [
    "# Apache SPA fallback for shared hosting (static frontend in this folder).",
    "# For a Node.js app on cPanel/hPanel, the platform routes to app.mjs instead.",
    "RewriteEngine On",
    "RewriteCond %{REQUEST_FILENAME} !-f",
    "RewriteCond %{REQUEST_FILENAME} !-d",
    "RewriteRule ^ index.html [L]",
    "",
  ].join("\n"));
  writeIf(wantAll || platform === "shared", "SHARED-HOSTING.md", [
    "# Shared hosting (Bluehost / Hostinger cPanel & hPanel)",
    "",
    "Classic shared hosting cannot run custom daemons or native binaries. Two supported paths:",
    "",
    "## 1. Node.js app (recommended — full Hattele backend)",
    `1. Upload this whole package folder (app.mjs, frontend/, ecosystem.config.cjs) via File Manager/FTP/Git.`,
    "2. Hostinger hPanel: Websites → Node.js → Create application (Node >= 22), or Bluehost cPanel: Setup Node.js App.",
    `3. Set Application Root to this folder, Startup File to \`app.mjs\`, and environment \`PORT=${port}\` (both panels inject PORT automatically; our \`int(env_or("PORT", ...))\` pattern uses it).`,
    "4. The app serves itself on that port (Bun or Node runtime — app.mjs uses node:http fallback under Node and node:sqlite for the DB on Node >= 22).",
    "5. On VPS plans instead: `pm2 start ecosystem.config.cjs && pm2 save`.",
    "",
    "## 2. Static-only site",
    "Copy `frontend/dist/*` (your React/Angular build output) into `public_html/`. The generated `.htaccess` gives SPA client-routing fallback on Apache. API calls then need a separate backend URL (kept in your frontend config).",
    "",
    "Limits: no root/cron/daemon control on shared plans — for long-running processes use a VPS (see docs/DEPLOY.md, systemd template) or a container cloud.",
    "",
  ].join("\n"));
  writeIf(wantAll || platform === "render", "render.yaml", [
    "services:",
    "  - type: web",
    "    name: hattele-app",
    "    runtime: docker",
    "    dockerfilePath: ./Dockerfile",
    "    envVars:",
    "      - key: PORT",
    `        value: "${port}"`,
    "",
  ].join("\n"));

  writeIf(wantAll || platform === "kubernetes", "k8s/deployment.yaml", [
    "apiVersion: apps/v1",
    "kind: Deployment",
    "metadata:",
    "  name: hattele-app",
    "spec:",
    "  replicas: 1 # SQLite is single-writer: keep 1 replica (or use a read-only DB image per replica)",
    "  selector:",
    "    matchLabels: { app: hattele-app }",
    "  template:",
    "    metadata:",
    "      labels: { app: hattele-app }",
    "    spec:",
    "      containers:",
    "        - name: app",
    "          image: hattele-app:latest # REPLACE with your registry image",
    "          ports:",
    `            - containerPort: ${port}`,
    "          env:",
    `            - { name: PORT, value: "${port}" }`,
    "          resources:",
    "            requests: { cpu: 100m, memory: 128Mi }",
    "            limits: { cpu: 500m, memory: 512Mi }",
    "          readinessProbe:",
    `            httpGet: { path: /, port: ${port} }`,
    "            initialDelaySeconds: 2",
    "          livenessProbe:",
    `            httpGet: { path: /, port: ${port} }`,
    "            initialDelaySeconds: 5",
    "          volumeMounts:",
    "            - { name: data, mountPath: /app/data }",
    "      volumes:",
    "        - name: data",
    "          persistentVolumeClaim:",
    "            claimName: hattele-data",
    "",
  ].join("\n"));
  writeIf(wantAll || platform === "kubernetes", "k8s/service.yaml", [
    "apiVersion: v1",
    "kind: Service",
    "metadata:",
    "  name: hattele-app",
    "spec:",
    "  selector: { app: hattele-app }",
    "  ports:",
    `    - port: 80`,
    `      targetPort: ${port}`,
    "  type: ClusterIP # use LoadBalancer or the Ingress below for public traffic",
    "",
  ].join("\n"));
  writeIf(wantAll || platform === "kubernetes", "k8s/pvc.yaml", [
    "apiVersion: v1",
    "kind: PersistentVolumeClaim",
    "metadata:",
    "  name: hattele-data",
    "spec:",
    "  accessModes: [ReadWriteOnce]",
    "  resources:",
    "    requests:",
    "      storage: 1Gi",
    "",
  ].join("\n"));
  writeIf(wantAll || platform === "kubernetes", "k8s/ingress.yaml", [
    "apiVersion: networking.k8s.io/v1",
    "kind: Ingress",
    "metadata:",
    "  name: hattele-app",
    "  annotations:",
    "    nginx.ingress.kubernetes.io/proxy-read-timeout: \"60\"",
    "spec:",
    "  rules:",
    "    - http:",
    "        paths:",
    "          - path: /",
    "            pathType: Prefix",
    "            backend:",
    "              service:",
    "                name: hattele-app",
    "                port:",
    "                  number: 80",
    "",
  ].join("\n"));
  writeIf(wantAll || platform === "kubernetes", "k8s/kustomization.yaml", [
    "resources:",
    "  - deployment.yaml",
    "  - service.yaml",
    "  - pvc.yaml",
    "#  - ingress.yaml  # uncomment when your cluster has an ingress controller",
    "",
  ].join("\n"));
  if (platform === "static" || wantAll) {
    const distDir = join(srcDir, "frontend", "dist");
    const frontDir = existsSync(distDir) ? distDir : join(srcDir, "frontend");
    if (existsSync(frontDir)) {
      cpSync(frontDir, outDir, { recursive: true });
    } else {
      process.stderr.write("warning: no frontend/ directory found for static package — add your React/Angular build output under frontend/dist\n");
    }
    writeFileSync(join(outDir, "_redirects"), "/* /index.html 200\n");
    writeFileSync(join(outDir, "vercel.json"), JSON.stringify({ rewrites: [{ source: "/(.*)", destination: "/index.html" }] }, null, 2) + "\n");
    writeFileSync(join(outDir, ".nojekyll"), "");
    const indexHtml = join(outDir, "index.html");
    if (existsSync(indexHtml)) writeFileSync(join(outDir, "404.html"), readFileSync(indexHtml, "utf8"));
    const transpileLib = await loadTranspile();
    writeFileSync(join(outDir, "hattele-lib.mjs"), transpileLib(res.program, res.checker!, { sourceName: basename(file), library: true }));
  }

  writeFileSync(join(outDir, "DEPLOY.md"), [
    "# Deploying this Hattele app",
    "",
    `Generated by \`hattele package\` (backend: ${aot ? "AOT Rust" : "JS/Bun"}, port: ${port}).`,
    "Your app should read its port from the environment where the platform requires it:",
    '`let port = int(env_or("PORT", "' + String(port) + '")); serve(port, ...)`',
    "",
    "## Docker (any cloud)",
    "```sh",
    `docker build -t hattele-app ${outDir}`,
    `docker run -d -p ${port}:${port} -v hattele-data:/app/data hattele-app`,
    "```",
    "",
    "## Docker Compose",
    "```sh",
    `cd ${outDir} && docker compose up -d --build`,
    "```",
    "",
    "## Fly.io / Render / Railway / Heroku (container)",
    "- Fly: `fly launch` (uses fly.toml if present) then `fly deploy`, or use the Dockerfile with any container host.",
    "- Render: blueprint from render.yaml, or Web Service → Docker → this Dockerfile; set PORT env to match EXPOSE.",
    "- Railway: deploy the folder; it auto-detects the Dockerfile; set PORT in Variables.",
    "- Heroku: `heroku container:push web && heroku container:release web` (Procfile also provided for slug builds with Bun).",
    "",
    "## AWS",
    "- ECS Fargate: push the image to ECR, then apply aws/cloudformation.yaml (or register aws/ecs-task-definition.json) with your image URI. See docs/DEPLOY.md in the Hattele repo.",
    "- EC2 / Lightsail: build the binary (or copy app.mjs + install Bun), install systemd/hattele.service, enable and start it.",
    "",
    "## Windows hosting",
    "- AOT exe as a service: copy app.exe + windows/hattele.WinSW.xml (+ WinSW exe), run windows/install-service.ps1 as Administrator. Or `hattele service install app.exe`.",
    "- IIS: use windows/iis-web.config reverse-proxy rules (URL Rewrite + ARR) in front of localhost:" + String(port) + ".",
    "",
    "## Static hosting (free plans: Netlify / Vercel / Cloudflare Pages / GitHub Pages)",
    "Upload this package folder as the publish directory. _redirects (Netlify/Cloudflare), vercel.json (Vercel), .nojekyll + 404.html (GitHub Pages) handle SPA routing. Backend APIs cannot run on static-only hosting — deploy the API via Docker/ECS/Fly above and point the frontend at it (same-origin /api in production, dev proxy locally).",
    "",
    "## Kubernetes",
    "kubectl apply -k k8s/  (replace the image placeholder in k8s/deployment.yaml first; SQLite is single-writer, so keep 1 replica on the PVC)",
    "",
    "## Data persistence",
    "SQLite files (db_open) live relative to the working directory. Mount a volume at /app/data and open paths like \"data/app.db\" (WAL mode recommended: PRAGMA journal_mode=WAL).",
    "",
  ].join("\n"));

  if ((platform === "windows" || wantAll) && aot) {
    const { transpileRust } = await import("./rust-transpiler.ts");
    const rs2 = transpileRust(res.program, res.checker!);
    const code = await buildAotBinary(rs2, join(outDir, process.platform === "win32" ? "app.exe" : "app"), res.hash, flags.triple);
    if (code !== 0) {
      process.stderr.write(`warning: AOT binary build failed (see rustc output above); sources and service templates are still in ${outDir}\n`);
    }
  }
  console.log(`packaged -> ${outDir} (platform=${platform}, backend=${aot ? "aot-rust" : "js"}, port=${port})`);
  return 0;
}

async function cmdDeploy(flags: Flags, files: string[]): Promise<number> {
  const platform = flags.platform ?? "docker";
  if (platform === "docker") {
    const code = await cmdPackage({ ...flags, platform: "docker" }, files);
    if (code !== 0) return code;
    const outDir = flags.out ?? join(process.cwd(), "dist-package");
    const ver = spawnSync("docker", ["--version"], { encoding: "utf8" });
    if (ver.error || ver.status !== 0) {
      process.stderr.write(`docker not found — artifacts are ready in ${outDir}; install Docker then run: docker build -t hattele-app ${outDir}\n`);
      return 1;
    }
    const image = flags.image ?? "hattele-app:latest";
    const b = spawnSync("docker", ["build", "-t", image, outDir], { stdio: "inherit" });
    if (b.status === 0) {
      console.log(`built ${image}\nrun: docker run -d --restart unless-stopped -v hattele-data:/app/data ${image} (map the EXPOSEd port with -p)`);
    }
    return b.status ?? 1;
  }
  if (platform === "fly") {
    const code = await cmdPackage({ ...flags, platform: "fly" }, files);
    if (code !== 0) return code;
    const outDir = flags.out ?? join(process.cwd(), "dist-package");
    const ver = spawnSync("flyctl", ["--version"], { encoding: "utf8" });
    if (ver.error || ver.status !== 0) {
      process.stderr.write(`flyctl not found — artifacts are ready in ${outDir}; install flyctl then run: fly deploy (in that folder)\n`);
      return 1;
    }
    const r = spawnSync("flyctl", ["deploy"], { cwd: outDir, stdio: "inherit" });
    return r.status ?? 1;
  }
  const code = await cmdPackage(flags, files);
  if (code !== 0) return code;
  const outDir = flags.out ?? join(process.cwd(), "dist-package");
  console.log(`artifacts ready in ${outDir} — follow DEPLOY.md there to finish the ${platform} deployment`);
  return 0;
}

// ---- The Harness -------------------------------------------------------
// One evaluation loop for every agent: compile -> verify -> mem -> sandboxed
// run (single shot or case-based) -> optional native parity + compile bench.
// Used identically by `hattele harness`, the daemon `harness` method, and
// the MCP `hattele_harness` tool. Always sandboxed on the VM: network, exec
// and fs-writes denied; step/time/memory limits on by default.
// Keep the transpiled-native cache bounded: the newest keep files stay, older
// hash-named scripts are removed (they are reproducible from source).
const NATIVE_CACHE_KEEP = 64;
function pruneNativeCache(dir: string, keep = NATIVE_CACHE_KEEP): void {
  try {
    const mjs = readdirSync(dir).filter((n) => n.endsWith(".mjs"));
    if (mjs.length <= keep) return;
    const rows = mjs.map((n) => {
      const p = join(dir, n);
      let t = 0;
      try { t = statSync(p).mtimeMs; } catch { /* treat as oldest */ }
      return { p, t };
    });
    rows.sort((a, b) => b.t - a.t);
    for (const r of rows.slice(keep)) { try { rmSync(r.p, { force: true }); } catch { /* best effort */ } }
  } catch { /* cache pruning is best effort */ }
}

interface HarnessOpts {
  files?: string[];
  source?: string;
  precompiled?: CompileResult;
  cases?: HarnessCase[];
  input?: string;
  args?: string[];
  native?: boolean;
  denyFs?: boolean;
  bench?: boolean;
  strict?: boolean;
  lenient?: boolean;
  release?: boolean;
  timeoutMs?: number;
  maxSteps?: number;
  maxMemoryBytes?: number;
}

async function runHarnessReport(opts: HarnessOpts): Promise<{ report: any; exitCode: number }> {
  const t0 = performance.now();
  const timeoutMs = opts.timeoutMs ?? 5000;
  const maxSteps = opts.maxSteps ?? 5_000_000;
  const maxMemoryBytes = opts.maxMemoryBytes ?? 64 * 1024 * 1024;
  // An empty cases array means "no cases": fall back to the single-shot run stage.
  const casesIn = opts.cases && opts.cases.length ? opts.cases : undefined;
  const skipped = (reason: string) => ({ pass: null as boolean | null, skipped: true, reason });
  const stages: Record<string, any> = {};
  let res: CompileResult | undefined;
  let compileError: string | null = null;
  try {
    res = opts.precompiled ?? (opts.source !== undefined
      ? compileSource(opts.source, { release: opts.release })
      : compileFiles(opts.files ?? [], { release: opts.release }));
  } catch (e: any) {
    compileError = String(e?.message ?? e);
  }
  const fileLabel = opts.files?.length ? opts.files.join(",") : "(source)";
  if (!res || compileError) {
    stages.compile = { pass: false, error: compileError ?? "compilation failed" };
    stages.verify = skipped("compile failed");
    stages.mem = skipped("compile failed");
    if (casesIn) stages.cases = skipped("compile failed"); else stages.run = skipped("compile failed");
    if (opts.native) stages.parity = skipped("compile failed");
    if (opts.bench) stages.bench = skipped("compile failed");
    const failures = collectFailures(stages);
    return {
      report: { ok: false, verdict: "fail", failures, file: fileLabel, hash: null, durationMs: Math.round((performance.now() - t0) * 100) / 100, version: VERSION, limits: { timeoutMs, maxSteps, maxMemoryBytes }, stages },
      exitCode: 1,
    };
  }
  const fixable = res.diagnostics.filter((d) => d.code === "unused-variable" || d.code === "missing-effect").length;
  stages.compile = {
    pass: res.ok && !res.parseError,
    hash: res.hash,
    compileMs: Math.round(res.ms * 100) / 100,
    diagnostics: res.diagnostics.map((d) => ({ line: d.line, column: d.col, severity: d.level, message: d.msg, code: d.code })),
    compilerErrors: res.compilerErrors,
    parseError: res.parseError ?? null,
    fixableDiagnostics: fixable,
    ...(fixable ? { hint: "run `hattele fix <file>` to auto-fix unused variables and missing effects" } : {}),
  };
  const summary = obligationSummary(res.obligations);
  const verifyPass = res.parseError ? null : (summary.failed === 0 || !!opts.lenient) && (!opts.strict || summary.unknown === 0 || !!opts.lenient);
  stages.verify = res.parseError ? skipped("parse error") : {
    pass: verifyPass,
    summary,
    failed: res.obligations.filter((o) => o.status === "failed").map((o) => ({ kind: o.kind, fn: o.fn, line: o.line, column: o.col, message: o.msg })),
    ...(opts.strict ? { unknown: res.obligations.filter((o) => o.status === "unknown").map((o) => ({ kind: o.kind, fn: o.fn, line: o.line, column: o.col, message: o.msg })) } : {}),
  };
  if (res.program && !res.parseError) {
    try {
      const mem = analyzeMemory(res.program);
      stages.mem = {
        pass: true,
        totals: mem.totals,
        suggestions: mem.suggestions,
        hotFunctions: mem.functions.filter((f) => f.recommendations.length).map((f) => ({ name: f.name, allocations: f.allocations, loopAllocations: f.loopAllocations, clones: f.clones, pushes: f.pushes, recommendations: f.recommendations })),
      };
    } catch (e: any) {
      stages.mem = { pass: false, error: `memory analysis failed: ${String(e?.message ?? e)}` };
    }
  } else {
    stages.mem = skipped("parse error");
  }
  const canRun = !!res.bundle && res.ok && (verifyPass === true);
  const runVM = (input: string, args: string[]): CaseRun & { ms: number; mem: any } => {
    const vm = new VM(res!.bundle!, {
      args, input, release: opts.release,
      denyNet: true, denyFs: !!opts.denyFs, denyFsWrite: true, denyExec: true,
      maxSteps, timeoutMs, maxMemoryBytes,
    });
    const s0 = performance.now();
    try {
      const r = vm.run();
      return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, ms: Math.round((performance.now() - s0) * 100) / 100, mem: vm.memStats() };
    } catch (e: any) {
      return { stdout: vm.stdout, stderr: vm.stderr, exitCode: null, trap: String(e?.message ?? e), ms: Math.round((performance.now() - s0) * 100) / 100, mem: vm.memStats() };
    }
  };
  let parityRuns: { name: string; input: string; args: string[]; raw: CaseRun & { ms: number; mem: any } }[] = [];
  if (casesIn) {
    if (!canRun) {
      stages.cases = { ...skipped(res.bundle ? "verification/compile gate failed" : "no bundle"), total: casesIn.length };
    } else {
      const rawRuns = casesIn.map((c) => runVM(c.input ?? "", c.args ?? []));
      parityRuns = casesIn.map((c, i) => ({ name: c.name, input: c.input ?? "", args: c.args ?? [], raw: rawRuns[i] }));
      const results = casesIn.map((c, i) => {
        const graded = evaluateCase(c, rawRuns[i]);
        const so = truncateText(graded.stdout);
        const se = truncateText(graded.stderr);
        return { ...graded, stdout: so.text, stdoutTruncated: so.truncated, stderr: se.text, stderrTruncated: se.truncated, ms: rawRuns[i].ms, mem: rawRuns[i].mem };
      });
      const passed = results.filter((r) => r.pass).length;
      stages.cases = { pass: passed === results.length, passed, total: results.length, results };
    }
  } else {
    if (!canRun) {
      stages.run = skipped(res.bundle ? "verification/compile gate failed" : "no bundle");
    } else {
      const raw = runVM(opts.input ?? "", opts.args ?? []);
      parityRuns = [{ name: "run", input: opts.input ?? "", args: opts.args ?? [], raw }];
      const so = truncateText(raw.stdout);
      const se = truncateText(raw.stderr);
      stages.run = {
        pass: !raw.trap && raw.exitCode === 0,
        exitCode: raw.exitCode,
        stdout: so.text, stdoutTruncated: so.truncated,
        stderr: se.text, stderrTruncated: se.truncated,
        ...(raw.trap ? { trap: raw.trap } : {}),
        ms: raw.ms, mem: raw.mem,
      };
    }
  }
  if (opts.native) {
    if (!canRun || !parityRuns.length || !res.program || !res.checker) {
      stages.parity = skipped("no runnable VM result to compare");
    } else {
      try {
        const transpile = await loadTranspile();
        const js = transpile(res.program, res.checker, { sourceName: "harness" });
        const dir = join(process.cwd(), ".hattele-native");
        mkdirSync(dir, { recursive: true });
        const file2 = join(dir, `${sha256(js)}.mjs`);
        if (!existsSync(file2)) writeFileSync(file2, js);
        pruneNativeCache(dir);
        // The native run gets the same sandbox env as the VM run.
        const env: Record<string, string | undefined> = {
          ...process.env,
          HATTELE_DENY_NET: "1", HATTELE_DENY_FS_WRITE: "1", HATTELE_DENY_EXEC: "1",
          ...(opts.denyFs ? { HATTELE_DENY_FS: "1" } : {}),
        };
        const nativeTimeout = timeoutMs + 10000;
        const rows = parityRuns.map((p) => {
          const r = spawnSync(runBunCmd(), ["run", file2, ...p.args], { input: p.input, encoding: "utf8", timeout: nativeTimeout, env });
          const nativeStdout = String(r.stdout ?? "");
          const timedOut = !!(r.error && (r.error as any).code === "ETIMEDOUT");
          const failures: string[] = [];
          if (p.raw.trap) failures.push(`vm trapped: ${p.raw.trap}`);
          if (timedOut) failures.push(`native timed out after ${nativeTimeout}ms`);
          else if (r.error) failures.push(`native run error: ${String((r.error as any).message ?? r.error)}`);
          if (!p.raw.trap && !timedOut && r.status !== p.raw.exitCode) failures.push(`native exit code ${r.status} != vm exit code ${p.raw.exitCode}`);
          if (!p.raw.trap && normalizeStdout(nativeStdout) !== normalizeStdout(p.raw.stdout)) failures.push("native stdout differs from VM stdout");
          return {
            name: p.name,
            pass: failures.length === 0,
            vmStdout: truncateText(p.raw.stdout).text,
            nativeStdout: truncateText(nativeStdout).text,
            nativeExitCode: r.status ?? null,
            failures,
          };
        });
        const pass = rows.every((r) => r.pass);
        stages.parity = {
          pass,
          checked: rows.length,
          vmStdout: rows[0].vmStdout,
          nativeStdout: rows[0].nativeStdout,
          nativeExitCode: rows[0].nativeExitCode,
          cases: rows,
          failures: rows.flatMap((r) => r.failures.map((f) => (rows.length > 1 ? `${r.name}: ${f}` : f))),
        };
      } catch (e: any) {
        stages.parity = { pass: false, error: String(e?.message ?? e) };
      }
    }
  }
  if (opts.bench) {
    if (res.parseError) {
      stages.bench = skipped("parse error");
    } else {
      const iters = 10;
      const benchOpts = { release: !!opts.release };
      compileSource(res.source, benchOpts);
      const b0 = performance.now();
      for (let i = 0; i < iters; i++) compileSource(res.source, benchOpts);
      stages.bench = { pass: true, iterations: iters, compileAvgMs: Math.round(((performance.now() - b0) / iters) * 100) / 100, hash: res.hash };
    }
  }
  const failures = collectFailures(stages);
  const ok = failures.length === 0;
  return {
    report: {
      ok, verdict: ok ? "pass" : "fail", failures,
      file: fileLabel, hash: res.hash,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      version: VERSION,
      limits: { timeoutMs, maxSteps, maxMemoryBytes, sandbox: "deny-net,deny-exec,deny-fs-write" },
      stages,
    },
    exitCode: ok ? 0 : 1,
  };
}

async function cmdHarness(flags: Flags, files: string[]): Promise<number> {
  if (!files.length) {
    const pf = projectFiles();
    if (pf) {
      files = pf;
      const lockErr = verifyLockfile(process.cwd());
      if (lockErr) {
        if (flags.json) console.log(JSON.stringify({ ok: false, error: lockErr, stages: {}, failures: ["lock"] }));
        else process.stderr.write(lockErr + "\n");
        return 1;
      }
    }
  }
  if (!files.length) {
    if (flags.json) console.log(JSON.stringify({ ok: false, error: "hattele harness: missing file" }));
    else process.stderr.write("hattele harness: missing file (or a hattele.toml project in this directory)\n");
    return 2;
  }
  let cases: HarnessCase[] | undefined;
  if (flags.casesFile) {
    try {
      cases = validateCases(JSON.parse(readFileSync(flags.casesFile, "utf8")));
    } catch (e: any) {
      if (flags.json) console.log(JSON.stringify({ ok: false, error: `invalid cases file: ${e.message}` }));
      else process.stderr.write(`hattele harness: invalid cases file: ${e.message}\n`);
      return 2;
    }
  }
  let inputText: string | undefined;
  if (flags.input) {
    try { inputText = readFileSync(flags.input, "utf8"); }
    catch (e: any) {
      if (flags.json) console.log(JSON.stringify({ ok: false, error: `cannot read --input file: ${e.message}` }));
      else process.stderr.write(`hattele harness: cannot read --input file: ${e.message}\n`);
      return 2;
    }
  }
  const { report, exitCode } = await runHarnessReport({
    files, cases, input: inputText, args: flags.args,
    native: flags.native, bench: flags.harnessBench,
    strict: flags.strict, lenient: flags.lenient, release: flags.release,
    timeoutMs: flags.timeoutMs ?? undefined, maxSteps: flags.maxSteps ?? undefined, maxMemoryBytes: flags.maxMemoryBytes ?? undefined,
  });
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
    return exitCode;
  }
  const tag = (s: any) => s?.pass === null || s?.pass === undefined ? "SKIP" : s.pass ? "PASS" : "FAIL";
  console.log(`harness: ${report.file}${report.hash ? ` (${report.hash})` : ""}`);
  const c = report.stages.compile;
  console.log(`  compile  ${tag(c)}${c?.pass !== undefined && c?.pass !== null ? ` (${c.compileMs}ms, ${c.diagnostics?.length ?? 0} diagnostics${c.fixableDiagnostics ? `, ${c.fixableDiagnostics} fixable via hattele fix` : ""})` : ` (${c?.error ?? c?.reason ?? ""})`}`);
  const v = report.stages.verify;
  console.log(`  verify   ${tag(v)}${v?.summary ? ` (proved=${v.summary.proved} failed=${v.summary.failed} unknown=${v.summary.unknown})` : ` (${v?.reason ?? ""})`}`);
  const m = report.stages.mem;
  console.log(`  mem      ${tag(m)}${m?.totals ? ` (allocations=${m.totals.allocations} loop_allocations=${m.totals.loopAllocations} clones=${m.totals.clones} suggestions=${m.suggestions.length})` : ""}`);
  if (report.stages.cases) {
    const cs = report.stages.cases;
    console.log(`  cases    ${tag(cs)}${cs.total !== undefined ? ` (${cs.passed}/${cs.total})` : ""}`);
    for (const r of cs.results ?? []) {
      console.log(`    ${r.pass ? "pass" : "FAIL"} ${r.name}${r.failures?.length ? `: ${r.failures.join("; ")}` : ""}`);
    }
  } else if (report.stages.run) {
    const r = report.stages.run;
    console.log(`  run      ${tag(r)}${r.trap ? ` (trap: ${r.trap})` : r.exitCode !== undefined && r.exitCode !== null ? ` (exit ${r.exitCode})` : ""}`);
    if (r.stdout) console.log(r.stdout.trimEnd().split("\n").map((l: string) => `    | ${l}`).join("\n"));
  }
  if (report.stages.parity) {
    const p = report.stages.parity;
    console.log(`  parity   ${tag(p)}${p.failures?.length ? ` (${p.failures.join("; ")})` : p.error ? ` (${p.error})` : ""}`);
  }
  if (report.stages.bench) {
    const b = report.stages.bench;
    console.log(`  bench    ${tag(b)}${b.compileAvgMs !== undefined ? ` (compile avg ${b.compileAvgMs}ms over ${b.iterations})` : ` (${b.reason ?? b.error ?? ""})`}`);
  }
  console.log(`verdict: ${report.ok ? "PASS" : "FAIL"}${report.failures.length ? ` (failed stages: ${report.failures.join(", ")})` : ""} [${report.durationMs}ms]`);
  return exitCode;
}

function cmdMem(flags: Flags, files: string[]): number {
  const file = files[0];
  if (!file) { process.stderr.write("hattele mem: missing file\n"); return 2; }
  let res: CompileResult;
  try { res = compileFiles([file], { release: flags.release }); }
  catch (e: any) { process.stderr.write(`error: ${e.message}\n`); return 1; }
  if (res.parseError) {
    if (flags.json) console.log(JSON.stringify({ ok: false, file, error: res.parseError.msg, line: res.parseError.line, col: res.parseError.col }));
    else process.stderr.write(`${file}:${res.parseError.line}:${res.parseError.col}: error: ${res.parseError.msg}\n`);
    return 1;
  }
  const report = analyzeMemory(res.program);
  if (flags.json) {
    console.log(JSON.stringify({ ok: res.ok, file, ...report }, null, 2));
  } else {
    console.log(`smart memory report: ${file}`);
    console.log(`  allocations=${report.totals.allocations} loop_allocations=${report.totals.loopAllocations} clones=${report.totals.clones} pushes=${report.totals.pushes} capacity_hints=${report.totals.capacityHints} arena_uses=${report.totals.arenaUses} pool_uses=${report.totals.poolUses} string_concats=${report.totals.stringConcats} loop_string_concats=${report.totals.loopStringConcats}`);
    for (const f of report.functions) {
      if (f.allocations || f.clones || f.pushes) {
        console.log(`  ${f.name}: allocations=${f.allocations} loop=${f.loopAllocations} clones=${f.clones} pushes=${f.pushes} capacity_hints=${f.capacityHints} arena=${f.arenaUses} pool=${f.poolUses}`);
      }
      for (const r of f.recommendations) console.log(`  tip: ${r}`);
    }
    if (!report.suggestions.length) console.log("  no allocation hot spots found — add Vec::with_capacity(n) for known sizes, an Arena for bulk-temporary data, or a Pool for reused scratch buffers");
  }
  return res.ok ? 0 : 1;
}

function buildSchema(): any {
  return {
    name: "hattele",
    version: VERSION,
    description: "Rust-like verified systems language for AI agents: contracts + proof obligations (overflow/division/index/ensures/termination/ghost), ownership move checking, taint tracking, synchronous SQLite, HTTP/WebSocket serving, JSON. Backends: checked bytecode VM, JS JIT transpiler (Bun/Node/browser library), Rust AOT.",
    commands: [
      { name: "run", synopsis: "hattele run <file.ht> [--native] [--sandbox] [--deny-net|--deny-fs|--deny-fs-write|--deny-exec] [--max-steps N] [--timeout-ms N] [--max-memory SIZE] [--mem-stats] [--parallel]" },
      { name: "mem", synopsis: "hattele mem <file.ht> [--json]  (smart memory allocation report: hot spots + arena/pool/capacity tips)" },
      { name: "harness", synopsis: "hattele harness <file.ht> [--cases cases.json] [--input in.txt] [--native] [--bench] [--strict] [--lenient] [--timeout-ms N] [--max-steps N] [--max-memory SIZE] [--json]  (agent evaluation loop: compile+verify+mem+sandboxed run/cases, one structured verdict; also daemon method 'harness' and MCP tool hattele_harness)" },
      { name: "profile", synopsis: "hattele profile <file.ht> [--json] [--input f] [--release]  (VM per-function step profile, hottest first)" },
      { name: "clean", synopsis: "hattele clean  (remove .hattele-build/ and .hattele-native/ caches from the current directory)" },
      { name: "completions", synopsis: "hattele completions <bash|zsh|powershell|fish> [-o file]" },
      { name: "remove", synopsis: "hattele remove <dep>  (remove a dependency path from hattele.toml deps)" },
      { name: "lock", synopsis: "hattele lock  (write hattele.lock pinning dep versions + entry hashes; run/check/test verify it)" },
      { name: "audit", synopsis: "hattele audit [--json]  (check deps exist, are version-pinned, and match hattele.lock)" },
      { name: "watch", synopsis: "hattele watch <file.ht> [--run] [--interval ms]  (re-check/re-run on file change)" },
      { name: "check", synopsis: "hattele check <files...> [--json] [--strict] [--parallel]" },
      { name: "verify", synopsis: "hattele verify <file.ht> [--json] [--cert-out cert.json] [--check-cert cert.json]  (--cert-out writes a proof certificate of every obligation; --check-cert compares one against a fresh verification, HMAC key via HATTELE_CERT_KEY)" },
      { name: "test", synopsis: "hattele test <files...> [--native] [--json] [--coverage]" },
      { name: "fuzz", synopsis: "hattele fuzz <file> [--runs N] [--seed N] [--json]" },
      { name: "fmt", synopsis: "hattele fmt <file.ht|-> [--check]" },
      { name: "fix", synopsis: "hattele fix <file.ht>  (auto-fix unused variables + missing effects, then format)" },
      { name: "build", synopsis: "hattele build <file.ht> [-o out] [--exe] [--aot] [--target js|rust|browser|web|wasm] [--ssr] [--library] [--triple <rustc-target>]" },
      { name: "dev", synopsis: "hattele dev <file.ht> [--port 3000] [--host 127.0.0.1] [--no-ssr]  (SSR + hydration + live reload)" },
      { name: "package", synopsis: "hattele package <file> [--platform docker|compose|systemd|windows|aws|ecs|fly|render|nginx|shared|static|kubernetes|all] [--aot] [-o dir]" },
      { name: "deploy", synopsis: "hattele deploy <file> [--platform docker|fly] [--image name:tag]" },
      { name: "service", synopsis: "hattele service install <app.exe> [name] | uninstall [app.exe] [name]  (Windows)" },
      { name: "debug", synopsis: "hattele debug <file.ht>  (break/step/print/continue/quit)" },
      { name: "repl", synopsis: "hattele repl" },
      { name: "serve", synopsis: "hattele serve  (newline JSON-RPC daemon: compile/run/check/verify/format/disasm/symbols/repl_eval)" },
      { name: "mcp", synopsis: "hattele mcp [--sandbox] [--http [--port 3333] [--host H]]  (Model Context Protocol server: hattele_check/run/verify/format/disasm/symbols/repl)" },
      { name: "lsp", synopsis: "hattele lsp  (Language Server over stdio)" },
      { name: "schema", synopsis: "hattele schema  (this document, as JSON)" },
      { name: "doc", synopsis: "hattele doc <file> [-o out.html]" },
      { name: "new", synopsis: "hattele new <name>" },
      { name: "add", synopsis: "hattele add <path>[@x.y.z] [--registry <dir>]  (--registry vendors <dir>/<name>/<version> into .hattele-packages/<name>)" },
      { name: "bench", synopsis: "hattele bench [file] [--json]" },
      { name: "disasm", synopsis: "hattele disasm <file.ht>" },
    ],
    builtins: [...NATIVES],
    stdlibFunctions: ["len", "str", "int", "float", "abs", "min", "max", "sqrt", "pow", "input", "read_line", "args", "exit", "panic", "env", "env_or", "set_env", "time_ms", "sleep_ms", "sleep_async", "now_iso", "random_i64", "read_file", "write_file", "path_exists", "is_dir", "list_dir", "mkdir", "remove_file", "path_join", "path_name", "path_ext", "sha256_hex", "hmac_sha256_hex", "pbkdf2_hex", "password_hash", "password_verify", "secure_compare", "crypto_random_hex", "keygen_hex", "aes_gcm_encrypt", "aes_gcm_decrypt", "pq_keygen", "pq_public", "pq_sign", "pq_verify", "base64_encode", "base64_decode", "gzip_b64", "gunzip_b64", "regex_test", "regex_find", "regex_replace", "run_command", "py_call", "py_run", "npm_call", "http_get", "http_post", "http_get_async", "http_post_async", "json_parse", "json_stringify", "serve", "serve_ws", "ws_connect", "ws_send", "ws_recv_async", "ws_close", "join_all", "db_open", "db_exec", "db_run", "db_query", "db_query_p", "db_close", "respond", "html_response", "json_response", "file_response", "with_header", "with_cors", "static_response", "vec_with_capacity", "map_with_capacity", "arena_new", "arena_alloc", "arena_vec", "arena_string", "arena_used", "arena_count", "arena_reset", "arena_free", "pool_new", "pool_get", "pool_put", "pool_size", "url_encode", "url_decode", "url_query_parse", "url_query_build", "query_get", "csv_parse", "csv_build", "read_bytes", "write_bytes", "append_file", "base64url_encode", "base64url_decode", "jwt_sign", "jwt_verify", "jwt_claims", "parse_cookies", "make_cookie", "log_debug", "log_info", "log_warn", "log_error", "has_flag", "flag_value", "positionals", "money_parse", "money_format", "date_parse_ms", "date_format_ms", "map_get_or", "uuid_v4", "redirect", "ui_text", "ui_attr", "ui_el", "ui_doc", "ui_fragment", "ui_classes", "dom_mount", "dom_set", "dom_text", "dom_value", "dom_attr", "dom_on", "dom_remove", "dom_append", "web_fetch", "signal", "state", "computed", "effect", "use_effect", "batch", "untracked", "el", "text", "fragment", "when", "on", "each", "each_keyed", "field", "number_field", "checkbox", "select_field", "ev_value", "ev_checked", "ev_key", "ev_target", "ev_prevent", "style", "scoped", "route", "router", "link", "navigate", "route_path", "router_mode", "query_fetch", "query_json", "mount", "hydrate", "render_to_string"],
    types: ["i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "usize", "isize", "f32", "f64", "bool", "char", "str", "Vec<T>", "Option<T>", "Result<T, E>", "Map<K, V>", "Json (Null|Bool|Num|Str|Arr|Obj)", "Future<T>", "Db (opaque)", "Ws (opaque)", "Response", "Arena (bulk allocator)", "Pool (buffer pool)", "HashSet<T>", "[T; N]", "[T]", "(A, B)", "&T", "&mut T"],
    smartMemory: {
      capacityHints: ["Vec::with_capacity(n)", "Map::with_capacity(n)", "vec_with_capacity(n)", "map_with_capacity(n)", "v.reserve(n)", "v.capacity()", "v.shrink_to_fit()", "v.clear()"],
      arenas: ["arena_new()", "arena_alloc(a, v)", "arena_vec(a)", "arena_string(a, s)", "arena_used(a)", "arena_count(a)", "arena_reset(a) / arena_free(a)"],
      pools: ["pool_new()", "pool_get(p)", "pool_put(p, v)", "pool_size(p)"],
      runtimeStats: "hattele run --mem-stats (VM backend: live/total/peak bytes, arena bulk-freed bytes, pool reuse counts)",
      staticReport: "hattele mem <file.ht> [--json]",
    },
    harness: {
      description: "Single agent evaluation loop returning one structured verdict {ok, verdict, failures[], stages{compile,verify,mem,run|cases,parity?,bench?}}.",
      surfaces: ["CLI: hattele harness <file.ht> [--cases cases.json] [--input in.txt] [--native] [--bench] [--strict] [--lenient] [limits] [--json]", "daemon: hattele serve method 'harness' {source|path, cases?, input?, args?, native?, bench?, strict?, lenient?, release?, timeoutMs?, maxSteps?, maxMemoryBytes?}", "MCP: hattele_harness tool (same arguments)"],
      caseFormat: "[{name?, input?, args?, expectedStdout?, expectedExitCode?}] — stdout compared after CRLF/trailing-newline normalization; a runtime trap always fails the case; the harness continues with remaining cases; an empty array runs the single-shot `run` stage instead.",
      stages: ["compile (ok, hash, diagnostics[{line,column,severity,message,code}], fixableDiagnostics)", "verify (summary{proved,failed,unknown,total}, failed[])", "mem (smart-memory totals + suggestions)", "run (single sandboxed VM run: exitCode, stdout, trap?, memStats)", "cases (per-case input/args grading + memStats)", "parity (optional --native: JS-backend stdout and exit code == VM for every case, with the same input/args and the same sandbox env)", "bench (optional --bench: warm compile average in the same debug/release mode as the run)"],
      sandboxDefaults: { timeoutMs: 5000, maxSteps: 5000000, maxMemoryBytes: 67108864, capabilities: "deny-net, deny-exec, deny-fs-write (fs reads allowed)" },
    },
    effects: ["fs", "net", "exec"],
    effectDeclaration: '#[effects("fs", "net")] on a fn (or #[unconfined] to allow all)',
    backends: ["vm (checked, reference)", "js (Bun/Node JIT via --native/--exe)", "rust-aot (native binary via --aot)", "browser (library module via --target browser)", "web (browser UI app via --target web)"],
    diagnosticCodes: ["unknown-name", "unknown-function", "unknown-field", "unknown-method", "unknown-variant", "unknown-struct", "unknown-trait", "unknown-edition", "missing-field", "missing-trait-method", "missing-effect", "arity", "return-type", "branch-type", "cond-type", "operand-type", "assert-type", "prove-type", "contract-type", "ghost-type", "assign-immutable", "assign-const", "assign-ref-self", "assign-target", "break-outside", "continue-outside", "non-exhaustive", "empty-match", "use-after-move", "unreachable-arm", "unused-variable", "tainted-sink", "secret-print", "await-non-future"],
  };
}

function cmdSchema(): number {
  console.log(JSON.stringify(buildSchema(), null, 2));
  return 0;
}

function cmdFix(flags: Flags, files: string[]): number {
  const file = files[0];
  if (!file) { process.stderr.write("hattele fix: missing file\n"); return 2; }
  let text = readFileSync(file, "utf8");
  let res: CompileResult;
  try { res = compileFiles([file], { release: flags.release }); }
  catch (e: any) { process.stderr.write(`error: ${e.message}\n`); return 1; }
  if (res.parseError) {
    process.stderr.write(`${file}:${res.parseError.line}:${res.parseError.col}: error: ${res.parseError.msg}\n`);
    return 1;
  }
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") lineStarts.push(i + 1);
  const offsetOf = (line1: number, col1: number) => (lineStarts[line1 - 1] ?? text.length) + Math.max(0, col1 - 1);
  type Edit = { offset: number; remove: number; insert: string };
  const edits: Edit[] = [];
  const linesArr = text.split("\n");
  for (const d of res.diagnostics) {
    if (d.code === "unused-variable") {
      edits.push({ offset: offsetOf(d.line, d.col), remove: 0, insert: "_" });
    } else if (d.code === "missing-effect") {
      const head = d.msg.split(" — declare")[0];
      const missing = head.replace("missing effect(s) ", "").split(",").map((x) => x.trim()).filter(Boolean);
      if (!missing.length) continue;
      const fnNode = collectCheckableFns(res.program).find((f) => f.node.sp?.line === d.line)?.node;
      if (!fnNode) continue;
      const declared = parseEffectsAttr(fnNode.attrs ?? []) ?? [];
      const merged = [...new Set([...declared, ...missing])];
      const mergedText = merged.map((m) => `"${m}"`).join(", ");
      let attrLineIdx = -1;
      for (let li = d.line - 2; li >= 0 && li >= d.line - 6; li--) {
        if ((linesArr[li] ?? "").includes("#[effects(")) { attrLineIdx = li; break; }
      }
      if (attrLineIdx >= 0) {
        const oldLine = linesArr[attrLineIdx];
        const replaced = oldLine.replace(/\(([^)]*)\)/, `(${mergedText})`);
        edits.push({ offset: lineStarts[attrLineIdx], remove: oldLine.length, insert: replaced });
      } else {
        const fnLineText = linesArr[d.line - 1] ?? "";
        const indent = (fnLineText.match(/^\s*/) ?? [""])[0];
        edits.push({ offset: lineStarts[d.line - 1] ?? text.length, remove: 0, insert: `${indent}#[effects(${mergedText})]\n` });
      }
    }
  }
  if (!edits.length) {
    console.log("hattele fix: nothing to fix");
    return 0;
  }
  edits.sort((a, b) => b.offset - a.offset);
  let fixed = text;
  for (const e of edits) fixed = fixed.slice(0, e.offset) + e.insert + fixed.slice(e.offset + e.remove);
  writeFileSync(file, fixed);
  let after: CompileResult;
  try { after = compileFiles([file], { release: flags.release }); }
  catch (e: any) {
    writeFileSync(file, text);
    process.stderr.write(`hattele fix: resulting file failed to compile (${e.message}); reverted\n`);
    return 1;
  }
  if (after.parseError) {
    writeFileSync(file, text);
    process.stderr.write("hattele fix: resulting file has a parse error; reverted\n");
    return 1;
  }
  const remaining = after.diagnostics.filter((d) => d.code === "unused-variable" || d.code === "missing-effect");
  console.log(`fixed ${edits.length} issue(s) in ${file}`);
  return remaining.length ? 1 : 0;
}

function cmdClean(): number {
  const targets = [".hattele-build", ".hattele-native"];
  let removed = 0;
  for (const t of targets) {
    const p = join(process.cwd(), t);
    if (existsSync(p)) {
      rmSync(p, { recursive: true, force: true });
      console.log(`removed ${t}/`);
      removed++;
    }
  }
  if (!removed) console.log("nothing to clean (no .hattele-build/ or .hattele-native/ here)");
  return 0;
}

const HATTELE_COMMANDS = ["run", "check", "verify", "build", "fmt", "test", "fuzz", "doc", "new", "add", "remove", "bench", "disasm", "repl", "debug", "serve", "mcp", "lsp", "schema", "fix", "mem", "harness", "profile", "completions", "clean", "package", "deploy", "service", "dev"];
function completionScript(shell: string): string | null {
  const cmds = HATTELE_COMMANDS.join(" ");
  switch (shell) {
    case "bash":
      return ["# bash completion for hattele (generated by `hattele completions bash`)", "_hattele() {", `  local cmds="${cmds}"`, '  if [[ ${COMP_CWORD} -eq 1 ]]; then COMPREPLY=( $(compgen -W "$cmds" -- "${COMP_WORDS[COMP_CWORD]}") ); fi', "}", "complete -F _hattele hattele", ""].join("\n");
    case "zsh":
      return ["#compdef hattele", "# zsh completion for hattele (generated by `hattele completions zsh`)", "_hattele() {", `  local -a cmds=(${HATTELE_COMMANDS.map((c) => `'${c}'`).join(" ")})`, "  _arguments '1:command:( $cmds[@] )'", "}", "_hattele \"$@\"", ""].join("\n");
    case "powershell":
      return ["# powershell completion for hattele (generated by `hattele completions powershell`)", `Register-ArgumentCompleter -CommandName hattele -ScriptBlock { param($wordToComplete) ${JSON.stringify(cmds)} -split ' ' | Where-Object { $_ -like "$wordToComplete*" } }`, ""].join("\n");
    case "fish":
      return [`# fish completion for hattele (generated by \`hattele completions fish\`)`, `complete -c hattele -f -a "${cmds}"`, ""].join("\n");
    default:
      return null;
  }
}
function cmdCompletions(flags: Flags, files: string[]): number {
  const shell = (files[0] ?? "bash").toLowerCase();
  const script = completionScript(shell);
  if (!script) {
    process.stderr.write(`hattele completions: unknown shell '${shell}' (expected bash, zsh, powershell, or fish)\n`);
    return 2;
  }
  if (flags.out) {
    mkdirSync(dirname(resolve(flags.out)), { recursive: true });
    writeFileSync(flags.out, script);
    console.log(`wrote ${flags.out} (${shell} completions for hattele)`);
  } else {
    process.stdout.write(script);
  }
  return 0;
}

function cmdRemove(dep: string): number {
  const tomlPath = join(process.cwd(), "hattele.toml");
  if (!existsSync(tomlPath)) { process.stderr.write("hattele remove: no hattele.toml in this directory\n"); return 1; }
  const text = readFileSync(tomlPath, "utf8");
  const proj = parseProjectToml(text);
  if (!proj.deps.includes(dep)) {
    process.stderr.write(`hattele remove: '${dep}' is not in deps (${proj.deps.join(", ") || "empty"})\n`);
    return 1;
  }
  const remaining = proj.deps.filter((d) => d !== dep);
  const line = `deps = [${remaining.map((d) => JSON.stringify(d)).join(", ")}]`;
  const updated = text.replace(/^\s*deps\s*=\s*\[[^\]]*\]/m, line);
  writeFileSync(tomlPath, updated === text ? text.replace(/\s*$/, "") + `\n${line}\n` : updated);
  console.log(`removed ${dep} from hattele.toml deps`);
  return 0;
}

async function cmdProfile(flags: Flags, files: string[]): Promise<number> {
  if (!files.length) {
    const pf = projectFiles();
    if (pf) { files = pf; const lockErr = verifyLockfile(process.cwd()); if (lockErr) { process.stderr.write(lockErr + "\n"); return 1; } }
  }
  const file = files[0];
  if (!file) { process.stderr.write("hattele profile: missing file\n"); return 2; }
  let res: CompileResult;
  try { res = compileFiles(files, { release: flags.release }); }
  catch (e: any) { process.stderr.write(`error: ${e.message}\n`); return 1; }
  printDiagnostics(res, file);
  if (!gate(res, flags, file)) return 1;
  const inputText = flags.input ? readFileSync(flags.input, "utf8") : undefined;
  const vm = new VM(res.bundle!, { args: flags.args, input: inputText, release: flags.release, ...vmOptsFromFlags(flags), profile: true });
  let trap: string | null = null;
  let exitCode = 0;
  try {
    const r = vm.run();
    exitCode = r.exitCode;
    if (!flags.json) { process.stdout.write(r.stdout); process.stderr.write(r.stderr); }
  } catch (e: any) {
    trap = String(e?.message ?? e);
    if (!flags.json) { process.stdout.write(vm.stdout); process.stderr.write(vm.stderr); }
  }
  const profile = vm.profileStats();
  const totalSteps = profile.reduce((s, p) => s + p.steps, 0);
  if (flags.json) {
    console.log(JSON.stringify({
      ok: !trap && exitCode === 0, file, hash: res.hash,
      stdout: vm.stdout, stderr: vm.stderr, exitCode: trap ? null : exitCode, trap,
      mem: vm.memStats(), totalSteps, profile,
    }, null, 2));
  } else {
    for (const p of profile.slice(0, 20)) process.stderr.write(`  ${p.fn} ${p.steps}\n`);
    process.stderr.write(`profile: total_steps=${totalSteps} functions=${profile.length} (top ${Math.min(20, profile.length)} shown)\n`);
    if (trap) process.stderr.write(`error: ${trap}\n`);
  }
  return trap ? 1 : exitCode;
}

function cmdNew(name: string): number {
  const dir = resolve(name);
  mkdirSync(dir, { recursive: true });
  const main = join(dir, "main.ht");
  if (existsSync(main)) { process.stderr.write(`error: ${main} already exists\n`); return 1; }
  writeFileSync(main, [
    `// ${basename(dir)} — a Hattele program`,
    `#[total]`,
    `fn add(a: i64, b: i64) -> i64`,
    `    requires { a >= -1000000 && a <= 1000000 && b >= -1000000 && b <= 1000000 }`,
    `    ensures { result == a + b }`,
    `{`,
    `    a + b`,
    `}`,
    ``,
    `fn main() {`,
    `    println!("{} + {} = {}", 2, 3, add(2, 3));`,
    `}`,
    ``,
  ].join("\n"));
  writeFileSync(join(dir, "hattele.toml"), `# Hattele project\nname = "${basename(dir)}"\nentry = "main.ht"\n`);
  console.log(`created ${dir} (run: hattele run ${join(dir, "main.ht")})`);
  return 0;
}

async function cmdBenchJson(): Promise<number> {
  const hello = `fn main() { println!("hi {}", 1 + 2); }`;
  const fibSrc = `
    #[total]
    fn fib(n: i64) -> i64 requires { n >= 0 } decreases { n } ensures { result >= 0 } {
      if n < 2 { n } else { fib(n - 1) + fib(n - 2) }
    }
    fn main() { println!("{}", fib(10)); }
  `;
  const gen200 = (() => {
    let s = "";
    for (let i = 0; i < 200; i++) s += `fn f${i}(x: i64) -> i64 requires { x >= 0 && x <= 1000000 } ensures { result >= 0 } { if x > 100 { x * 2 + ${i} - 1 } else { x * 2 + ${i} } }\n`;
    return s + `fn main() { println!("{}", f0(21)); }\n`;
  })();
  const timed = (src: string, iters: number) => {
    compileSource(src);
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) compileSource(src);
    return (performance.now() - t0) / iters;
  };
  const cliPath = fileURLToPath(new URL("./cli.ts", import.meta.url));
  const helloPath = fileURLToPath(new URL("../examples/hello.ht", import.meta.url));
  const tc = performance.now();
  const cold = spawnSync(process.execPath, ["run", cliPath, "check", helloPath, "--json"], { encoding: "utf8" });
  const coldCliMs = performance.now() - tc;
  if (cold.status !== 0) { console.log(JSON.stringify({ ok: false, error: "cold check failed" })); return 1; }
  const loopSrc = `
    fn main() {
      let mut total: i64 = 0;
      let mut i: i64 = 0;
      while i < 1000000 { total += i % 97; i += 1; }
      println!("{}", total);
    }`;
  const loopRes = compileSource(loopSrc);
  if (!loopRes.ok || !loopRes.bundle) { console.log(JSON.stringify({ ok: false, error: "loop compile failed" })); return 1; }
  const vm = new VM(loopRes.bundle, {});
  const tv = performance.now();
  const vr = vm.run();
  const vmMs = performance.now() - tv;
  const transpile = await loadTranspile();
  const dir = join(process.cwd(), ".hattele-native");
  mkdirSync(dir, { recursive: true });
  const nf = join(dir, "bench-json.mjs");
  writeFileSync(nf, transpile(loopRes.program!, loopRes.checker!));
  const tn = performance.now();
  const nr = spawnSync(findBun(), ["run", nf], { encoding: "utf8" });
  const nativeMs = performance.now() - tn;
  console.log(JSON.stringify({
    ok: nr.status === 0,
    coldCliMs,
    warmCompileMs: { hello: timed(hello, 50), fib: timed(fibSrc, 50), generated200Fns: timed(gen200, 20) },
    runtime: { vmLoop1e6Ms: vmMs, vmOutput: vr.stdout.trim(), nativeSubprocessMs: nativeMs, nativeOutput: String(nr.stdout ?? "").trim() },
    obligations: obligationSummary(loopRes.obligations),
    version: VERSION,
  }, null, 2));
  return nr.status === 0 ? 0 : 1;
}

async function cmdBench(flags: Flags, file?: string): Promise<number> {
  if (flags.json) return cmdBenchJson();
  const { spawnSync: sp } = await import("node:child_process");
  void sp;
  const src = file && existsSync(file) ? readFileSync(file, "utf8") : `
fn fib(n: i64) -> i64 requires { n >= 0 && n <= 80 } decreases { n } {
    if n < 2 { n } else { fib(n - 1) + fib(n - 2) }
}
fn main() {
    let mut total: i64 = 0;
    let mut i: i64 = 0;
    while i < 1000000 {
        total += i % 97;
        i += 1;
    }
    println!("total={} fib20={}", total, fib(20));
}
`;
  // cold in-process compile
  const t0 = performance.now();
  const res = compileSource(src);
  const coldMs = performance.now() - t0;
  if (!res.ok || !res.bundle) { process.stderr.write("bench: compile failed\n"); printDiagnostics(res, "bench"); return 1; }
  for (let i = 0; i < 3; i++) compileSource(src); // warmup JIT
  const N = 50;
  const tw = performance.now();
  for (let i = 0; i < N; i++) compileSource(src);
  const warmPer = (performance.now() - tw) / N;
  const vm = new VM(res.bundle, {});
  const tr = performance.now();
  const runRes = vm.run();
  const runMs = performance.now() - tr;
  // JS baseline for the numeric loop
  const tj = performance.now();
  let total = 0;
  for (let i = 0; i < 1000000; i++) total += i % 97;
  const fib = (n: number): number => (n < 2 ? n : fib(n - 1) + fib(n - 2));
  const f20 = fib(20);
  const jsMs = performance.now() - tj;
  console.log("Hattele benchmark");
  console.log(`  cold in-process compile (parse+check+verify+bytecode): ${coldMs.toFixed(2)} ms`);
  console.log(`  warm compile per iteration (daemon-style, ${N} iters):  ${warmPer.toFixed(3)} ms`);
  console.log(`  obligations: ${JSON.stringify(obligationSummary(res.obligations))}`);
  console.log(`  VM run: ${runMs.toFixed(2)} ms  output: ${runRes.stdout.trim()}`);
  console.log(`  equivalent hand-written JS loop+fib: ${jsMs.toFixed(2)} ms (total=${total} fib20=${f20})`);
  return 0;
}

const HELP = `Hattele ${VERSION} — Rust-like systems language with mathematical verification, built for AI coding agents.

Usage:
  hattele run <file.ht> [--release] [--strict] [--no-verify] [--native] [--input file] [-- args...]   (--native: JIT backend)
  hattele check <files...> [--json] [--strict]
  hattele verify <file.ht> [--json] [--cert-out cert.json] [--check-cert cert.json]
  hattele build <file.ht> -o <out> [--exe] [--aot] [--target js|rust|browser|web|wasm] [--ssr] [--triple T] [--release]   (--exe: JS bundle; --aot: rustc native; browser: library module; web: browser UI app; web --ssr: SSR server + client; wasm: WASI binary)
  hattele dev <file.ht> [--port 3000] [--host 127.0.0.1] [--no-ssr]   (SSR + hydration + live-reload dev server for Hattele UI apps)
  hattele fmt <file.ht | -> [--check]
  hattele repl
  hattele debug <file.ht>  interactive VM debugger (break/step/print)
  hattele disasm <file.ht>
  hattele serve            agent daemon: newline-delimited JSON-RPC on stdio
  hattele mcp              MCP server (Model Context Protocol) for any MCP client
  hattele mcp --http       same over Streamable HTTP at http://127.0.0.1:3333/mcp (sandboxed)
  hattele lsp              Language server (LSP) for editors
  hattele test <files...>  run #[test] functions [--native] [--json]
  hattele fuzz <file>      fuzz fuzz_case(x) with mutated seeds [--runs N] [--seed N]
  hattele package <file>   generate deployment artifacts [--platform docker|compose|systemd|windows|aws|fly|render|all] [--aot] [-o dir]
  hattele deploy <file>    package + docker build (or fly deploy) [--platform docker|fly] [--image name:tag]
  hattele service ...      install/uninstall a Windows service (Windows only)
  hattele schema           machine-readable language schema (JSON, for agents)
  hattele fix <file>       auto-fix unused vars + missing effects, then format-ready
  hattele mem <file>       smart memory allocation report (arena/pool/capacity tips) [--json]
  hattele harness <file>   agent evaluation loop: compile+verify+mem+sandboxed run/cases verdict [--cases cases.json] [--native] [--bench] [--json]
  hattele profile <file>   VM step profile per function (top hot spots) [--json]
  hattele clean            remove build caches (.hattele-build/, .hattele-native/)
  hattele completions <bash|zsh|powershell|fish> [-o file]
  hattele remove <dep>     remove a dependency from hattele.toml
  hattele lock             write hattele.lock (dep versions + entry hashes)
  hattele audit [--json]   verify deps against hattele.lock
  hattele watch <file>     re-check (or --run) on file change [--interval ms]
  hattele doc <file>       generate HTML API documentation
  hattele add <path>       add a dependency path to hattele.toml
  hattele new <name>
  hattele bench [file.ht]
  hattele --version
`;

export async function main(argv: string[]): Promise<number> {
  const [cmdRaw, ...rest] = argv;
  if (!cmdRaw || cmdRaw === "--help" || cmdRaw === "-h" || cmdRaw === "help") { console.log(HELP); return 0; }
  if (cmdRaw === "--version" || cmdRaw === "-V" || cmdRaw === "version") { console.log(`hattele ${VERSION}`); return 0; }
  const flags = parseFlags(rest);
  const cmd = cmdRaw;
  switch (cmd) {
    case "run": return cmdRun(flags, flags.files);
    case "check": return cmdCheck(flags, flags.files);
    case "verify": return cmdVerify(flags, flags.files);
    case "fmt": return cmdFmt(flags, flags.files);
    case "build": return cmdBuild(flags, flags.files);
    case "dev": return cmdDev(flags, flags.files);
    case "disasm": return cmdDisasm(flags, flags.files);
    case "repl": return cmdRepl();
    case "debug": return cmdDebug(flags, flags.files);
    case "serve": return cmdServe();
    case "mcp": return cmdMcp(flags);
    case "new": return flags.files[0] ? cmdNew(flags.files[0]) : (process.stderr.write("hattele new: missing name\n"), 2);
    case "add": return flags.files[0] ? cmdAdd(flags.files[0], flags.registry) : (process.stderr.write("hattele add: missing path\n"), 2);
    case "lock": return cmdLock();
    case "audit": return cmdAudit(flags);
    case "watch": return cmdWatch(flags, flags.files);
    case "test": return cmdTest(flags, flags.files);
    case "doc": return cmdDoc(flags, flags.files);
    case "lsp": { const m = await import("./lsp.ts"); return m.runLsp(); }
    case "bench": return cmdBench(flags, flags.files[0]);
    case "fuzz": return cmdFuzz(flags, flags.files);
    case "package": return cmdPackage(flags, flags.files);
    case "deploy": return cmdDeploy(flags, flags.files);
    case "service": return cmdService(flags, flags.files);
    case "schema": return cmdSchema();
    case "fix": return cmdFix(flags, flags.files);
    case "mem": return cmdMem(flags, flags.files);
    case "harness": return cmdHarness(flags, flags.files);
    case "clean": return cmdClean();
    case "completions": return cmdCompletions(flags, flags.files);
    case "profile": return cmdProfile(flags, flags.files);
    case "remove": return flags.files[0] ? cmdRemove(flags.files[0]) : (process.stderr.write("hattele remove: missing dep name\n"), 2);
    default:
      // bare file path: hattele file.ht
      if (!cmd.startsWith("-") && (cmd.endsWith(".ht") || existsSync(cmd))) {
        return cmdRun({ ...flags, files: [cmd, ...flags.files] }, [cmd, ...flags.files]);
      }
      process.stderr.write(`hattele: unknown command '${cmd}'\n\n${HELP}`);
      return 2;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => process.exit(code)).catch((e) => {
    process.stderr.write(`error: ${e?.stack ?? e}\n`);
    process.exit(1);
  });
}
