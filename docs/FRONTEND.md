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
