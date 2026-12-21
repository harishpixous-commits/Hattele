# Hattele + frontend (React / Angular / Vue / any SPA)

Hattele is the backend; your framework of choice is the frontend. One Hattele
binary serves **both** your API and the built frontend files — same origin, so
no CORS juggling in production.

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
