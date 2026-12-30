// Proofs that the command line tool keeps between runs: one line per function with the hash of
// everything the answers depend on, a checksum, and the obligations as JSON. A run parses only the
// lines it needs and appends only what it proved itself, so reading costs less than proving again.
// The file is in the user's home and not in the project: a project that somebody else made cannot
// bring its own "proofs" along.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Obligation } from "./checker.ts";

/** When the file would get longer than this, only what the running program used is kept. */
const LIMIT = 1 << 20;
/** Proofs that together took less time than this are not worth writing down. */
const WORTH_MS = 2;

const hash = (...parts: (string | Uint8Array)[]) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest("base64").slice(0, 12);
};

/** Changes with every change of the compiler, so that a new verifier never repeats an old answer. */
function compilerStamp(): string {
  const read = (file: string) => readFileSync(new URL(file, import.meta.url));
  try { return hash(...["checker", "flow", "types", "signatures", "patterns", "parser", "lexer"].map((f) => read(`./${f}.ts`))); } catch { /* not the source tree */ }
  try { return hash(read("")); } catch { /* not one script either */ }
  const s = statSync(process.execPath); // one binary with everything in it
  return hash(`${process.execPath} ${s.size} ${s.mtimeMs}`);
}

export class ProofFile {
  /** Key to checksum and JSON: what the file holds, read when somebody asks, and what this run proved. */
  private lines: Map<string, string> | null = null;
  /** What was asked for since the file was last written anew. */
  private used = new Set<string>();
  private fresh = "";
  private size = 0;
  private spent = 0;
  private saved = 0;
  private stamp = "";

  constructor(private file: string) {}
  private load(): Map<string, string> {
    const lines = new Map<string, string>();
    this.stamp = compilerStamp();
    let text = "";
    try { text = readFileSync(this.file, "utf8"); } catch { /* nothing proved yet */ }
    this.size = text.length;
    if (text && !text.endsWith("\n")) this.fresh = "\n"; // a run was stopped while it wrote
    for (const l of text.split("\n")) if (l.startsWith(this.stamp)) { const i = l.indexOf(" "); lines.set(l.slice(0, i), l.slice(i + 1)); }
    process.on("exit", () => this.save(true));
    return lines;
  }
  get(name: string): Obligation[] | undefined {
    this.lines ??= this.load();
    const key = this.stamp + name, line = this.lines.get(key), json = line?.slice(13);
    if (json === undefined || line!.slice(0, 12) !== hash(key, json)) return undefined;
    this.used.add(key);
    return JSON.parse(json);
  }
  set(name: string, list: Obligation[], ms: number): void {
    this.lines ??= this.load();
    const key = this.stamp + name, json = JSON.stringify(list), line = `${hash(key, json)} ${json}`;
    this.lines.set(key, line);
    this.used.add(key);
    this.fresh += `${key} ${line}\n`;
    this.spent += ms;
  }
  /** Write down what is new, at most once a second. */
  save(now = false): void {
    if (!this.fresh || this.spent < WORTH_MS || (!now && Date.now() - this.saved < 1000)) return;
    this.saved = Date.now();
    const text = this.fresh;
    this.fresh = "";
    try {
      if (!this.size) mkdirSync(dirname(this.file), { recursive: true });
      this.size += text.length;
      if (this.size <= LIMIT) appendFileSync(this.file, text);
      else this.rewrite();
    } catch { /* the next run proves it again */ }
  }
  private rewrite(): void {
    const lines = new Map([...this.used].map((key) => [key, this.lines!.get(key)!]));
    const text = [...lines].map(([key, line]) => `${key} ${line}\n`).join(""), part = `${this.file}.${process.pid}`;
    this.lines = lines;
    this.used.clear();
    this.size = text.length;
    try { writeFileSync(part, text); renameSync(part, this.file); }
    catch { rmSync(part, { force: true }); } // another run has the file open
  }
}
