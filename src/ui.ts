// The reactive UI framework: signals, views, routes, queries, and pages in a browser. One text for the VM and
// for compiled JavaScript, by the rules of common.ts and host.ts; src/native/ui.rs does the same in native
// code, where there is never a page. In a browser `mount` draws the app and keeps the page up to date;
// everywhere else `render_to_string` gives its HTML.

export const UI = String.raw`
const __doc = typeof document === "undefined" ? null : document;
/**
 * running: the computed value or effect that runs, to which all that is read belongs. waiting: effects that
 * have to run, late: those of pages. held: batches and drawings that go on, until whose end effects wait.
 * clock counts the changes of all signals. page: the one that is drawn, way: where in the program that is.
 * lost: has a router found no route?
 */
const __ui = { running: null, waiting: [], late: [], held: 0, settling: false, rendering: 0, clock: 0, mode: "auto", heard: false, nodes: 0, app: null, pages: new Map(), page: null, way: null, lost: false };

// ---- signals, computed values, effects ----
// deps are the signals that a computed value or an effect has read, each with what it has seen there; subs
// are those who hear when a signal changes. An effect hears of all that it has read. A computed value does so
// only while somebody hears of it: one that nobody uses any more is then known to nobody.
// clock: when a computed value was last found to be right, -1 when it has none; an effect that has run has 0.
function __node(kind, value, f) {
  return { $ht: kind === "effect" ? "Effect" : "Signal", id: ++__ui.nodes, kind, value, f, version: 0, clock: -1, told: false, busy: false, stopped: false, late: 0, turn: null, runs: 0, deps: f && new Map(), subs: new Set(), made: f && [] };
}
function __signal(x) { return __node("signal", x, null); }
function __computed(f) { return __node("computed", null, f); }
/** Can nobody see a difference? Of a list or a struct that cannot be said: it may have changed inside. */
function __same(a, b) { return a === null || a === undefined ? b === null || b === undefined : a === b ? typeof a !== "object" && typeof a !== "function" : a !== a && b !== b; }
/** What a reader keeps of a value: itself, or of a list or a struct how many there have been. */
function __seen({ value, version }) { return typeof value === "function" || (typeof value === "object" && value !== null) ? version : value; }
/** What a reader keeps where there was an error: nothing is the same as that. */
const __FAILED = {};
function __follow(s, reader) { if (s.f && !s.subs.size) for (const d of s.deps.keys()) __follow(d, s); s.subs.add(reader); }
function __unfollow(s, reader) { if (s.subs.delete(reader) && s.f && !s.subs.size) for (const d of s.deps.keys()) __unfollow(d, s); }
/** The reader has read s and wants to hear when it changes. */
function __note(reader, s, ok) {
  if (ok && reader.deps.has(s)) return;
  reader.deps.set(s, ok ? __seen(s) : __FAILED);
  if (reader.kind === "effect" || reader.subs.size) __follow(s, reader);
}
/** Something that n has read may have another value now. */
function __tell(n) {
  if (n.told) return;
  n.told = true;
  if (n.kind === "computed") { n.subs.forEach((reader) => __tell(reader)); return; }
  const list = n.late ? __ui.late : __ui.waiting;
  __wait(list, n);
  if (n.late && list.length === 1) queueMicrotask(__redraw);
}
/** Has something that n has read another value? It is asked in the order in which n has read it, up to the first that has. */
function __outdated(n) {
  for (const [s, seen] of n.deps) { __refresh(s); if (!__same(__seen(s), seen)) return true; }
  return false;
}
/** Computes the value of a computed signal again if it can be another one. */
function __refresh(n) {
  const { clock } = __ui;
  if (n.kind !== "computed") return;
  if (n.busy) throw new Error("a computed signal needs its own value");
  if (n.clock === clock || (n.clock >= 0 && n.subs.size && !n.told)) return;
  const first = n.clock < 0;
  n.told = false;
  n.clock = -1;
  __ui.held++;
  try { if (first || __outdated(n)) { n.value = __run(n); n.version++; } } finally { __ui.held--; }
  n.clock = clock;
  __settle();
}
/** Runs the closure of n and notes what it reads. The effects that it made the last time end. */
function __run(n) {
  const { running, way } = __ui, before = n.deps;
  for (const e of n.made.splice(0)) __Effect_stop(e);
  n.deps = new Map();
  n.busy = true;
  __ui.running = n;
  __ui.way = null;
  try { return n.f(); }
  finally {
    __ui.running = running;
    __ui.way = way;
    n.busy = false;
    const hears = n.kind === "effect" || n.subs.size > 0;
    for (const s of before.keys()) if (!hears || !n.deps.has(s)) __unfollow(s, n);
    if (n.stopped) __Effect_stop(n);
  }
}
function __Signal_get(s) {
  const { running } = __ui;
  let ok = s.kind === "signal";
  try { if (!ok) { __refresh(s); ok = true; } } finally { if (running) __note(running, s, ok); }
  return s.value;
}
function __Signal_peek(s) { __refresh(s); return s.value; }
function __writable(s) { if (s.kind === "computed") throw new Error("computed signal is read-only; use .get()"); return s; }
function __Signal_set(s, x) {
  const same = __same(x, __writable(s).value);
  s.value = x;
  if (same) return null;
  s.version++;
  __ui.clock++;
  s.subs.forEach((reader) => __tell(reader));
  __settle();
  return null;
}
function __Signal_update(s, f) { return __Signal_set(s, f(__writable(s).value)); }
/** Effects run in the order in which they were made, so those of an effect after it, and a page before what is on it. */
function __sooner(a, b) { return a.late === b.late ? a.id < b.id : a.late < b.late; }
/** Puts e into a list of effects that have to run. It is a heap: none comes before the one at half its place. */
function __wait(list, e) {
  let i = list.push(e) - 1;
  for (let up; i && __sooner(e, list[(up = (i - 1) >> 1)]); i = up) list[i] = list[up];
  list[i] = e;
}
/** Takes the first out of such a list. */
function __next(list) {
  const first = list[0], last = list.pop(), n = list.length;
  let i = 0;
  for (let kid = 1; kid < n; kid = 2 * i + 1) {
    if (kid + 1 < n && __sooner(list[kid + 1], list[kid])) kid++;
    if (__sooner(last, list[kid])) break;
    list[i] = list[kid];
    i = kid;
  }
  if (n) list[i] = last;
  return first;
}
/** Runs an effect for the first time, or when something that it has read has another value. */
function __update(e) {
  e.told = false;
  if (e.stopped || (e.clock === 0 && !__outdated(e))) return false;
  e.clock = 0;
  __run(e);
  return true;
}
/** Runs the first effect of a list. One that runs again and again in the same turn is an error. */
function __advance(list, turn, error) {
  const e = __next(list);
  if (e.turn !== turn) { e.turn = turn; e.runs = 0; }
  if (!__update(e) || ++e.runs <= 100) return;
  for (const x of list.splice(0)) x.told = false;
  throw new Error(error);
}
/** Runs the effects that wait, and those that wait because of them. */
function __settle() {
  const { waiting } = __ui;
  if (__ui.held || __ui.settling || !waiting.length) return;
  const turn = {};
  __ui.settling = true;
  try { while (waiting.length) __advance(waiting, turn, "effects do not come to an end: one has run 100 times"); }
  finally { __ui.settling = false; }
}
/** Runs f; the effects of what it changes wait until it has ended. */
function __hold(f) {
  let v;
  __ui.held++;
  try { v = f(); } finally { __ui.held--; }
  __settle();
  return v;
}
/** Runs f; what it reads belongs to nobody. */
function __untracked(f) { const { running } = __ui; __ui.running = null; try { return f(); } finally { __ui.running = running; } }
function __batch(f) { __hold(f); return null; }
/** An effect that another one makes ends when that one runs again, so it never runs before it. */
function __effect(f) {
  const e = __node("effect", null, f), { running } = __ui;
  if (__ui.rendering) { e.stopped = true; return e; }
  if (running) { e.late = running.late; running.made.push(e); }
  __hold(() => __update(e));
  return e;
}
function __Effect_stop(e) {
  e.stopped = true;
  for (const s of e.deps.keys()) __unfollow(s, e);
  e.deps = new Map();
  for (const inner of e.made.splice(0)) __Effect_stop(inner);
  return null;
}

// ---- views ----
// A view never changes: one with a handler more is another one. tag is "" for a text and null for several
// views in a row. attrs is a list of names, each with its value behind it. names says what each of the kids
// is called among them: its place, or its key in a list.
// bound is what an input shows, as ["value" | "number" | "checked" | "select", that]. on has the handlers in
// their order, as [event, handler, 1 if it comes after all others].
/** 0, 1, 2, ...: the names of views that have none of their own. */
const __COUNT = [];
function __group(views, names) {
  if (!names) { names = __COUNT; while (names.length < views.length) names.push(names.length); }
  if (views.every((v) => v.tag !== null)) return { $ht: "View", tag: null, kids: views.slice(), names };
  const kids = [], called = [];
  views.forEach((v, i) => {
    const name = names[i];
    if (v.tag !== null) { kids.push(v); called.push(name); }
    else v.kids.forEach((kid, j) => { kids.push(kid); called.push(name + "/" + v.names[j]); });
  });
  return { $ht: "View", tag: null, kids, names: called };
}
function __element(tag, attrs, children, bound, on) {
  const { kids, names } = __group(children, null);
  return { $ht: "View", tag, attrs, kids, names, bound: bound ?? null, on: on ?? [] };
}
/** The attributes of an element; an input that shows a signal takes no value or checked of its own. */
function __attrs(attrs, without) {
  const list = [];
  attrs.forEach((x, name) => { if (__attrName("el", name) !== without) list.push(name, x); });
  return list;
}
/** Where the value of an attribute stands, or -1. */
function __attr(list, name) { for (let i = 0; i < list.length; i += 2) if (list[i] === name) return i + 1; return -1; }
function __putAttr(list, name, x) { const at = __attr(list, name); if (at < 0) list.push(name, x); else list[at] = x; return list; }
function __el(tag, attrs, children) { return __element(__tagName("el", tag), __attrs(attrs), children); }
function __text(v) { return { $ht: "View", tag: "", text: __disp(v) }; }
function __fragment(views) { return __group(views, null); }
function __when(cond, f) { return cond ? f() : __text(""); }
function __on(view, event, f) {
  const [v, more] = view.tag === null ? view.kids : [view];
  if (!v || !v.tag || more) throw new Error("on: expects a single element view");
  return { ...v, on: [...v.on, [event, f, 0]].sort((a, b) => a[2] - b[2]) };
}
/** The view of one element of a list. */
function __item(name, f, x) {
  const up = __ui.way;
  if (!up) return f(x);
  __ui.way = { up, name, calls: null, place: null };
  try { return f(x); } finally { __ui.way = up; }
}
function __each(items, f) { return __group(items.map((x, i) => __item(i, f, x)), null); }
/** A key can have a "/", which stands between the names of views inside each other. */
function __each_keyed(items, key, f) {
  const names = new Set(), views = items.map((x, i) => {
    let name = __disp(key(x)).replace(/[~/]/g, (c) => (c === "~" ? "~0" : "~1"));
    while (names.has(name)) name += "#" + i;
    names.add(name);
    return __item(name, f, x);
  });
  return __group(views, [...names]);
}
/** The HTML of a view. */
function __htmlOf(v) {
  if (v.tag === "") return __escape(v.text);
  if (v.tag === null) return v.kids.map(__htmlOf).join("");
  let out = "<" + v.tag;
  for (let i = 0; i < v.attrs.length; i += 2) out += " " + v.attrs[i] + "=\"" + __escape(v.attrs[i + 1]) + "\"";
  if (v.bound) { const [kind, now] = v.bound; out += kind === "checked" ? (now ? " checked=\"\"" : "") : kind === "select" ? "" : " value=\"" + __escape(now) + "\""; }
  if (__isVoid(v.tag)) return out + ">";
  return out + ">" + (v.tag.toLowerCase() === "style" ? __cssText(v.kids.map((kid) => kid.text ?? "").join("")) : v.kids.map(__htmlOf).join("")) + "</" + v.tag + ">";
}

// ---- inputs that show a signal and write to it ----
function __input_view(sig, attrs, type, kind, on) {
  const list = __attrs(attrs, kind === "checked" ? kind : "value"), now = __Signal_get(sig);
  if (kind === "checked" || !list[__attr(list, "type")]) __putAttr(list, "type", type);
  return __element("input", list, [], [kind, kind === "checked" ? now : __disp(now)], on);
}
function __field(sig, attrs) { return __input_view(sig, attrs, "text", "value", [["input", (e) => __Signal_set(sig, e.target.value), 0]]); }
/** What is no number yet, like a single "-", changes nothing; when it is done the field shows what counts. */
function __number_field(sig, attrs) {
  const typed = (e) => { const n = Number(e.target.value); if (!e.target.validity?.badInput) __Signal_set(sig, Number.isFinite(n) ? __int(n) : 0); };
  return __input_view(sig, attrs, "number", "number", [["input", typed, 0], ["change", (e) => { e.target.value = __disp(__Signal_peek(sig)); }, 0]]);
}
function __checkbox(sig, attrs) { return __input_view(sig, attrs, "checkbox", "checked", [["change", (e) => __Signal_set(sig, e.target.checked), 0]]); }
function __select_field(sig, options, attrs) {
  const now = __Signal_get(sig), list = options.map((o) => __element("option", o === now ? ["value", o, "selected", ""] : ["value", o], [__text(o)]));
  return __element("select", __attrs(attrs, "value"), list, ["select", now], [["change", (e) => __Signal_set(sig, e.target.value), 0]]);
}
function __ev_value(e) { return String(e.target?.value ?? ""); }
function __ev_checked(e) { return !!e.target?.checked; }
function __ev_key(e) { return String(e.key ?? ""); }
function __ev_target(e) { return String(e.target?.id || e.target?.name || ""); }
function __ev_prevent(e) { e.preventDefault(); return null; }

// ---- CSS that belongs to a component ----
function __cssHash(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0; return h.toString(36); }
function __scopeClass(scope) { return "ht-" + scope.replace(/[^A-Za-z0-9_-]/g, "-"); }
/** CSS that only reaches into the element with the class of its scope. */
function __scopeCss(scope, css) {
  const cls = "." + __scopeClass(scope);
  const inside = (p) => p === ":host" ? cls : p.includes(":self") ? p.replace(/:self/g, cls) : /^(body|html|root)$/.test(p) ? p : cls + " " + p;
  const rules = (src) => {
    let out = "", i = 0;
    while (i < src.length) {
      if (/\s/.test(src[i])) { out += src[i++]; continue; }
      if (src.startsWith("/*", i)) { const end = src.indexOf("*/", i + 2); if (end < 0) break; i = end + 2; continue; }
      const at = src[i] === "@";
      let j = i, depth = 1;
      while (j < src.length && src[j] !== "{" && !(at && src[j] === ";")) j++;
      if (j === src.length || src[j] === ";") { out += src.slice(i, j + 1); i = j + 1; continue; }
      let k = j + 1;
      for (; k < src.length; k++) { if (src[k] === "{") depth++; else if (src[k] === "}" && --depth === 0) break; }
      const head = src.slice(i, j), body = src.slice(j + 1, k);
      out += (at ? head : head.split(",").map((p) => p.trim()).filter(Boolean).map(inside).join(", ")) + "{" + (/^@(media|supports|layer|container|document)/i.test(head) ? rules(body) : body) + "}";
      i = k + 1;
    }
    return out;
  };
  return rules(css);
}
function __style(css) { return __element("style", ["data-ht-style", __cssHash(css)], [__text(css)]); }
function __scoped(scope, css, children) {
  return __group([__style(__scopeCss(scope, css)), __element("div", ["class", __scopeClass(scope), "data-ht-scope", scope], children)], null);
}

// ---- routes ----
/** The path of the app; null as long as nobody has asked for it. */
const __where = __signal(null);
/** Is the path of the page behind a "#"? A file has no other paths. */
function __inHash() { return __ui.mode === "hash" || (__ui.mode !== "history" && !!__doc && /^(file|about|data|blob):$/.test(location.protocol)); }
function __absolute(to) { return to.startsWith("/") ? to : "/" + to; }
/** Where the browser is, or what the environment says. */
function __here() { return __absolute(!__doc ? __env("HATTELE_PATH") : __inHash() ? location.hash.slice(1) : location.pathname + location.search); }
function __moved() { return __Signal_set(__where, __here()); }
function __route_path() {
  if (__where.value === null) __where.value = __here();
  if (__doc && !__ui.heard) {
    __ui.heard = true;
    for (const event of ["popstate", "hashchange"]) addEventListener(event, () => __safely(__moved));
  }
  return __Signal_get(__where);
}
/** While HTML is made the path is another one only for that HTML. What comes after a "#" is a place in the page. */
function __navigate(to) {
  to = __absolute(to);
  const hash = __inHash(), [path, place] = hash ? [to] : to.split("#", 2);
  if (!__doc || __ui.rendering) return __Signal_set(__where, path);
  if (path !== __here() || place) { if (hash) location.hash = "#" + path; else history.pushState(null, "", to); }
  __moved();
  queueMicrotask(() => { const el = place && __doc.getElementById(__unescapeUrl(place)); if (el) el.scrollIntoView(); else scrollTo(0, 0); });
  return null;
}
function __router_mode(mode) {
  __ui.mode = mode === "history" || mode === "hash" ? mode : "auto";
  return __doc && __where.value !== null ? __moved() : null;
}
/** A click opens the path in the page, unless the browser has something else to do: a new tab, or nothing where a handler has forbidden it. */
function __link(to, attrs, children) {
  const path = __absolute(to), list = __putAttr(__attrs(attrs), "href", __inHash() ? "#" + path : path);
  const other = (e) => e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || !/^(_self)?$/.test(list[__attr(list, "target")] ?? "") || __attr(list, "download") > 0;
  return __element("a", list, children, null, [["click", (e) => { if (!other(e)) { e.preventDefault(); __navigate(path); } }, 1]]);
}
function __route(pattern, render) { return { $ht: "Route", pattern, render }; }
/** The parameters of a route like /user/:id when the path is one of its paths, or null. */
function __matchRoute(pattern, path) {
  const parts = (p) => { const s = p.replace(/^\/+|\/+$/g, ""); return s ? s.split("/") : []; };
  const q = path.indexOf("?"), have = parts(q < 0 ? path : path.slice(0, q)), params = q < 0 ? new Map() : __url_query_parse(path.slice(q + 1));
  const rest = pattern === "*" || pattern.endsWith("/*"), want = parts(rest ? pattern.slice(0, -1) : pattern);
  if (rest ? have.length < want.length : have.length !== want.length) return null;
  for (let i = 0; i < want.length; i++) {
    if (want[i][0] === ":") params.set(want[i].slice(1), __unescapeUrl(have[i]));
    else if (want[i] !== "*" && want[i] !== have[i] && want[i] !== __unescapeUrl(have[i])) return null;
  }
  if (rest) params.set("*", have.slice(want.length).map(__unescapeUrl).join("/"));
  return params;
}
/** Routes for all that is left come last, wherever they stand. */
function __router(routes) {
  const path = __route_path();
  for (const rest of [false, true]) {
    for (const { pattern, render } of routes) {
      if ((pattern === "*" || pattern.endsWith("/*")) !== rest) continue;
      const params = __matchRoute(pattern, path);
      if (params) return __item(pattern, render, params);
    }
  }
  __ui.lost = true;
  return __element("div", ["class", "ht-not-found"], [__text("404: " + path)]);
}

// ---- data from a server ----
/** The answer to a query without a browser: curl waits for it. A server of pages has null here, since the browser asks. */
function __ask(q) {
  let { url } = q;
  if (!/^https?:\/\//i.test(url)) {
    const base = __env("HATTELE_BASE_URL");
    if (!base) throw new Error("query: relative URL " + JSON.stringify(url) + " needs an absolute URL or HATTELE_BASE_URL outside the browser");
    url = base.replace(/\/+$/, "") + __absolute(url);
  }
  __allow("NET");
  if (q.method === "GET") return __curl(url, ["-f"], "");
  if (q.method === "HEAD") { __curl(url, ["-f", "-I"], ""); return ""; }
  return __curlSend(url, ["-f", "-X", q.method], "text/plain; charset=utf-8", q.body);
}
function __reason(e) { return e instanceof Error ? e.message : String(e); }
/** Asks again. An answer does not count when there is a newer question, or when the place of the query on the page is gone. */
function __Query_reload(q) {
  if (__ui.rendering || (!__doc && !__ask)) return null;
  const turn = ++q.turn;
  const say = (state, error, data) => {
    if (turn === q.turn) __hold(() => { __Signal_set(q.error, error); if (data !== undefined) __Signal_set(q.data, data); __Signal_set(q.state, state); });
  };
  const read = (text) => {
    const v = q.json ? __json_parse(text) : __variant("Ok", text);
    if (v.$v === "Ok") say("ok", "", v.a[0]); else say("error", v.a[0]);
  };
  if (!/^[A-Z]+$/.test(q.method)) say("error", "invalid HTTP method " + JSON.stringify(q.method));
  else if (__doc) {
    say("loading", "");
    const how = { method: q.method, body: q.method === "GET" || q.method === "HEAD" ? undefined : q.body, signal: AbortSignal.timeout(15000) };
    fetch(q.url, how).then((r) => { if (r.ok) return r.text(); throw new Error("HTTP " + r.status); })
      .then((text) => __safely(() => read(text)), (e) => __safely(() => say("error", __reason(e))));
  } else {
    let text, error = null;
    try { text = __ask(q); } catch (e) { error = __reason(e); }
    if (error === null) read(text); else say("error", error);
  }
  return null;
}
/** On a page the same query at the same place stays from one drawing to the next. */
function __query(method, url, body, json) {
  const place = __ui.way && __stays(__ui.way), key = JSON.stringify([method, url, body, json]);
  if (place?.made?.key === key) return place.made;
  const q = { $ht: "Query", state: __signal("loading"), data: __signal(json ? __variant("Null") : ""), error: __signal(""), method: method.toUpperCase(), url, body, json, key, turn: 0 };
  if (place) { __drop(place.made); place.made = q; }
  __Query_reload(q);
  return q;
}
function __query_fetch(method, url, body) { return __query(method, url, body, false); }
function __query_json(url) { return __query("GET", url, "", true); }
function __Query_state(q) { return __Signal_get(q.state); }
function __Query_data(q) { return __Signal_get(q.data); }
function __Query_error(q) { return __Signal_get(q.error); }

// ---- components on a page ----
// What state, use_effect and a query have made at one place of the program is there again when the page is
// drawn the next time. A place is the way to it: the calls that lead there, around which the compiler puts
// __at, and the elements of lists. What a drawing does not come to any more ends.
function __at(call, f, ...args) {
  const up = __ui.way;
  if (!up) return f(...args);
  const calls = (up.calls ??= new Map()), n = calls.get(call) ?? 0;
  calls.set(call, n + 1);
  __ui.way = { up, name: n ? call + "#" + n : call, calls: null, place: null };
  try { return f(...args); } finally { __ui.way = up; }
}
/** What stays from one drawing to the next of the place at the end of a way. */
function __stays(way) {
  if (way.place) return way.place;
  const { places } = __stays(way.up);
  let place = places.get(way.name);
  if (!place) places.set(way.name, (place = { places: new Map(), made: null, drawing: 0 }));
  place.drawing = __ui.page.drawing;
  return (way.place = place);
}
/** Ends what a place has made. */
function __drop(made) { if (made?.$ht === "Effect") __Effect_stop(made); else if (made?.$ht === "Query") made.turn = -1; }
/** Ends all to which a drawing has not come. */
function __sweep(places, drawing) {
  for (const [name, place] of places) {
    if (place.drawing === drawing) { __sweep(place.places, drawing); continue; }
    __drop(place.made);
    __sweep(place.places, -1);
    places.delete(name);
  }
}
function __state(x) { return __ui.way ? (__stays(__ui.way).made ??= __signal(x)) : __signal(x); }
/** On a page it runs after the drawing, and again after each one that follows a change of what it has read. */
function __use_effect(f) {
  if (!__ui.way) { __effect(f); return null; }
  const place = __stays(__ui.way);
  if (place.made) { place.made.f = f; return null; }
  place.made = __node("effect", null, f);
  place.made.late = 2;
  __tell(place.made);
  return null;
}

// ---- pages ----
function __report(e) { console.error("error in the page:", e); }
/** Runs f for the browser. An error ends neither the page nor the effects that wait. */
function __safely(f) {
  try { f(); } catch (e) { __report(e); }
  while (__ui.waiting.length && !__ui.held && !__ui.settling) try { __settle(); } catch (e) { __report(e); }
}
function __handle(f, e) { __safely(() => { const r = __untracked(() => f(e)); if (r instanceof Promise) r.catch(__report); }); }
const __HTML = "http://www.w3.org/1999/xhtml";
/** A node on the page and the view v that it shows. space is the namespace of its kids, heard are the events that it listens to. */
function __shows(v, name, dom, space) { return { v, name, dom, space, kids: [], heard: null }; }
function __make(v, name, space) {
  const { tag, attrs, kids, names } = v;
  if (tag === "") return __shows(v, name, __doc.createTextNode(v.text), space);
  const own = tag === "svg" ? "http://www.w3.org/2000/svg" : tag === "math" ? "http://www.w3.org/1998/Math/MathML" : space;
  const dom = own === __HTML ? __doc.createElement(tag) : __doc.createElementNS(own, tag), x = __shows(v, name, dom, tag === "foreignObject" ? __HTML : own);
  for (let i = 0; i < attrs.length; i += 2) dom.setAttribute(attrs[i], attrs[i + 1]);
  if (kids.length) x.kids = kids.map((kid, i) => { const y = __make(kid, names[i], x.space); dom.appendChild(y.dom); return y; });
  __wire(x);
  return x;
}
/** Handlers hear their events, and an input shows what its signal holds. Of a number that somebody is typing only the value counts. */
function __wire(x) {
  const { v, dom } = x;
  for (const [name] of v.on) {
    if (x.heard?.has(name)) continue;
    (x.heard ??= new Set()).add(name);
    dom.addEventListener(name, (e) => { for (const [event, f] of x.v.on) if (event === name) __handle(f, e); });
  }
  if (!v.bound) return;
  const [kind, now] = v.bound, at = kind === "checked" ? kind : "value";
  if (dom[at] === now || (kind === "number" && __doc.activeElement === dom && (dom.validity?.badInput || Number(dom.value) === Number(now)))) return;
  dom[at] = now;
}
/** The node x shows the view v from now on. */
function __renew(x, v) {
  const old = x.v;
  if (old === v) return;
  x.v = v;
  if (v.tag === "") { if (old.text !== v.text) x.dom.data = v.text; return; }
  const { dom } = x, had = old.attrs, has = v.attrs;
  let i = 0;
  // Most often the same names stand in the same places.
  for (; i < has.length && had[i] === has[i]; i += 2) if (had[i + 1] !== has[i + 1]) dom.setAttribute(has[i], has[i + 1]);
  for (let j = i; j < had.length; j += 2) if (__attr(has, had[j]) < 0) dom.removeAttribute(had[j]);
  for (; i < has.length; i += 2) if (had[__attr(had, has[i])] !== has[i + 1]) dom.setAttribute(has[i], has[i + 1]);
  x.kids = __patch(x.dom, x.space, x.kids, v);
  __wire(x);
}
/** Can the node x show v? An input that shows a text cannot become one with a tick. */
function __fits(x, v) { return x.v.tag === v.tag && x.v.bound?.[0] === v.bound?.[0]; }
/** The nodes of parent show the kids of a view from now on. A node stays with its name, and as few as possible move. */
function __patch(parent, space, shown, { kids, names }) {
  if (shown.length === kids.length && shown.every((x, i) => x.name === names[i] && __fits(x, kids[i]))) { shown.forEach((x, i) => __renew(x, kids[i])); return shown; }
  const places = new Map(shown.map((x, i) => [x.name, i])), from = [], now = kids.map((v, i) => {
    const at = places.get(names[i]) ?? -1, x = at < 0 || !__fits(shown[at], v) ? null : shown[at];
    from.push(x ? at : -1);
    if (!x) return __make(v, names[i], space);
    places.delete(names[i]);
    __renew(x, v);
    return x;
  });
  if (shown.length && places.size === shown.length) parent.replaceChildren(); else for (const at of places.values()) shown[at].dom.remove();
  // What stands in a row between two nodes that stay goes there in one piece.
  const stay = __rising(from), row = (at, end) => {
    if (end - at === 1) return now[at].dom;
    const all = __doc.createDocumentFragment();
    for (let i = at; i < end; i++) all.appendChild(now[i].dom);
    return all;
  };
  for (let i = now.length, next = null; i > 0; i--) {
    const end = i;
    while (i > 0 && !stay.has(i - 1)) i--;
    if (i < end) parent.insertBefore(row(i, end), next);
    next = now[i - 1]?.dom;
  }
  return now;
}
/** The places of a longest rising part of a list of numbers; -1 does not count. */
function __rising(list) {
  const ends = [], before = [], places = new Set();
  list.forEach((x, i) => {
    if (x < 0) return;
    let lo = 0, hi = ends.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[ends[mid]] < x) lo = mid + 1; else hi = mid; }
    before[i] = lo ? ends[lo - 1] : -1;
    ends[lo] = i;
  });
  for (let i = ends.length ? ends[ends.length - 1] : -1; i >= 0; i = before[i]) places.add(i);
  return places;
}
/** Takes over the nodes that the HTML of the same views has made in parent. Texts side by side are one there, and an empty one is none. */
function __adopt(parent, space, { kids, names }) {
  let dom = parent.firstChild;
  const skip = () => { const it = dom; dom = it.nextSibling; return it; };
  const shown = kids.map((v, i) => {
    if (v.tag === "" && v.text && dom && dom.nodeType === 3) {
      if (dom.data.length > v.text.length && dom.data.startsWith(v.text)) dom.splitText(v.text.length); else if (dom.data !== v.text) dom.data = v.text;
      return __shows(v, names[i], skip(), space);
    }
    if (v.tag) while (dom && dom.nodeType !== 1) skip().remove();
    if (v.tag && dom && dom.localName.toLowerCase() === v.tag.toLowerCase()) {
      const x = __shows(v, names[i], dom, dom.localName === "foreignObject" ? __HTML : dom.namespaceURI);
      for (const { name } of [...dom.attributes]) if (__attr(v.attrs, name) < 0) dom.removeAttribute(name);
      for (let at = 0; at < v.attrs.length; at += 2) if (dom.getAttribute(v.attrs[at]) !== v.attrs[at + 1]) dom.setAttribute(v.attrs[at], v.attrs[at + 1]);
      skip();
      x.kids = __adopt(x.dom, x.space, v);
      __wire(x);
      return x;
    }
    const x = __make(v, names[i], space);
    if (v.tag && dom) skip().replaceWith(x.dom); else parent.insertBefore(x.dom, dom);
    return x;
  });
  while (dom) skip().remove();
  return shown;
}
/** Draws pages again in which something has changed, then runs the effects of their components. */
function __redraw() {
  const { late } = __ui, turn = {};
  while (late.length) __safely(() => __hold(() => __advance(late, turn, "the page does not come to rest: it has been drawn 100 times")));
}
/** Draws the app into page.root. This is an effect: it runs again when something changes that the app has read. */
function __draw(page, app, adopt) {
  const { root } = page, { page: outer } = __ui, focus = __doc.activeElement;
  let view;
  page.drawing++;
  __ui.page = page;
  __ui.way = { up: null, name: "", calls: null, place: page };
  try { view = app(); } finally { __ui.page = outer; __ui.way = null; }
  const views = __group([view], null), { shown } = page;
  page.shown = null; // an error on the way leaves the page in pieces: then the next drawing makes it new
  if (!shown && !adopt) root.replaceChildren();
  page.shown = shown || !adopt ? __patch(root, root.namespaceURI, shown ?? [], views) : __adopt(root, root.namespaceURI, views);
  if (focus && focus !== __doc.activeElement && focus.isConnected) focus.focus({ preventScroll: true });
  __sweep(page.places, page.drawing);
}
/** Shows the app in the element that the selector names. Where there is no page it is only noted which app that is. */
function __start(selector, app, adopt) {
  __ui.app = app;
  if (!__doc) return null;
  const root = __doc.querySelector(selector), page = { root, shown: null, places: new Map(), drawing: 0, effect: __node("effect", null, () => __draw(page, app, adopt)) };
  if (!root) throw new Error("mount/hydrate: no element matches selector " + JSON.stringify(selector));
  const before = __ui.pages.get(root);
  if (before) { __Effect_stop(before.effect); __sweep(before.places, -1); }
  __ui.pages.set(root, page);
  page.effect.late = 1;
  __hold(() => __update(page.effect));
  return null;
}
function __mount(selector, app) { return __start(selector, app, false); }
/** Takes over the HTML that a server has made of the app. */
function __hydrate(selector, app) { return __start(selector, app, true); }
/** The HTML of an app. It is made once: no effects run and no queries ask, and what the app changes on the way counts afterwards. */
function __render_to_string(app) {
  const { way } = __ui, path = __where.value;
  return __hold(() => {
    __ui.way = null;
    __ui.rendering++;
    try { return __untracked(() => __htmlOf(app())); }
    finally { __ui.way = way; __ui.rendering--; __Signal_set(__where, path); }
  });
}
/** What a server of pages answers for a path: the HTML of the app, with the status 404 where it has no route. */
function __page(path) {
  const before = __where.value;
  return __hold(() => {
    __Signal_set(__where, __absolute(path));
    __ui.lost = false;
    try { const html = __ui.app ? __render_to_string(__ui.app) : ""; return { status: __ui.lost ? 404 : 200, html }; }
    finally { __Signal_set(__where, before); }
  });
}
`;
