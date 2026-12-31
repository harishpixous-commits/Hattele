# Hattele + frontend (UI in Hattele itself, or React / Angular / Vue / any SPA)

Hattele is a full-stack language: you can write the backend **and** the frontend
UI in Hattele. One Hattele binary can serve both your API and the UI — same
origin, so no CORS juggling in production. If you prefer React/Angular/Vue, the
backend still serves their built files (see below).

## Write the frontend in Hattele itself

UI code is Hattele code. HTML rendering builtins work on every backend (VM,
JS/native, Rust AOT, WASM) and escape text/attributes safely:

```hattele
fn page(n: i64) -> str {
    let mut attrs: Map<str, str> = Map::new();
    attrs.insert("class", "counter");
    ui_doc("Counter",
        ui_el("div", attrs, vec![
            ui_el("h1", Map::new(), vec![ui_text("Count: ")]),
            ui_el("span", Map::new(), vec![ui_text(str(n))]),
        ]),
        "body { font-family: sans-serif; }")
}
```

For interactive pages, add event handlers with DOM builtins and build a web app:

```hattele
fn main() {
    let mut n = 0;
    dom_mount("#app", render(n));           // render() uses ui_el/ui_text
    dom_on("#inc", "click", |e| {
        n = n + 1;
        dom_text("#count", str(n));
        dom_attr("#count", "data-count", str(n));
    });
}
```

```sh
hattele build examples/ui_app.ht --target web -o ui_app.html   # one self-contained file
hattele build examples/ui_app.ht --target web -o frontend/dist  # index.html + app.mjs
```

Builtins: `ui_text(s)`, `ui_attr(s)`, `ui_el(tag, attrsMap, childrenVec)`,
`ui_fragment(vec)`, `ui_classes(vec)`, `ui_doc(title, body, css)` for rendering;
`dom_mount(sel, html)`, `dom_set(sel, html)`, `dom_append(sel, html)`,
`dom_text(sel, text)`, `dom_value(sel)`, `dom_attr(sel, name, value)`,
`dom_on(sel, event, handler)`, `dom_remove(sel)`, and
`web_fetch(method, url, body) -> Future<Result<str, str>>` (with `.await`)
for browser interaction. The DOM builtins trap with clear guidance on non-browser
backends. The produced UI app combines directly with the backend in this guide:
serve `frontend/dist` from `spa_backend.ht` (below) or render pages server-side
with `html_response(page(n))`.

## Reactive UI framework (built into Hattele)

The framework lives inside the language runtime: no npm packages and no React/
Angular needed. The whole demo is `examples/ui_framework.ht`:

```sh
hattele dev examples/ui_framework.ht                  # SSR + hydration + live reload on :3000
hattele build examples/ui_framework.ht --target web -o ui_framework.html  # single file
hattele build examples/ui_framework.ht --target web --ssr -o dist         # app.mjs + index.html + server.mjs
node dist/server.mjs --port 3000                      # production SSR + static assets, with Node or Bun
hattele build examples/ui_framework.ht --target web --ssr --aot -o dist   # app.mjs + index.html + native server
dist/server --port 3000                              # production SSR + static assets, single binary
```

A tiny counter component:

```hattele
fn counter(count: Signal<i64>) -> View {
    let doubled = computed(|| count.get() * 2);
    el("div", Map::new(), vec![
        el("span", Map::new(), vec![text(str(count.get()))]),
        el("span", Map::new(), vec![text(str(doubled.get()))]),
        on(el("button", Map::new(), vec![text("+1")]), "click", |e| count.update(|n| n + 1)),
    ])
}

fn app() -> View {
    let count = state(0);
    el("main", Map::new(), vec![counter(count)])
}

fn main() { hydrate("#app", || app()); }
```

What is builtin:

