// Random programs with signals, computed values and effects, and what they have to print.
//
// That is said by a model without subscriptions, clocks or lists of who has to run: after every change it
// asks every effect, in the order in which they were made, whether one of the values that it has read is
// another one now. It is slow and simple; the runtimes have to do the same with less work.

/** What the names in a piece of code stand for: those of the block, then those around it. */
type Names = Record<string, any>;
interface Code { text: string; run(names: Names): any }
export interface SignalProgram { text: string; out: string }

/** What can be read. `at` changes with every new value: of a list nobody can say whether it is the same. */
class Source {
  at = 0;
  constructor(public value?: any) {}
  ask(): void {}
  seen() { return typeof this.value === "object" ? { at: this.at } : this.value; }
}
const same = (a: any, b: any) => (typeof a === "object" && typeof b === "object" ? a.at === b.at : a === b);
/** What reads: it knows what it has read, and with which value it has done so first. */
interface Reader { reads: Map<Source, any>; made: Effect[] }
const outdated = (r: Reader) => { for (const [s, seen] of r.reads) { s.ask(); if (!same(s.seen(), seen)) return true; } return false; };

class Effect implements Reader {
  reads = new Map<Source, any>();
  made: Effect[] = [];
  stopped = false;
  runs = 0;
  constructor(readonly body: () => void) {}
  stop() { this.stopped = true; this.reads.clear(); for (const e of this.made.splice(0)) e.stop(); }
}
class Computed extends Source implements Reader {
  reads = new Map<Source, any>();
  made: Effect[] = [];
  constructor(readonly model: Model, readonly body: () => any) { super(); }
  override ask() {
    if (this.at && !outdated(this)) return;
    this.value = this.model.held(() => this.model.runs(this, this.body));
    this.at++;
  }
}
class Model {
  out = "";
  reader: Reader | null = null;
  effects: Effect[] = [];
  private holds = 0;
  print(text: string) { this.out += text + "\n"; if (this.out.length > 4000) throw new TooLong(); }
  read(s: Source) { s.ask(); if (this.reader && !this.reader.reads.has(s)) this.reader.reads.set(s, s.seen()); return s.value; }
  untracked(f: () => any) { const before = this.reader; this.reader = null; const v = f(); this.reader = before; return v; }
  runs(r: Reader, f: () => any) {
    for (const e of r.made.splice(0)) e.stop();
    r.reads = new Map();
    const before = this.reader;
    this.reader = r;
    const v = f();
    this.reader = before;
    return v;
  }
  set(s: Source, x: any) { const old = s.value; s.value = x; if (typeof x === "object" || old !== x) { s.at++; this.settle(); } }
  held(f: () => any) { this.holds++; const v = f(); this.holds--; this.settle(); return v; }
  effect(body: () => void) {
    const e = new Effect(body);
    this.reader?.made.push(e);
    this.effects.push(e);
    this.held(() => this.runs(e, body));
    return e;
  }
  settle() {
    if (this.holds) return;
    for (const e of this.effects) e.runs = 0;
    this.holds++;
    for (let e; (e = this.effects.find((e) => !e.stopped && outdated(e))); ) {
      if (++e.runs > 100) throw new TooLong();
      this.runs(e, e.body);
    }
    this.holds--;
  }
}
class TooLong extends Error {}

class Gen {
  readonly m = new Model();
  private readonly numbers: string[] = [];
  private readonly lists: string[] = [];
  private readonly computed: string[] = [];
  private readonly texts: string[] = [];
  private readonly stops: string[] = [];
  private count = 0;
  private depth = 0;
  constructor(private seed: number) {}

  private rnd(n: number) { this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0; return Math.floor((this.seed / 2 ** 32) * n); }
  private pick<T>(list: T[]): T { return list[this.rnd(list.length)]!; }
  private name(kind: string) { return `${kind}${this.count++}`; }

