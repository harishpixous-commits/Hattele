// The server for a web app: its pages, made from their paths, its code, and the files next to it.
// `hattele build --target web --ssr` writes this text into server.mjs, for Node and for Bun, and `hattele dev`
// runs it with live reload on top. `__serve_pages` in src/native/ui.rs answers in the same way in native code.

import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import { common } from "./common.ts";
import { FILE_TYPES } from "./host.ts";

export interface Pages {
  /** The folder with the files of the app. */
  dir: string;
  /** The path of the app's code, and the code. */
  script: string;
  code(): string | Uint8Array;
  /** What the app shows for a path. */
  render(path: string): { status: number; html: string };
  /** What the page shows in place of the app when that has failed. */
  failed(error: any): string;
  /** The document around the HTML of the app. */
  shell(html: string): string;
  /** Answers what only this server knows; false for all the rest. */
  also?(path: string, res: http.ServerResponse): boolean;
}

/** It needs http, fs and path: the modules of Node. */
const SERVER = String.raw`
/** A file that a page may ask for: nothing hidden, and nothing that the server itself is made of. */
function pageFile(dir, asked) {
  const parts = asked.split(/[\\/]/), name = parts.at(-1).toLowerCase();
  // Windows drops a dot or a space at the end of a name, and ":" leads to other streams of a file.
  if (!name || /^server\.mjs$|^index\.html$|\.ht$/.test(name) || parts.some((part) => /^\.|[:\0]|[. ]$/.test(part))) return null;
  const file = path.join(dir, ...parts);
  try { return fs.statSync(file).isFile() ? fs.readFileSync(file) : null; } catch { return null; }
}
function pageServer({ dir, script, code, render, failed, shell, also }) {
  return http.createServer((req, res) => {
    const send = (status, name, body, fresh) => {
      const headers = { "content-type": TYPES.get(name.slice(name.lastIndexOf(".") + 1).toLowerCase()) ?? "application/octet-stream", "content-length": Buffer.byteLength(body) };
      res.writeHead(status, fresh ? { ...headers, "cache-control": "no-store" } : headers);
      res.end(req.method === "HEAD" ? undefined : body);
    };
    // A client may ask for the whole address, like one that asks a proxy.
    const url = req.url.replace(/^[a-z]+:\/\/[^/?]*/i, "") || "/";
    let asked = url.split("?", 1)[0], page;
    try { asked = decodeURIComponent(asked); } catch {}
    if (also?.(asked, res)) return;
    if (asked === script) return send(200, script, code(), true);
    const file = pageFile(dir, asked);
    if (file) return send(200, asked, file);
    if (asked === "/favicon.ico") return res.writeHead(204).end();
    try { page = render(url); } catch (e) { page = { status: 500, html: failed(e) }; }
    send(page.status, ".html", shell(page.html), true);
  });
}
`;
const PAGES = `const TYPES = new Map(${JSON.stringify(Object.entries(FILE_TYPES))});\n${SERVER.trim()}\n`;

export const pageServer: (pages: Pages) => http.Server = new Function("http", "fs", "path", `${PAGES}return pageServer;`)(http, fs, path);

/** The document around the HTML of an app. */
export function pageShell(title: string, html: string, scripts: string): string {
  return `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${common.__escape(title)}</title>\n</head>\n<body>\n<div id="app">${html}</div>\n${scripts}\n</body>\n</html>\n`;
}

/** The server.mjs that stands next to the app.mjs of an app. */
export function pageProgram(title: string): string {
  const [head, tail] = pageShell(title, "\0", '<script type="module" src="/app.mjs"></script>').split("\0");
  return `// The server of this app, made by hattele build --target web --ssr:
//   node server.mjs [--port 3000] [--host 127.0.0.1]        (or bun server.mjs)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as app from "./app.mjs";

${PAGES}
const given = (name) => { const i = process.argv.indexOf(name, 2); return i < 0 ? "" : process.argv[i + 1]; };
const host = given("--host") || "127.0.0.1", port = given("--port") || process.env.PORT || "3000";
const dir = path.dirname(fileURLToPath(import.meta.url)), code = fs.readFileSync(path.join(dir, "app.mjs"));
const stop = (e) => { console.error("hattele ssr server: cannot bind " + host + ":" + port + ": " + e.message); process.exit(1); };
const server = pageServer({
  dir,
  script: "/app.mjs",
  code: () => code,
  render: (url) => app.page?.(url) ?? { status: 200, html: "" },
  failed: (e) => { console.error("error in the page:", e); return ""; },
  shell: (html) => ${JSON.stringify(head)} + html + ${JSON.stringify(tail)},
}).on("error", stop);
if (!/^\\d+$/.test(port) || port > 65535) stop(new Error("port " + port + " is not between 0 and 65535"));
server.listen(Number(port), host, () => console.log("hattele ssr server listening on http://" + host + ":" + server.address().port));
`;
}
