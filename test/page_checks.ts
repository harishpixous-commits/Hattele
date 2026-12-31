// What has to hold for every page, tried with random ones. The tests run this function on the DOM of
// dom.ts, and its text in a real browser: so it uses nothing from outside but what it gets.
//
// `ui` are the functions of src/ui.ts. With `wild` elements stand in each other as HTML does not allow it:
// what a browser reads then is not what the server has written.

export interface PageChecks { wrong: string[]; pages: number; moves: number; clicks: number; kept: number }

export async function pageChecks(ui: any, document: any, Event: any, seed: number, rounds: number, wild: boolean): Promise<PageChecks> {
  const result: PageChecks = { wrong: [], pages: 0, moves: 0, clicks: 0, kept: 0 };
  const HTML = "http://www.w3.org/1999/xhtml", SVG = "http://www.w3.org/2000/svg";
  const TEXTS = ["", "", "a", "b", "<i> & \"x\"", " ", "two words", "\n"];
  const TAGS = wild ? ["div", "p", "table", "tr", "td", "li", "ul", "a", "button", "form", "h1", "option"] : ["div", "section", "span", "b"];
  const rnd = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor((seed / 2 ** 32) * n); };
  const pick = (list: any[]) => list[rnd(list.length)];

  // ---- descriptions of views ----
  const attrs = () => { const m: Record<string, string> = {}; for (const k of ["class", "title", "data-n"]) if (!rnd(3)) m[k] = pick(["1", "2", "a\"b<&"]); return m; };
  const list = (deep: number, svg: boolean) => Array.from({ length: rnd(deep ? 4 : 6) }, () => make(deep + 1, svg));
  const keyed = (kids: any[], names: any[]) => kids.map((kid, i) => ({ key: names[i], kid }));
  const events = () => Array.from({ length: rnd(3) ? 0 : 1 + rnd(2) }, () => pick(["click", "custom"]));
  const make = (deep: number, svg: boolean): any => {
    const k = rnd(deep > 3 ? 3 : 14);
    if (k < 3) return { kind: "text", text: pick(TEXTS) };
    if (k < 8) {
      const tag = svg ? pick(["g", "circle", "linearGradient", "foreignObject"]) : rnd(8) ? pick(TAGS) : "svg";
      return { kind: "element", tag, attrs: attrs(), on: events(), kids: tag === "circle" ? [] : list(deep, tag === "svg" || (svg && tag !== "foreignObject")) };
    }
    if (k < 10) {
      if (svg) return { kind: "text", text: "in svg" };
      const kind = pick(["field", "number", "checkbox", "select"]);
      return { kind, attrs: attrs(), signal: ui.__signal(kind === "number" ? rnd(3) : kind === "checkbox" ? !rnd(2) : pick(["x", "y"])) };
    }
    if (k < 11) return { kind: "fragment", kids: list(deep, svg), svg };
    if (k < 12) return { kind: "each", kids: list(deep, svg), svg };
    const kids = Array.from({ length: rnd(9) }, () => make(deep + 1, svg));
    return { kind: "keyed", svg, kids: keyed(kids, kids.map((_, i) => pick([i, i, i, "a", "a/0", "a/1", "~" + i, "~1"]))) };
  };
  const shuffled = (all: any[]) => { const from = [...all], to = []; while (from.length) to.push(...from.splice(rnd(from.length), 1)); return to; };
  /** The description a little later: much is the same, something is new, gone or somewhere else. */
  const change = (s: any, deep: number, svg = false): any => {
    if (!rnd(9)) return make(deep, svg);
    if (s.kind === "text") return rnd(3) ? s : { kind: "text", text: pick(TEXTS) };
    if (!s.kids) return s;
    const inside = s.kind === "element" ? s.tag === "svg" || (svg && s.tag !== "foreignObject") : svg, keep = s.kind === "keyed";
    let kids = s.kids.map((x: any) => (keep ? { key: x.key, kid: change(x.kid, deep + 1, inside) } : change(x, deep + 1, inside)));
    if (s.tag === "circle") kids = [];
    else {
      if (!rnd(3)) kids.splice(rnd(kids.length + 1), rnd(3));
      if (!rnd(3)) { const x = make(deep + 1, inside); kids.splice(rnd(kids.length + 1), 0, keep ? { key: "new" + rnd(99), kid: x } : x); }
      if (keep && rnd(2)) kids = rnd(3) ? shuffled(kids) : [...kids.slice(1), ...kids.slice(0, 1)];
    }
    return s.kind === "element" ? { ...s, attrs: rnd(3) ? s.attrs : attrs(), on: rnd(3) ? s.on : events(), kids } : { ...s, kids };
  };

  // ---- the views of a description, and how they have to look ----
  let heard: any[] = [];
  const view = (s: any): any => {
    const a = new Map(Object.entries(s.attrs ?? {}));
    if (s.kind === "text") return ui.__text(s.text);
    if (s.kind === "fragment") return ui.__fragment(s.kids.map(view));
    if (s.kind === "each") return ui.__each(s.kids, view);
    if (s.kind === "keyed") return ui.__each_keyed(s.kids, (x: any) => x.key, (x: any) => view(x.kid));
    if (s.kind === "field") return ui.__field(s.signal, a);
    if (s.kind === "number") return ui.__number_field(s.signal, a);
    if (s.kind === "checkbox") return ui.__checkbox(s.signal, a);
    if (s.kind === "select") return ui.__select_field(s.signal, ["w", "x", "y"], a);
    let v = ui.__el(s.tag, a, s.kids.map(view));
    for (const event of s.on) { const me = () => { heard.push(me); }; v = ui.__on(v, event, me); }
    return v;
  };
  const names = (all: any[]) => all.map(([k, x]) => k + "=" + JSON.stringify(x)).sort().join(" ");
  /** The nodes that a description has to give, from itself alone. */
  const wanted = (s: any, ns: string): string[] => {
    if (s.kind === "text") return [JSON.stringify(s.text)];
    if (s.kind === "keyed") return s.kids.flatMap((x: any) => wanted(x.kid, ns));
    if (s.kind === "fragment" || s.kind === "each") return s.kids.flatMap((x: any) => wanted(x, ns));
    const own = s.tag === "svg" ? SVG : ns, all = Object.entries(s.attrs);
    if (s.kind === "element") return [`<${own === SVG ? "svg:" : ""}${s.tag} ${names(all)}>${s.kids.flatMap((x: any) => wanted(x, s.tag === "foreignObject" ? HTML : own)).join("")}</>`];
    const now = ui.__Signal_get(s.signal);
    if (s.kind === "select") return [`<select ${names(all)} ${JSON.stringify(now)}>${["w", "x", "y"].map((o) => `<option ${names(o === now ? [["selected", ""], ["value", o]] : [["value", o]])}>${JSON.stringify(o)}</>`).join("")}</>`];
    return [`<input ${names([...all, ["type", s.kind === "field" ? "text" : s.kind]])} ${JSON.stringify(s.kind === "number" ? String(now) : now)}></>`];
  };
  const shown = (n: any): string => {
    if (n.nodeType === 3) return JSON.stringify(n.data);
    const bound = n.localName === "input" ? " " + JSON.stringify(n.getAttribute("type") === "checkbox" ? n.checked : n.value) : n.localName === "select" ? " " + JSON.stringify(n.value) : "";
    return `<${n.namespaceURI === SVG ? "svg:" : ""}${n.localName} ${names([...n.attributes].map((a: any) => [a.name, a.value]))}${bound}>${[...n.childNodes].map(shown).join("")}</>`;
  };
  /** Every node of a page with the view that it shows. Its name is the way to it, so the same name means the same node. */
  const nodes = (dom: any, { kids, names }: any, way = "", all = new Map<string, { dom: any; view: any; up: string }>()) => {
    kids.forEach((view: any, i: number) => {
      const node = dom.childNodes[i], name = `${way}|${names[i]}:${view.tag}${view.bound?.[0] ?? ""}`;
      all.set(name, { dom: node, view, up: way });
      if (view.tag) nodes(node, view, name, all);
    });
    return all;
  };
  /** How many nodes have to move at least: all that stay but a longest row of those that stand in the right order already. */
  const fewest = (before: Map<string, any>, after: Map<string, any>) => {
    const places = (all: Map<string, any>) => { const m = new Map<string, string[]>(); for (const [name, { up }] of all) m.set(up, [...(m.get(up) ?? []), name]); return m; };
    const old = places(before);
    let sum = 0;
    for (const [up, now] of places(after)) {
      const from = now.map((name) => (old.get(up) ?? []).indexOf(name)).filter((i) => i >= 0), rows: number[] = [];
      from.forEach((x, i) => { rows[i] = 1 + Math.max(0, ...rows.filter((_, j) => from[j]! < x)); });
      sum += from.length - Math.max(0, ...rows);
    }
    return sum;
  };

  // ---- what the page does is counted ----
  let moves = 0, made = 0, inside = false;
  let proto = Object.getPrototypeOf(document.createElement("div"));
  while (!Object.hasOwn(proto, "insertBefore")) proto = Object.getPrototypeOf(proto);
  const { insertBefore, appendChild } = proto, { createElement, createElementNS } = document;
  /** A node moves when it stands on the page already. Several can go to their place in one fragment. */
  const counted = (f: any) => function (this: any, node: any, next: any) {
    if (inside) return f.call(this, node, next);
    if (node.parentNode && node.parentNode.nodeType !== 11) moves++;
    inside = true;
    try { return f.call(this, node, next); } finally { inside = false; }
  };
  proto.insertBefore = counted(insertBefore);
  proto.appendChild = counted(appendChild);
  document.createElement = (name: string) => { made++; return createElement.call(document, name); };
  document.createElementNS = (ns: string, name: string) => { made++; return createElementNS.call(document, ns, name); };

  for (let round = 0; round < rounds && result.wrong.length < 5; round++) {
    const start = seed, root = createElement.call(document, "div"), now = ui.__signal(null);
    let s = make(0, false), last: any;
    root.id = "page";
    document.body.appendChild(root);
    const app = () => { ui.__Signal_get(now); return (last = view(s)); };
    const fail = (what: string, more = "") => { if (result.wrong.length < 5) result.wrong.push(`${what} (seed ${start}, page ${result.pages}) ${more}`); };
    const check = (when: string) => {
      const group = ui.__group([last], null), want = wanted(s, HTML).join(""), got = [...root.childNodes].map(shown).join("");
      result.pages++;
      if (want === got) return nodes(root, group);
      let i = 0;
      while (want[i] === got[i]) i++;
      fail(`${when}: not what the view says`, `\n  wanted ${want.slice(Math.max(0, i - 60), i + 60)}\n  got    ${got.slice(Math.max(0, i - 60), i + 60)}`);
      return null;
    };
    // Half of the pages take over what a server has written, and some of those have changed since.
    let all;
    if (rnd(2)) {
      const old = rnd(3) ? s : change(s, 0);
      root.innerHTML = ui.__render_to_string(() => view(old));
      made = 0;
      ui.__hydrate("#page", app);
      all = check("hydrate");
      if (made && old === s && !wild) fail(`hydrate made ${made} elements that were there`);
    } else { ui.__mount("#page", app); all = check("mount"); }

    for (let step = 0; all && step < 4; step++) {
      const before = all, focus = pick([...before.values()].filter(({ view }) => view.bound).map((x) => x.dom));
      focus?.focus();
      const had = focus && document.activeElement === focus; // not everything that nobody sees can have it
      s = change(s, 0);
      moves = 0;
      ui.__Signal_set(now, { step });
      await null;
      const some = moves;
      all = check("drawn again");
      if (!all) break;
      for (const [name, { dom }] of all) if (before.has(name)) { result.kept++; if (before.get(name)!.dom !== dom) fail(`${name} is another node now`); }
      const least = fewest(before, all);
      result.moves += least;
      if (some !== least) fail(`${some} nodes have moved, ${least} are enough`);
      if (had && focus.isConnected && document.activeElement !== focus) { focus.focus(); if (document.activeElement === focus) fail("the focus is lost"); }

      const elements = [...all.values()].filter(({ view }) => view.tag);
      if (elements.length) {
        const at = pick(elements), type = pick(["click", "custom"]), want: any[] = [];
        for (let x = at; x; x = all.get(x.up)!) for (const [event, f] of x.view.on) if (event === type) want.push(f);
        heard = [];
        at.dom.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
        result.clicks += want.length;
        if (heard.length !== want.length || heard.some((f, i) => f !== want[i])) fail(`${type}: ${heard.length} handlers have run, ${want.length} should`);
      }
      // Somebody uses an input: its signal and the page have the new value.
      const input = pick([...all.values()].filter(({ view }) => view.bound));
      if (input) {
        const [kind] = input.view.bound, { dom } = input;
        if (kind === "checked") dom.checked = !dom.checked; else dom.value = kind === "number" ? "7" : "w";
        const value = kind === "checked" ? dom.checked : dom.value;
        dom.dispatchEvent(new Event(kind === "checked" || kind === "select" ? "change" : "input", { bubbles: true }));
        await null;
        if ((kind === "checked" ? dom.checked : dom.value) !== value) fail(`the ${kind} that somebody has typed is gone`);
        all = check("after an input");
      }
    }
    root.remove();
  }
  Object.assign(proto, { insertBefore, appendChild });
  delete document.createElement;
  delete document.createElementNS;
  return result;
}
