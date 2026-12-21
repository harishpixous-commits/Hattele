import { describe, expect, test } from "bun:test";
import { Lexer } from "../src/lexer.ts";
import { parseSource } from "../src/parser.ts";

function parse(src: string) {
  const lx = new Lexer();
  return parseSource(lx.tokenize(src), lx);
}

describe("parser", () => {
  test("fn with contracts and attributes", () => {
    const prog = parse(`
      #[total]
      pub fn max(x: i64, y: i64) -> i64
          requires { x >= 0 }
          ensures { result >= x }
          decreases { x }
      { if x < y { y } else { x } }
    `);
    const fn = prog.items[0];
    expect(fn.k).toBe("fn");
    expect(fn.name).toBe("max");
    expect(fn.attrs).toContain("total");
    expect(fn.contracts.requires).toHaveLength(1);
    expect(fn.contracts.ensures).toHaveLength(1);
    expect(fn.contracts.decreases).not.toBeNull();
  });

  test("struct with ghost field, enum, impl, trait", () => {
    const prog = parse(`
      struct Even { n: i64, ghost even: { n % 2 == 0 } }
      enum Shape { Circle(i64), Rect { w: i64, h: i64 }, Dot }
      trait Show { fn show(&self) -> str; }
      impl Show for Even { fn show(&self) -> str { "even" } }
      impl Even { fn new() -> Even { Even { n: 0 } } }
    `);
    expect(prog.items.map((i: any) => i.k)).toEqual(["struct", "enum", "trait", "impl", "impl"]);
    expect(prog.items[0].fields[1].ghost).not.toBeNull();
    expect(prog.items[1].variants).toHaveLength(3);
    expect(prog.items[2].items[0].body).toBeNull();
  });

  test("match arms with patterns, ranges, guards", () => {
    const prog = parse(`
      fn f(x: i64) -> i64 {
        match x {
          0 | 1 => 10,
          2..=9 => 20,
          n if n > 100 => 30,
          _ => 40,
        }
      }
    `);
    const m = prog.items[0].body.tail;
    expect(m.k).toBe("match");
    expect(m.arms).toHaveLength(4);
    expect(m.arms[0].pats).toHaveLength(2);
    expect(m.arms[2].guard).not.toBeNull();
  });

  test("closures, ranges, casts, try", () => {
    const prog = parse(`
      fn f(v: Vec<i64>) -> i64 {
        let g = |x: i64| x * 2;
        let r = 0..v.len();
        let y = 3.7 as i64;
        g(y)
      }
    `);
    const body = prog.items[0].body;
    expect(body.stmts[0].init.k).toBe("closure");
    expect(body.stmts[1].init.k).toBe("range");
    expect(body.stmts[2].init.k).toBe("cast");
  });

  test("nested generics type", () => {
    const prog = parse(`fn f(x: Vec<Vec<i64>>) -> Option<Vec<Result<i64, str>>> { None }`);
    expect(prog.items[0].params[0].ty.name).toBe("Vec");
    expect(prog.items[0].ret.name).toBe("Option");
  });

  test("macro calls and prove!", () => {
    const prog = parse(`
      fn f(x: i64) -> i64 {
        prove! { x >= 0 };
        println!("x={}", x);
        x
      }
    `);
    const body = prog.items[0].body;
    expect(body.stmts[0].expr.k).toBe("prove");
    expect(body.stmts[1].expr.k).toBe("macro");
  });

  test("crate inner attribute vs item attribute", () => {
    const prog = parse(`#![total]\nfn f() {}`);
    expect(prog.crateAttrs).toContain("total");
    expect(prog.items[0].attrs).toEqual([]);
    const prog2 = parse(`#[total]\nfn f() {}`);
    expect(prog2.crateAttrs).toEqual([]);
    expect(prog2.items[0].attrs).toContain("total");
  });

  test("loops with invariant and decreases annotations", () => {
    const prog = parse(`
      fn f(mut n: i64) -> i64 {
        while n > 0 invariant { n >= 0 } decreases { n } { n -= 1; }
        loop invariant { true } { break; }
        n
      }
    `);
    const w = prog.items[0].body.stmts[0].expr;
    expect(w.k).toBe("while");
    expect(w.invariant).not.toBeNull();
    expect(w.decreases).not.toBeNull();
  });
});
