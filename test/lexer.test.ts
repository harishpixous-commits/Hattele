import { describe, expect, test } from "bun:test";
import { Lexer } from "../src/lexer.ts";

function toks(src: string) {
  const lx = new Lexer();
  return { lx, list: lx.tokenize(src) };
}
function kinds(src: string) { return toks(src).list.map((t) => t.t); }

describe("lexer", () => {
  test("keywords, idents, operators", () => {
    const { lx, list } = toks("let mut x = 1 + 2;");
    expect(list.map((t) => t.t)).toEqual(["let", "mut", "id", "=", "num", "+", "num", ";", "eof"]);
    expect(lx.sym(list[2].v)).toBe("x");
    expect(list[4].v).toBe(1);
  });

  test("floats vs ranges", () => {
    expect(kinds("1.5")).toEqual(["num", "eof"]);
    expect(toks("1.5").list[0].v).toBe(1.5);
    expect(kinds("1..10")).toEqual(["num", "..", "num", "eof"]);
    expect(kinds("0..=9")).toEqual(["num", "..=", "num", "eof"]);
    expect(kinds("1e3")).toEqual(["num", "eof"]);
    expect(toks("1e3").list[0].v).toBe(1000);
  });

  test("hex/binary/underscore numbers", () => {
    expect(toks("0xff").list[0].v).toBe(255);
    expect(toks("0b1010").list[0].v).toBe(10);
    expect(toks("1_000_000").list[0].v).toBe(1000000);
  });

  test("strings with escapes and unicode", () => {
    const { list } = toks(`"a\\n\\t\\"q\\" \\u{41} \\u{1F600}"`);
    expect(list[0].v).toBe("a\n\t\"q\" A \u{1F600}");
  });

  test("raw strings", () => {
    expect(toks(`r#"a "b" c"#`).list[0].v).toBe(`a "b" c`);
  });

  test("chars", () => {
    expect(toks("'a'").list[0].t).toBe("char");
    expect(toks("'\\n'").list[0].v).toBe("\n");
    expect(toks("'\\u{1F600}'").list[0].v).toBe("\u{1F600}");
  });

  test("comments incl. nested block comments", () => {
    expect(kinds("// hi\n/* a /* b */ c */ 42")).toEqual(["num", "eof"]);
  });

  test("line continuation in strings", () => {
    expect(toks(`"abc \\\n   def"`).list[0].v).toBe("abc def");
  });

  test("compount operators and arrows", () => {
    expect(kinds("a += 1; b <<= 2; c->d")).toContain("+=");
    expect(kinds("a += 1; b <<= 2")).toContain("<<=");
    expect(kinds("fn f() -> i64")).toEqual(["fn", "id", "(", ")", "->", "id", "eof"]);
  });

  test("macros tokens", () => {
    expect(kinds('println!("hi")')).toEqual(["id", "!", "(", "str", ")", "eof"]);
  });

  test("unterminated string errors with position", () => {
    expect(() => toks('"abc')).toThrow();
  });
});
