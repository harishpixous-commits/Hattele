// Signals, computed values and effects: the same on the VM and in JavaScript as in the simple model of
// fuzz_signals.ts. test/ui.test.ts runs such a program natively too.
import { describe, expect, test } from "bun:test";
import { compileSource } from "../src/cli.ts";
import { fuzzSignals } from "./fuzz_signals.ts";
import { jsOutcome, outcome, plain } from "./helpers.ts";

async function both(source: string): Promise<string> {
  const res = compileSource(source);
  expect([...res.diagnostics.filter((d) => d.level === "error"), ...res.compilerErrors, res.parseError].filter(Boolean)).toEqual([]);
  const out = plain(outcome(res));
  expect(plain(await jsOutcome(res))).toBe(out);
  return out;
}

describe("signals", () => {
  test("random programs print what the model says", async () => {
    let printed = 0;
    for (let seed = 0; seed < 12; seed++) {
      const { text, out } = fuzzSignals(seed * 1000, 30);
      expect(await both(text)).toBe(out);
      printed += out.length;
    }
    expect(printed).toBeGreaterThan(20000);
  }, 60000);

  test("an effect runs at once, in the order in which effects were made, and only when a value is another one", async () => {
    expect(await both(`fn main() {
      let a = signal(1);
      let b = signal(1);
      let low = computed(|| { println!("low"); min(a.get(), 3) });
      let first = effect(|| { println!("first {}", low.get()); if a.get() == 4 { b.set(9); } });
      let second = effect(|| println!("second {} {}", a.get(), b.get()));
      a.set(4);
      println!("-");
      a.set(5);
      println!("- the same value");
      a.set(5);
      b.set(9);
      println!("- there and back");
      batch(|| { a.set(1); a.set(5); });
      println!("- stopped");
      second.stop();
      a.set(7);
    }`)).toBe("low\nfirst 1\nsecond 1 1\nlow\nfirst 3\nsecond 4 9\n-\nlow\nfirst 3\nsecond 5 9\n- the same value\n- there and back\n- stopped\nlow\nfirst 3\n");
  });

  test("an effect inside another one ends when that one runs again", async () => {
    expect(await both(`fn main() {
      let open = signal(true);
      let list = signal(vec![1, 2]);
      effect(|| {
        println!("outer {}", open.get());
        if open.get() {
          effect(|| println!("inner {}", list.get().len()));
          untracked(|| { effect(|| println!("lasting {}", list.get().len())); });
        }
      });
      list.update(|l| { let mut r = l; r.push(3); r });
      open.set(false);
      list.set(vec![]);
    }`)).toBe("outer true\ninner 2\nlasting 2\ninner 3\nlasting 3\nouter false\nlasting 0\n");
  });

  test("what cannot work ends with an error that says why", async () => {
    const wrong = async (body: string) => (await both(`fn main() { let n = signal(1); ${body} }`)).split("\n").findLast((l) => l.startsWith("error"));
    expect(await wrong("effect(|| n.set(n.get() + 1));")).toBe("error: effects do not come to an end: one has run 100 times");
    expect(await wrong("let m = signal(1); effect(|| m.set(n.get() + 1)); effect(|| n.set(m.get() + 1));")).toBe("error: effects do not come to an end: one has run 100 times");
    expect(await wrong("let c = computed(|| n.get()); c.set(2);")).toBe("error: computed signal is read-only; use .get()");
  });

  test("a long chain of effects and computed values is no endless one", async () => {
    expect(await both(`fn main() {
      let steps: Vec<Signal<int>> = (0..300).map(|i| signal(0)).collect();
      for i in 1..300 { let (from, to) = (steps[i - 1], steps[i]); effect(|| to.set(from.get() + 1)); }
      steps[0].set(10);
      println!("{}", steps[299].get());
      let mut top = computed(|| steps[0].get());
      for i in 0..200 { let below = top; top = computed(|| below.get() + 1); }
      steps[0].set(1);
      println!("{}", top.get());
    }`)).toBe("309\n201\n");
  });
});
