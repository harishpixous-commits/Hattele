// Pages of web apps: what src/ui.ts draws, keeps and takes over. The DOM is the one of dom.ts, and where
// there is a browser the random pages are drawn there too.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compileSource } from "../src/cli.ts";
import { FILE_TYPES } from "../src/host.ts";
import { runtime, transpile } from "../src/transpiler.ts";
import { type Element, Event, openWindow } from "./dom.ts";
import { findBrowser } from "./helpers.ts";
import { type PageChecks, pageChecks } from "./page_checks.ts";

const CHECKED = "__signal __Signal_get __Signal_set __text __fragment __each __each_keyed __field __number_field __checkbox __select_field __el __on __group __render_to_string __hydrate __mount".split(" ");

describe("random pages", () => {
  test("a page that is drawn again looks like a new one, keeps its nodes and moves as few as possible", async () => {
    const { names, document, errors } = openWindow();
    const ui = new Function(...Object.keys(names), `${runtime(CHECKED.join(" "), true)}\nreturn { ${CHECKED.join(", ")} };`)(...Object.values(names));
    const r = await pageChecks(ui, document, Event, 7, 3000, false);
    expect([...r.wrong, ...errors]).toEqual([]);
    expect(r.pages).toBeGreaterThan(15000);
    expect(r.moves).toBeGreaterThan(1000);
    expect(r.clicks).toBeGreaterThan(1000);
  }, 60000);

  test("the same in a real browser, also where it reads the HTML of the server in another way than that was meant", () => {
    const browser = findBrowser();
    if (!browser) return;
    const dir = mkdtempSync(join(tmpdir(), "ht-pages-"));
    try {
      const code = `${runtime(CHECKED.join(" "), true)}
        const checks = ${pageChecks.toString()}, ui = { ${CHECKED.join(", ")} }, out = [];
        try { for (const wild of [false, true]) out.push(await checks(ui, document, Event, 7, 400, wild)); } catch (e) { out.push({ wrong: [String(e && e.stack)] }); }
        document.body.textContent = "RESULT " + JSON.stringify(out) + " END";`;
      const file = join(dir, "page.html");
      writeFileSync(file, `<!doctype html><meta charset="utf-8"><body><script type="module">${code.replace(/<\/script/g, "<\\/script")}</script></body>`);
      const r = spawnSync(browser, ["--headless=new", "--disable-gpu", "--no-sandbox", `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=60000", "--dump-dom", pathToFileURL(file).href], { encoding: "utf8", timeout: 60000 });
      const found = /RESULT (.*) END/s.exec(r.stdout ?? "")?.[1]?.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
      expect(found, `${r.stdout}\n${r.stderr}`).toBeDefined();
      const results: PageChecks[] = JSON.parse(found!);
      expect(results.flatMap((x) => x.wrong)).toEqual([]);
      for (const x of results) expect(x.pages).toBeGreaterThan(2000);
    } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* the browser is still closing */ } }
  }, 90000);
});

const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<any>;
interface Answer { status: number; text: string }
/** Compiles an app and opens it. `ask` answers what it asks the network for. */
async function open(app: string, { address, html = "", ask }: { address?: string; html?: string; ask?: (url: string, how: any) => Answer | Promise<Answer> } = {}) {
  const res = compileSource(`fn at(k: str, v: str) -> Map<str, str> { let mut m: Map<str, str> = Map::new(); m.insert(k, v); m }\nfn no() -> Map<str, str> { Map::new() }\n${app}`, { noBundle: true });
  expect([...res.diagnostics.filter((d) => d.level === "error"), ...res.compilerErrors, res.parseError].filter(Boolean)).toEqual([]);
  const js = transpile(res.program!, res.checker!, { web: true, sourceMap: false });
  const { names, document, errors, history, location } = openWindow(address), said: string[] = [], asked: string[] = [];
  for (const id of ["app", "other"]) { const root = document.createElement("div"); root.id = id; document.body.appendChild(root); }
  const root = document.getElementById("app")!;
  root.innerHTML = html;
  const fetch = async (url: string, how: any) => {
    asked.push(`${how.method} ${url}${how.body === undefined ? "" : ` ${how.body}`}`);
    const { status, text } = await ask!(url, how);
    return { ok: status >= 200 && status < 300, status, text: async () => text };
  };
  const all = { ...names, console: { ...names.console, log: (s: string) => { said.push(s); } }, fetch, process: undefined };
  const inside = await new AsyncFunction(...Object.keys(all), `${js}\nreturn { ui: typeof __ui === "undefined" ? null : __ui };`)(...Object.values(all));
  const by = (id: string): Element => { const e = document.getElementById(id); if (!e) throw new Error(`no #${id} in ${root.innerHTML}`); return e; };
  /** All that waits has happened. */
  const rest = async () => { for (let i = 0; i < 20; i++) await null; };
  await rest();
  return {
    document, history, location, errors, asked, root, by, rest, ui: inside.ui,
    /** The page as it is now, and what the program has printed since the last time. */
    html: () => root.innerHTML, text: () => root.textContent, said: () => said.splice(0),
    async click(id: string, init: Record<string, any> = {}) { by(id).dispatchEvent(new Event("click", { bubbles: true, button: 0, ...init })); await rest(); },
    async type(id: string, value: string, badInput = false) {
      const e = by(id);
      e.focus();
      e.value = value;
      e.validity.badInput = badInput;
      e.dispatchEvent(new Event("input", { bubbles: true }));
      await rest();
    },
    async change(id: string, set: (e: Element) => void) { set(by(id)); by(id).dispatchEvent(new Event("change", { bubbles: true })); await rest(); },
  };
}

describe("components", () => {
  test("a state belongs to its place in the program, or to the key of a list", async () => {
    const page = await open(`
      fn counter(name: str) -> View {
          let n = state(0);
          on(el("b", at("id", name.clone()), vec![text(format!("{}:{} ", name, n.get()))]), "click", |e| n.update(|x| x + 1))
      }
      fn app(first: Signal<bool>, order: Signal<Vec<str>>) -> View {
          fragment(vec![
              when(first.get(), || counter("first")),
              counter("second"),
              each_keyed(order.get(), |k| k, |k| counter(k)),
              on(el("i", at("id", "flip"), vec![]), "click", |e| first.set(!first.get())),
              on(el("i", at("id", "turn"), vec![]), "click", |e| order.set(vec!["c", "a", "b"])),
              on(el("i", at("id", "less"), vec![]), "click", |e| order.set(vec!["c", "b"])),
              on(el("i", at("id", "all"), vec![]), "click", |e| order.set(vec!["a", "b", "c"])),
          ])
      }
      fn main() {
          let first = signal(true);
          let order = signal(vec!["a", "b", "c"]);
          mount("#app", || app(first, order));
      }`);
    expect(page.text()).toBe("first:0 second:0 a:0 b:0 c:0 ");
    for (const id of ["first", "second", "second", "a", "c", "c", "c"]) await page.click(id);
    expect(page.text()).toBe("first:1 second:2 a:1 b:0 c:3 ");
    const nodes = ["second", "a", "b", "c"].map(page.by);
    await page.click("flip");
    expect(page.text()).toBe("second:2 a:1 b:0 c:3 ");
    await page.click("turn");
    expect(page.text()).toBe("second:2 c:3 a:1 b:0 ");
    expect(["second", "a", "b", "c"].map(page.by)).toEqual(nodes);
    await page.click("flip"); // what was gone starts anew
    expect(page.text()).toBe("first:0 second:2 c:3 a:1 b:0 ");
    await page.click("less");
    await page.click("all");
    expect(page.text()).toBe("first:0 second:2 a:0 b:0 c:3 ");
    expect(page.errors).toEqual([]);
  });

  test("each route has states of its own, whatever their type", async () => {
    const page = await open(`
      fn numbers() -> View { let n = state(1); on(el("p", at("id", "n"), vec![text(str(n.get() + 1))]), "click", |e| n.set(n.get() * 10)) }
      fn words() -> View { let w = state("ab"); on(el("p", at("id", "w"), vec![text(w.get().to_uppercase())]), "click", |e| w.set(w.get() + "c")) }
      fn user(id: str) -> View { let seen = state(vec![id.clone()]); el("p", at("id", "u"), vec![text(id + " " + str(seen.get().len()))]) }
      fn app() -> View {
          fragment(vec![
              link("/", at("id", "to-n"), vec![]), link("words", at("id", "to-w"), vec![]), link("/user/7?x=1", at("id", "to-u"), vec![]), link("/தமிழ்/அ ஆ", at("id", "to-t"), vec![]),
              router(vec![
                  route("*", |p| text("nothing at " + p.get("*").unwrap_or("?"))),
                  route("/", |p| numbers()),
                  route("/words", |p| words()),
                  route("/user/:id", |p| user(p.get("id").unwrap_or("?"))),
                  route("/தமிழ்/:letter", |p| text(p.get("letter").unwrap_or("?"))),
              ]),
          ])
      }
      fn main() { mount("#app", app); }`);
    expect(page.text()).toBe("2");
    await page.click("n");
    expect(page.text()).toBe("11");
    await page.click("to-w");
    expect([page.text(), page.location.href]).toEqual(["AB", "http://app.test/words"]);
    await page.click("w");
    expect(page.text()).toBe("ABC");
    await page.click("to-u");
    expect([page.text(), page.location.search]).toEqual(["7 1", "?x=1"]);
    await page.click("to-t");
    expect(page.text()).toBe("அ ஆ");
    page.history.back();
    page.history.back();
    await page.rest();
    expect([page.text(), page.location.pathname]).toEqual(["AB", "/words"]);
    page.history.back();
    await page.rest();
    expect(page.text()).toBe("2");
    expect(page.document.left).toEqual([]); // the browser has loaded no other page
    expect(page.errors).toEqual([]);
  });

  test("effects of a component run after the drawing, and end with it", async () => {
    const page = await open(`
      fn watch(name: str, n: Signal<int>) -> View {
          let twice = state(0);
          use_effect(|| { println!("{} saw {}", name, n.get()); twice.set(n.get() * 2); effect(|| println!("{} inner {}", name, n.get())); });
          text(format!("[{} {}]", name, twice.get()))
      }
      fn app(a: Signal<bool>, n: Signal<int>) -> View {
          println!("draw");
          fragment(vec![
              when(a.get(), || watch("a", n)), watch("b", n),
              on(el("i", at("id", "flip"), vec![]), "click", |e| a.set(!a.get())),
              on(el("i", at("id", "more"), vec![]), "click", |e| { n.update(|x| x + 1); n.update(|x| x + 1); }),
          ])
      }
      fn main() { let a = signal(true); let n = signal(1); mount("#app", || app(a, n)); println!("mounted"); }`);
    // What the effect of `a` changes is drawn first: that could end the component `b`.
    expect(page.said()).toEqual(["draw", "mounted", "a saw 1", "a inner 1", "draw", "b saw 1", "b inner 1", "draw"]);
    expect(page.text()).toBe("[a 2][b 2]");
    await page.click("more");
    expect(page.text()).toBe("[a 6][b 6]");
    expect(page.said()).toEqual(["a saw 3", "a inner 3", "draw", "b saw 3", "b inner 3", "draw"]);
    await page.click("flip");
    await page.click("more");
    expect(page.text()).toBe("[b 10]");
    expect(page.said()).toEqual(["draw", "b saw 5", "b inner 5", "draw"]);
    expect(page.errors).toEqual([]);
  });

  test("nobody hears a signal any more who is gone", async () => {
    const page = await open(`
      fn part(n: Signal<int>) -> View {
          let half = computed(|| n.get() / 2);
          let more = computed(|| half.get() + 1);
          use_effect(|| { let seen = more.get(); });
          text(str(more.get()))
      }
      fn app(n: Signal<int>, size: Signal<int>) -> View {
          fragment(vec![
              each((0..size.get()).collect(), |i| part(n)),
              on(el("i", at("id", "next"), vec![]), "click", |e| n.update(|x| x + 1)),
              on(el("i", at("id", "less"), vec![]), "click", |e| size.set(1)),
          ])
      }
      fn main() { let n = signal(0); let size = signal(5); mount("#app", || app(n, size)); }`);
    const [{ effect }] = [...page.ui.pages.values()], reached = () => { const all = new Set<any>(), todo = [...effect.deps.keys()]; for (const s of todo) if (!all.has(s)) { all.add(s); todo.push(...s.subs, ...s.deps?.keys() ?? []); } return all.size; };
    for (let i = 0; i < 5; i++) await page.click("next");
    const before = reached();
    for (let i = 0; i < 50; i++) await page.click("next");
    expect(reached()).toBe(before);
    expect(page.text()).toBe("28".repeat(5));
    await page.click("less");
    expect(reached()).toBeLessThan(before / 2);
    expect(page.errors).toEqual([]);
  });
});

describe("events and inputs", () => {
  test("inputs and their signals say the same, but nobody is disturbed while typing", async () => {
    const page = await open(`
      fn app(name: Signal<str>, age: Signal<int>, sure: Signal<bool>, size: Signal<str>, other: Signal<int>) -> View {
          fragment(vec![
              field(name, at("id", "name")), number_field(age, at("id", "age")), checkbox(sure, at("id", "sure")), select_field(size, vec!["S", "M", "L"], at("id", "size")),
              text(format!("{}|{}|{}|{}|{}", name.get(), age.get(), sure.get(), size.get(), other.get())),
              on(el("i", at("id", "other"), vec![]), "click", |e| other.update(|x| x + 1)),
              on(el("i", at("id", "set"), vec![]), "click", |e| batch(|| { name.set("set"); age.set(5); sure.set(false); size.set("L"); })),
          ])
      }
      fn main() { let (a, b, c, d, e) = (signal("x"), signal(3), signal(false), signal("M"), signal(0)); mount("#app", || app(a, b, c, d, e)); }`);
    const shown = () => ["name", "age", "sure", "size"].map((id) => (id === "sure" ? page.by(id).checked : page.by(id).value));
    expect([page.text().split("SML")[1], shown()]).toEqual(["x|3|false|M|0", ["x", "3", false, "M"]]);
    await page.type("name", "Mira");
    await page.change("sure", (e) => { e.checked = true; });
    await page.change("size", (e) => { e.value = "S"; });
    expect([page.text().split("SML")[1], shown()]).toEqual(["Mira|3|true|S|0", ["Mira", "3", true, "S"]]);
    await page.type("age", "", true); // "-" is no number yet
    await page.click("other");
    expect([page.text().split("SML")[1], page.by("age").value, page.by("age").validity.badInput]).toEqual(["Mira|3|true|S|1", "", true]);
    await page.type("age", "-4");
    expect(page.text().split("SML")[1]).toBe("Mira|-4|true|S|1");
    await page.type("age", "");
    expect([page.text().split("SML")[1], page.by("age").value]).toEqual(["Mira|0|true|S|1", ""]);
    await page.change("age", () => {}); // ready: now it shows what counts
    expect(page.by("age").value).toBe("0");
    await page.click("set");
    expect([page.text().split("SML")[1], shown()]).toEqual(["set|5|false|L|1", ["set", "5", false, "L"]]);
    expect(page.errors).toEqual([]);
  });

  test("a link opens its path in the page, unless the browser or the program has something else to do", async () => {
    const page = await open(`
      fn app(more: Signal<bool>) -> View {
          fragment(vec![
              text(route_path() + " "),
              link("/a#part", at("id", "a"), vec![el("b", at("id", "in-a"), vec![])]),
              on(link("/b", at("id", "b"), vec![]), "click", |e| { if more.get() { ev_prevent(e); } println!("b"); }),
              link("/c", at("target", "_blank"), vec![el("b", at("id", "in-c"), vec![])]),
              el("p", at("id", "part"), vec![]),
              on(el("i", at("id", "forbid"), vec![]), "click", |e| more.set(true)),
          ])
      }
      fn main() { let m = signal(false); mount("#app", || app(m)); }`, { address: "http://app.test/start?q=1" });
    expect(page.text()).toBe("/start?q=1 ");
    await page.click("in-a");
    expect([page.text(), page.location.href, page.document.scrolled]).toEqual(["/a ", "http://app.test/a#part", ["#part"]]);
    await page.click("b");
    expect([page.text(), page.document.scrolled.at(-1), page.said()]).toEqual(["/b ", "0,0", ["b"]]);
    await page.click("a", { ctrlKey: true }); // a new tab
    await page.click("in-c");
    expect([page.text(), page.document.left]).toEqual(["/b ", ["/a#part", "/c"]]);
    page.history.back();
    await page.rest();
    await page.click("forbid");
    await page.click("b");
    expect([page.text(), page.document.left.length, page.said()]).toEqual(["/a ", 2, ["b"]]);
    expect(page.errors).toEqual([]);
  });

  test("a page that is a file has its paths behind a #", async () => {
    const page = await open(`
      fn app() -> View { fragment(vec![router(vec![route("/", |p| text("home")), route("/x/:n", |p| text("x" + p.get("n").unwrap_or("")))]), link("/x/1", at("id", "go"), vec![])]) }
      fn main() { mount("#app", app); }`, { address: "file:///C:/dir/app.html" });
    expect(page.html()).toBe('home<a id="go" href="#/x/1"></a>');
    await page.click("go");
    expect([page.text(), page.location.href]).toEqual(["x1", "file:///C:/dir/app.html#/x/1"]);
    page.history.back();
    await page.rest();
    expect(page.text()).toBe("home");
  });
});

describe("data", () => {
  const app = `
    fn part(id: int, asks: Signal<int>) -> View {
        let q = query_json("/item/" + str(id));
        let post = query_fetch("post", "/log", "seen " + str(id));
        let shown = match q.state() { "ok" => match q.data() { Json::Obj(m) => str(m.len()), _ => "other" }, "error" => q.error(), s => s };
        fragment(vec![text(format!("[{} {} {}]", id, shown, post.state())), on(el("i", at("id", "again"), vec![]), "click", |e| q.reload())])
    }
    fn app(id: Signal<int>, n: Signal<int>) -> View {
        fragment(vec![
            when(id.get() > 0, || part(id.get(), n)), text(str(n.get())),
            on(el("i", at("id", "next"), vec![]), "click", |e| id.update(|x| x + 1)),
            on(el("i", at("id", "none"), vec![]), "click", |e| id.set(0)),
            on(el("i", at("id", "other"), vec![]), "click", |e| n.update(|x| x + 1)),
        ])
    }
    fn main() { let id = signal(1); let n = signal(0); mount("#app", || app(id, n)); }`;

  test("a query asks once, again when it is another one, and nobody waits for an answer that is not wanted any more", async () => {
    const waiting = new Map<string, (a: Answer) => void>();
    const page = await open(app, { ask: (url, how) => (how.method === "POST" ? { status: 204, text: "" } : new Promise((r) => waiting.set(url, r))) });
    expect([page.text(), page.asked]).toEqual(["[1 loading ok]0", ["GET /item/1", "POST /log seen 1"]]);
    await page.click("other"); // drawn again: the same questions
    expect([page.text(), page.asked.length]).toEqual(["[1 loading ok]1", 2]);
    waiting.get("/item/1")!({ status: 200, text: '{"a": 1, "b": [2]}' });
    await page.rest();
    expect(page.text()).toBe("[1 2 ok]1");
    await page.click("next");
    expect([page.text(), page.asked.length]).toEqual(["[2 loading ok]1", 4]);
    await page.click("next");
    waiting.get("/item/2")!({ status: 200, text: "{}" }); // too late
    await page.rest();
    expect(page.text()).toBe("[3 loading ok]1");
    waiting.get("/item/3")!({ status: 503, text: "{}" });
    await page.rest();
    expect(page.text()).toBe("[3 HTTP 503 ok]1");
    await page.click("again");
    expect(page.text()).toBe("[3 loading ok]1");
    waiting.get("/item/3")!({ status: 200, text: "{ no json" });
    await page.rest();
    expect(page.text()).toMatch(/^\[3 .*JSON.* ok\]1$/i);
    await page.click("again");
    await page.click("none");
    waiting.get("/item/3")!({ status: 200, text: "{}" });
    await page.rest();
    expect([page.text(), page.errors]).toEqual(["1", []]);
  });
});

describe("errors and several apps", () => {
  test("an error in a handler, an effect or a drawing is told and ends nothing else", async () => {
    const page = await open(`
      fn app(n: Signal<int>, list: Vec<int>) -> View {
          use_effect(|| { if n.get() == 2 { panic("effect at 2"); } println!("effect {}", n.get()); });
          fragment(vec![
              text(str(list[n.get()])),
              on(el("i", at("id", "next"), vec![]), "click", |e| n.update(|x| x + 1)),
              on(el("i", at("id", "home"), vec![]), "click", |e| n.set(0)),
              on(el("i", at("id", "bad"), vec![]), "click", |e| { n.set(1); panic("handler"); }),
          ])
      }
      fn main() { let n = signal(0); mount("#app", || app(n, vec![10, 11, 12, 13])); }`);
    expect(page.text()).toBe("10");
    await page.click("bad"); // what it has done until then counts
    expect([page.text(), page.errors.splice(0)]).toEqual(["11", ["error in the page: handler"]]);
    await page.click("next");
    expect([page.text(), page.errors.splice(0)]).toEqual(["12", ["error in the page: effect at 2"]]);
    await page.click("next");
    expect([page.text(), page.errors.splice(0), page.said()]).toEqual(["13", [], ["effect 0", "effect 1", "effect 3"]]);
    await page.click("next");
    expect([page.text(), page.errors.splice(0).length]).toEqual(["13", 1]); // the last page that there was
    await page.click("home");
    expect([page.text(), page.errors]).toEqual(["10", []]);
  });

  test("a page that never comes to rest is told, and works on", async () => {
    const page = await open(`
      fn app(n: Signal<int>, on_: Signal<bool>) -> View {
          use_effect(|| { if on_.get() { n.set(n.get() + 1); } });
          fragment(vec![text(str(n.get() % 7)), on(el("i", at("id", "flip"), vec![]), "click", |e| on_.set(!on_.get())), on(el("i", at("id", "zero"), vec![]), "click", |e| n.set(0))])
      }
      fn main() { let n = signal(0); let on_ = signal(false); mount("#app", || app(n, on_)); }`);
    await page.click("flip");
    expect(page.errors.splice(0)).toEqual(["error in the page: the page does not come to rest: it has been drawn 100 times"]);
    await page.click("flip");
    await page.click("zero");
    expect([page.text(), page.errors]).toEqual(["0", []]);
  });

  test("two apps on one page, and a new app in the place of an old one", async () => {
    const page = await open(`
      fn counter(name: str, n: Signal<int>) -> View {
          use_effect(|| println!("{} {}", name, n.get()));
          on(el("b", at("id", name.clone()), vec![text(name + str(n.get()))]), "click", |e| n.update(|x| x + 1))
      }
      fn main() {
          let n = signal(0);
          let m = signal(5);
          mount("#other", || counter("m", m));
          mount("#app", || counter("old", n));
          mount("#app", || counter("new", n));
      }`);
    const other = () => page.by("other").textContent;
    expect([page.text(), other(), page.said()]).toEqual(["new0", "m5", ["m 5", "new 0"]]);
    await page.click("new");
    await page.click("m");
    expect([page.text(), other(), page.said()]).toEqual(["new1", "m6", ["new 1", "m 6"]]);
    expect(page.errors).toEqual([]);
  });

  test("a place that is not there is said", async () => {
    await expect(open(`fn main() { mount("#nowhere", || text("x")); }`)).rejects.toThrow("exit 1");
  });
});

test("the page servers know the same types of files", () => {
  const [, arms] = /fn __content_type[^]*?as_str\(\) \{([^]*?)_ =>/.exec(readFileSync(join(import.meta.dir, "../src/native/server.rs"), "utf8"))!;
  const types = [...arms!.matchAll(/^ *("\w+"(?: \| "\w+")*) => "([^"]+)"/gm)].flatMap(([, ends, type]) => ends!.match(/\w+/g)!.map((end) => [end, type]));
  expect(Object.fromEntries(types)).toEqual(FILE_TYPES);
});