- **Signals & scheduling:** `signal(init)` / `state(init)` (`Signal<T>` with
  `.get/.peek/.set/.update`), `computed(|| ...)`, `effect(|| ...)`,
  `use_effect(|| ...)`, `batch(|| ...)`, `untracked(|| ...)`. An effect runs
  before the `set` that changes its signal returns, in the order in which the
  effects were made; inside `batch` it waits for the end. The page is drawn
  again once, after the handler that has changed something, and only what is
  different changes in the DOM.
- **Components & views:** plain Hattele functions return `View`; `el(tag, attrs,
  Vec<View>)`, `text(s)`, `fragment(...)`, `when(cond, || view)`,
  `on(view, event, |e| ...)`, `each(items, |x| view)`, and
  `each_keyed(items, |x| key, |x| view)`. Rows of a keyed list keep their DOM
  nodes, their `state` and the focus when the list is sorted, grows or shrinks,
  and as few nodes as possible move.
- **What a component keeps:** `state`, `use_effect` and queries belong to the
  place where the call stands: the calls that lead there, the key of a row, the
  route. They may stand behind an `if` or in a loop. When a drawing does not come
  to a place any more, its state is gone, its effects have ended, and the answer
  to its query is ignored.
- **Forms:** `field(sigStr, attrs)`, `number_field(sigI64, attrs)`,
  `checkbox(sigBool, attrs)`, `select_field(sigStr, options, attrs)` bind two-way
  to signals; `ev_value(e)`, `ev_checked(e)`, `ev_key(e)`, `ev_target(e)`,
  `ev_prevent(e)` read/mutate events. A half typed number, like a single `-`,
  changes nothing yet. `state(...)` above the router survives a change of the
  route.
- **Routing:** `route("/users/:id", |params| view)` (params include `:param`
  segments and query values in `Map<str, str>`), `router(vec![...])` (use
  `"*"` as a catch-all; without one the page says 404, and so does the status of
  the server), `link(to, attrs, children)`, `navigate(to)` (`/docs#intro` scrolls
  to that element), `route_path()`, `router_mode("auto"|"history"|"hash")`. Auto
  mode uses history pushState on HTTP and hashes on `file://`.
- **Scoped CSS:** `style(css)` and `scoped(scope, css, children)`; selectors are
  rewritten under `.ht-<scope>` (`:self` targets the wrapper), so component
  styles cannot leak.
- **Async data:** `query_json(url)` / `query_fetch(method, url, body)` return
  `Query<T>` with `.state()` (`"loading"`, `"ok"`, `"error"`), `.data()`,
  `.error()`, `.reload()`. On the server they stay in `loading` and ask nobody;
  the browser takes over the page, fetches, and draws it again.
- **SSR + hydration:** `render_to_string(|| app)` renders markup on any backend
  (including the JS/SSR server); `hydrate("#app", || app)` reuses matching SSR
  DOM on the client, and `mount("#app", || app)` does a fresh client render.
  `hattele build --target web --ssr -o dist` writes `app.mjs`, `index.html` and
  `server.mjs`, which runs with Node or Bun and needs no package. With `--aot`
  there is a native `server` (`server.exe` on Windows) in its place, which needs
  neither. Both take `--port`/`--host` (or `PORT`) and answer alike: every path
  with the HTML of the app (404 without a route, 500 when the app fails; the error
  is in the log), `/app.mjs`, and the files next to it (e.g. `ui_data.json`) with
  their type. Hidden files, `.ht` files and the server itself are not given away.
- **Live reload:** `hattele dev app.ht` is the same server, which watches the
  source and its modules, builds again on a change and tells the browsers over
  SSE (`/__hattele/reload`, `event: reload`). While the program does not compile,
  or has a failed obligation, the last good one stays. `--no-ssr` serves a
  client-only shell; `--port`/`--host` control binding.

