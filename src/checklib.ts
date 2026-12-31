// Property-based testing + exhaustive model checking for `hattele test`.
//
// - `#[proptest]` functions take generated inputs: prop_int(lo, hi),
//   prop_str(alphabet, maxLen), prop_bool(), prop_vec_i64(lo, hi, maxLen)
//   provide case values (recorded by the host during the run), and
//   `check_property(template, runs, seed)` runs a test body over generated
//   inputs, shrinking the first failure to a minimal counterexample.
// - `check_model(width, depth, step, invariant)` exhaustively explores a
//   finite state space (BFS over step(state, action) for action in
//   0..width, up to depth), verifying the invariant on every reachable
//   state and reporting the shortest counterexample trace.
//
// The runner is host-side (VM execution in cmdTest); the builtins below are
// implemented in vm.ts / transpiler.ts / rust-transpiler.ts preludes via a
// shared protocol: prop_* calls append {kind, ...} descriptors to
// globalThis.__hattelePropSpecs (or return the placeholder 0), and
// check_property/check_model dispatch back into the host runner which is
// injected as globalThis.__hatteleCheckHost. In AOT/browser contexts without
// a host the functions trap with a clear message.

export interface PropSpec {
  kind: "int" | "str" | "bool" | "vec";
  lo?: number;
  hi?: number;
  alphabet?: string;
  maxLen?: number;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function genValue(spec: PropSpec, rand: () => number): number | string | boolean | number[] {
  switch (spec.kind) {
    case "int": {
      const lo = spec.lo ?? -100;
      const hi = spec.hi ?? 100;
      return lo + Math.floor(rand() * (hi - lo + 1));
    }
    case "bool":
      return rand() < 0.5;
    case "vec": {
      const lo = spec.lo ?? -10;
      const hi = spec.hi ?? 10;
      const maxLen = spec.maxLen ?? 6;
      const n = Math.floor(rand() * (maxLen + 1));
      const out: number[] = [];
      for (let i = 0; i < n; i++) out.push(lo + Math.floor(rand() * (hi - lo + 1)));
      return out;
    }
    case "str":
    default: {
      const alphabet = spec.alphabet && spec.alphabet.length ? spec.alphabet : "abc";
      const maxLen = spec.maxLen ?? 8;
      const n = Math.floor(rand() * (maxLen + 1));
      let s = "";
      for (let i = 0; i < n; i++) s += [...alphabet][Math.floor(rand() * [...alphabet].length)] ?? "a";
      return s;
    }
  }
}

export type ShrinkTarget = number | string | boolean | number[];

// Shrink candidates in "simpler" order. Each candidate is strictly simpler
// than the input (smaller absolute value / shorter / closer to zero), so
// iterated shrinking always terminates.
export function shrinkCandidates(target: ShrinkTarget): ShrinkTarget[] {
  if (typeof target === "number") {
    const out: ShrinkTarget[] = [0];
    let v = Math.trunc(target / 2);
    while (v !== 0) { out.push(v); v = Math.trunc(v / 2); }
    if (target > 0) out.push(target - 1);
    else if (target < 0) out.push(target + 1);
    return [...new Set(out)].filter((x) => x !== target);
  }
  if (typeof target === "boolean") return [false].filter((x) => x !== target);
  if (typeof target === "string") {
    const out: ShrinkTarget[] = [""];
    for (let n = Math.floor(target.length / 2); n >= 1; n = Math.floor(n / 2)) {
      out.push(target.slice(0, n));
      if (n === 1) break;
    }
    if (target.length > 1) out.push(target.slice(0, -1));
    return [...new Set(out)].filter((x) => x !== target);
  }
  const out: ShrinkTarget[] = [[]];
  for (let n = Math.floor(target.length / 2); n >= 1; n = Math.floor(n / 2)) {
    out.push(target.slice(0, n));
    if (n === 1) break;
  }
  if (target.length > 0) out.push(target.slice(0, -1));
  out.push(...target.map((v, i) => target.map((x, j) => (j === i ? Math.trunc(x / 2) : x))));
  const seen = new Set<string>();
  return out.filter((x) => {
    const key = JSON.stringify(x);
    if (key === JSON.stringify(target) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface PropFailure {
  input: ShrinkTarget;
  error: string;
}

export interface PropResult {
  ok: boolean;
  runs: number;
  seed: number;
  failure?: PropFailure;
}

// runCase(values) must return true when the property holds, false or a
// thrown error string when it fails.
export function runProperty(
  specs: PropSpec[],
  runs: number,
  seed: number,
  runCase: (values: ShrinkTarget[]) => boolean | string,
): PropResult {
  const rand = mulberry32(seed);
  for (let r = 0; r < runs; r++) {
    const values = specs.map((s) => genValue(s, rand));
    let verdict: boolean | string;
    try { verdict = runCase(values); }
    catch (e: any) { verdict = String(e?.message ?? e); }
    if (verdict !== true) {
      const error = verdict === false ? "property returned false" : String(verdict);
      // shrink each input component in turn (single-value properties are the
      // common case; multi-value shows the failing tuple, minimized jointly
      // by iterating components).
      let best = [...values];
      const fails = (trial: ShrinkTarget[]): boolean => {
        let v2: boolean | string;
        try { v2 = runCase(trial); }
        catch (e: any) { v2 = String(e?.message ?? e); }
        return v2 !== true;
      };
      let improved = true;
      let guard = 0;
      while (improved && guard++ < 64) {
        improved = false;
        for (let i = 0; i < best.length; i++) {
          // numeric shortcut: if the failure is monotone in this component
          // (common for bounds), binary-search the smallest failing value.
          if (typeof best[i] === "number") {
            const cur = best[i] as number;
            const loBound = 0;
            const trialAt = (v: number) => { const t = [...best]; t[i] = v; return fails(t); };
            if (cur > loBound && trialAt(loBound)) {
              let lo = loBound;
              let hi = cur;
              while (hi - lo > 1) {
                const mid = lo + Math.floor((hi - lo) / 2);
                if (trialAt(mid)) hi = mid; else lo = mid;
              }
              if (hi !== cur) { const t = [...best]; t[i] = hi; best = t; improved = true; continue; }
            }
          }
          for (const cand of shrinkCandidates(best[i])) {
            const trial = [...best];
            trial[i] = cand;
            if (fails(trial)) {
              if (JSON.stringify(trial[i]) !== JSON.stringify(best[i])) { best = trial; improved = true; }
              break;
            }
          }
        }
      }
      return { ok: false, runs: r + 1, seed, failure: { input: best.length === 1 ? best[0] : (best as any), error } };
    }
  }
  return { ok: true, runs, seed };
}

export interface ModelResult {
  ok: boolean;
  states: number;
  maxDepth: number;
  counterexample?: { trace: number[]; state: ShrinkTarget; invariantError: string };
}

// BFS over step(state, action) for action in 0..width-1, depth-capped.
// States are compared by JSON encoding; the first invariant failure returns
// the shortest action trace reaching it.
export function runModelCheck(opts: {
  width: number;
  maxDepth: number;
  initial: ShrinkTarget;
  step: (state: any, action: number) => any;
  invariant: (state: any) => boolean | string;
}): ModelResult {
  const { width, maxDepth } = opts;
  const seen = new Set<string>();
  const keyOf = (s: any) => JSON.stringify(s);
  const initial = opts.initial;
  const checkInv = (state: any): string | null => {
    let v: boolean | string;
    try { v = opts.invariant(state); }
    catch (e: any) { return String(e?.message ?? e); }
    return v === true ? null : v === false ? "invariant returned false" : String(v);
  };
  let invErr = checkInv(initial);
  if (invErr !== null) return { ok: false, states: 1, maxDepth: 0, counterexample: { trace: [], state: initial, invariantError: invErr } };
  seen.add(keyOf(initial));
  let frontier: { state: any; trace: number[] }[] = [{ state: initial, trace: [] }];
  let states = 1;
  for (let depth = 0; depth < maxDepth; depth++) {
    const next: { state: any; trace: number[] }[] = [];
    for (const node of frontier) {
      for (let a = 0; a < width; a++) {
        let ns: any;
        try { ns = opts.step(node.state, a); }
        catch { continue; }
        const k = keyOf(ns);
        if (seen.has(k)) continue;
        seen.add(k);
        states++;
        const trace = [...node.trace, a];
        invErr = checkInv(ns);
        if (invErr !== null) return { ok: false, states, maxDepth: depth + 1, counterexample: { trace, state: ns, invariantError: invErr } };
        next.push({ state: ns, trace });
      }
    }
    frontier = next;
    if (!frontier.length) break;
  }
  return { ok: true, states, maxDepth };
}