  /** Reads something, so that the reader hears of it, or without that. */
  private read(): Code {
    const { m } = this, k = this.rnd(12), quiet = this.rnd(6) === 0, how = quiet ? "peek" : "get";
    const [name, rest, of]: [string, string, (v: any) => number] =
      k < 5 || (k < 8 && !this.computed.length) ? [this.pick(this.numbers), "", (v) => v]
      : k < 8 ? [this.pick(this.computed), "", (v) => v]
      : k < 10 ? [this.pick(this.lists), ".len()", (v) => v.length]
      : [this.pick(this.texts), ".len()", (v) => v.length];
    return { text: `${name}.${how}()${rest}`, run: (at) => { const s = at[name]; return of(quiet ? m.untracked(() => m.read(s)) : m.read(s)); } };
  }
  private expr(deep = 0): Code {
    const k = this.rnd(deep > 2 ? 5 : 11);
    if (k < 4) return this.read();
    if (k < 5) { const n = this.rnd(10); return { text: `${n}`, run: () => n }; }
    const a = this.expr(deep + 1), b = this.expr(deep + 1);
    if (k < 8) return { text: `(${a.text} + ${b.text}) % 10`, run: (at) => (a.run(at) + b.run(at)) % 10 };
    if (k < 9) return { text: `untracked(|| ${a.text})`, run: (at) => this.m.untracked(() => a.run(at)) };
    const c = this.expr(deep + 1), n = this.rnd(8);
    return { text: `(if ${a.text} > ${n} { ${b.text} } else { ${c.text} })`, run: (at) => (a.run(at) > n ? b.run(at) : c.run(at)) };
  }
  private block(size: number): Code {
    const list: Code[] = [];
    // What a block makes has a name only there.
    const names = [this.computed, this.stops].map((l) => [l, l.length] as const);
    this.depth++;
    for (let i = 0; i < size; i++) list.push(this.stmt());
    this.depth--;
    for (const [l, n] of names) l.length = n;
    return { text: `{ ${list.map((s) => s.text).join(" ")} }`, run: (around) => { const at = Object.create(around); for (const s of list) s.run(at); } };
  }
  private effect(): Code {
    const { m } = this, tag = `e${this.count++}`, a = this.expr(), more = this.block(this.depth > 2 ? 0 : this.pick([0, 0, 1, 1, 2]));
    return { text: `effect(|| { println!("${tag} {}", ${a.text}); ${more.text} })`, run: (at) => m.effect(() => { m.print(`${tag} ${a.run(at)}`); more.run(at); }) };
  }
  private stmt(): Code {
    const { m } = this, k = this.rnd(20);
    if (k < 6) {
      const name = this.pick(this.numbers), a = this.expr();
      if (this.rnd(3)) return { text: `${name}.set(${a.text});`, run: (at) => m.set(at[name], a.run(at)) };
      return { text: `${name}.update(|x| (x + ${a.text}) % 10);`, run: (at) => { const s = at[name]; m.set(s, (s.value + a.run(at)) % 10); } };
    }
    if (k < 8) {
      const name = this.pick(this.lists), a = this.expr();
      if (this.rnd(2)) return { text: `${name}.set(vec![0; ${a.text}]);`, run: (at) => m.set(at[name], Array(a.run(at)).fill(0)) };
      return { text: `${name}.update(|l| { let mut r = l; r.push(${a.text}); r });`, run: (at) => { const s = at[name]; m.set(s, [...s.value, a.run(at)]); } };
    }
    if (k < 9) { const name = this.pick(this.texts), a = this.expr(); return { text: `${name}.set("x".repeat(${a.text}));`, run: (at) => m.set(at[name], "x".repeat(a.run(at))) }; }
    if (k < 11 && this.depth < 4) { const b = this.block(1 + this.rnd(4)); return { text: `batch(|| ${b.text});`, run: (at) => m.held(() => b.run(at)) }; }
    if (k < 12 && this.depth < 4) { const a = this.expr(1), n = this.rnd(8), b = this.block(1); return { text: `if ${a.text} > ${n} ${b.text}`, run: (at) => { if (a.run(at) > n) b.run(at); } }; }
    if (k < 13 && this.stops.length) { const name = this.pick(this.stops); return { text: `${name}.stop();`, run: (at) => at[name].stop() }; }
    if (k < 15) return this.makes();
    if (k < 17 && this.depth < 4) return this.keeps();
    const a = this.expr();
    return { text: `println!("{}", ${a.text});`, run: (at) => m.print(`${a.run(at)}`) };
  }
  /** An effect that lasts until something stops it, or, inside another one, until that runs again. */
  private keeps(): Code {
    const { m } = this, e = this.effect();
    if (this.rnd(6) === 0) return { text: `untracked(|| { ${e.text}; });`, run: (at) => m.untracked(() => e.run(at)) };
    const name = this.name("h");
    this.stops.push(name);
    return { text: `let ${name} = ${e.text};`, run: (at) => (at[name] = e.run(at)) };
  }
  /** A computed value that says when it is computed. */
  private makes(): Code {
    const { m } = this, name = this.name("c"), a = this.expr();
    this.computed.push(name);
    return { text: `let ${name} = computed(|| { println!("${name}"); ${a.text} });`, run: (at) => (at[name] = new Computed(m, () => { m.print(name); return a.run(at); })) };
  }
  /** The body of a function. It runs as soon as it is written, so that one that runs for ever can be left out. */
  body(size: number): SignalProgram | null {
    const lines: string[] = [], names: Names = Object.create(null), step = (c: Code) => { lines.push(c.text); c.run(names); };
    const signal = (kind: string[], of: string, text: string, value: any) => {
      const name = this.name(of);
      kind.push(name);
      step({ text: `let ${name} = signal(${text});`, run: (at) => (at[name] = new Source(value)) });
    };
    try {
      for (let i = 0; i < 3; i++) { const n = this.rnd(10); signal(this.numbers, "s", `${n}`, n); }
      signal(this.lists, "l", "vec![1, 2]", [1, 2]);
      signal(this.texts, "t", '"ab"', "ab");
      for (let i = 0; i < size; i++) step(i < size / 3 ? this.pick([() => this.makes(), () => this.keeps(), () => this.keeps()])() : this.stmt());
    } catch (e) { if (e instanceof TooLong) return null; throw e; }
    return { text: lines.map((l) => `    ${l}\n`).join(""), out: this.m.out };
  }
}

/** A program of `count` functions, one after the other. */
export function fuzzSignals(seed: number, count: number, size = 14): SignalProgram {
  const bodies: SignalProgram[] = [];
  for (let s = seed; bodies.length < count; s++) { const b = new Gen(s * 7919 + 13).body(size); if (b) bodies.push(b); }
  return {
    text: `${bodies.map((b, i) => `fn t${i}() {\n${b.text}}\n`).join("")}fn main() {\n${bodies.map((_, i) => `    println!("- ${i}"); t${i}();\n`).join("")}}\n`,
    out: bodies.map((b, i) => `- ${i}\n${b.out}`).join(""),
  };
}