`Signal`, `Query`, `Effect`, `View` and `Route` are Copy types in the checker, so
passing them to component functions does not move them. Signals and views follow
the same rules on every backend (`src/ui.ts` for the VM and JavaScript,
`src/native/ui.rs` for native code, compared by random programs in the tests).
Without a browser there is no page: `render_to_string(|| app)` gives the HTML,
`mount` and `hydrate` only name the app that the page server shows, `use_effect`
is skipped while rendering, and `navigate(to)` sets the route path (until then
`route_path()` is `HATTELE_PATH` or `/`). Outside rendering
`query_fetch`/`query_json` then ask with `curl` (an absolute URL, or a relative
one with `HATTELE_BASE_URL`; HTTP errors set `"error"`). The low-level builtins
(`dom_*`, `web_fetch`) need a browser and trap with guidance elsewhere. See
`test/page.test.ts` and `test/framework.test.ts`: random pages in a real browser,
and the page servers of Node, Bun and native code asked the same questions.

## Hattele as backend for React / Angular / Vue SPAs

Prefer a JS framework? One Hattele binary still serves **both** your API and the
built frontend files — same origin, so no CORS juggling in production.

## How it fits together

```
Browser ──► Hattele exe (one process)
              ├─ /            → static_response("dist", req.path)   (SPA files + client-route fallback)
              ├─ /api/health  → with_cors(json_response(...))       (JSON API)
              └─ /api/...     → your handlers (db_query, files, ...)
```

The backend program is 20 lines (`examples/spa_backend.ht`):

```hattele
fn main() {
    serve(3000, |req| {
        if req.method == "OPTIONS" {
            with_cors(respond(204, ""))
        } else if req.path == "/api/health" {
            let mut m: Map<str, Json> = Map::new();
            m.insert("ok", Json::Bool(true));
            with_cors(json_response(Json::Obj(m)))
        } else {
            static_response("frontend/dist", req.path)
        }
    });
}
```

`static_response(dir, path)` serves the file if it exists (content type by
extension), otherwise falls back to `dir/index.html` — exactly what
React Router / Angular Router SPAs need for deep links. Path traversal
(`..`) is stripped.

## React (Vite)

```sh
npm create vite@latest frontend -- --template react-ts
cd frontend && npm install && npm run build   # → frontend/dist
```

Dev server with API proxy (edit `vite.config.ts`):

```ts
export default defineConfig({
  server: { proxy: { "/api": "http://localhost:3000" } },
})
```

In production there is no proxy — Hattele serves `frontend/dist` itself.
Point `static_response` at your build output folder.

## Angular

```sh
npx @angular/cli new frontend && cd frontend && npm run build   # → dist/<app>
```

Dev proxy (`proxy.conf.json` at workspace root, referenced from
`angular.json` `serve.options.proxyConfig`):

```json
{ "/api": { "target": "http://localhost:3000", "secure": false } }
```

Production: serve Angular's `dist/<app>/browser` folder via
`static_response("dist/...", req.path)` (adjust to your output path).

## Calling the API from the frontend

Same-origin by default — relative URLs just work in production:

```js
// React / Angular / vanilla — identical contract
const res = await fetch("/api/health");
const data = await res.json(); // { ok: true }
```

Rules that make it smooth:

- **API returns JSON**: build payloads with the `Json` enum
  (`Json::Obj(map)`, `Json::Arr(vec)`, …) and `json_response(...)`.
- **CORS**: wrap API responses in `with_cors(...)` and answer `OPTIONS`
  with `with_cors(respond(204, ""))` — needed only when the frontend dev
  server runs on a different origin than the API (without the proxy above).
- **Auth headers**: `req.headers["authorization"]` (lowercase keys).
- **Errors**: `respond(4xx/5xx, "...")` controls status codes precisely.

## Ship it

```sh
hattele build examples/spa_backend.ht --exe -o app.exe
# run ./app.exe next to your frontend/dist folder — one binary + static files
```

See `examples/webapp.ht` for the same pattern plus SQLite persistence, and
`test/spa.test.ts` for the live HTTP checks (static files, SPA fallback,
JSON API, CORS preflight).
