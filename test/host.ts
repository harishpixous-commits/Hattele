// The world around test/fixtures/host.ht: a web server and one run of a part of the program.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const HOST_FILE = join(import.meta.dir, "fixtures", "host.ht");
export const HOST_SOURCE = readFileSync(HOST_FILE, "utf8");

export function webServer() {
  return Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url), body = await req.text();
      switch (url.pathname) {
        case "/hello": return new Response("Grüße 😀");
        case "/on": return Response.redirect("/echo?from=" + req.method, 302);
        case "/length": return new Response(`${body.length} ${req.headers.get("content-type")}`);
        case "/echo": return new Response([req.method, decodeURIComponent(url.search), req.headers.get("content-type"), req.headers.get("x-evil"), body].join("|"));
        default: return new Response("there is no such page", { status: 404 });
      }
    },
  });
}

/** A free port for the sockets of the program. */
export function freePort(): number {
  const s = Bun.listen({ hostname: "0.0.0.0", port: 0, socket: { data() {} } }), { port } = s;
  s.stop(true);
  return port;
}

/** The parts of the program that every backend has, with what they print on one of them. */
export async function hostRun(command: string[]): Promise<Record<string, string>> {
  const server = webServer(), out: Record<string, string> = {}, dir = mkdtempSync(join(tmpdir(), "hattele-host-"));
  const run = async (args: string[], env: Record<string, string> = {}) => {
    const p = Bun.spawn([...command, ...args], { cwd: dir, env: { ...process.env, HATTELE_LOG_LEVEL: "", ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    // The place of an error and the time of a log line are not the same everywhere.
    return (stdout + stderr.replace(/^.*warning\[.*\n/gm, "")).replace(/\r\n/g, "\n").replace(/ \(in main, line \d+\)| \(line \d+\)/g, "").replace(/"ts":"[^"]*"/, '"ts":""');
  };
  try {
    out.files = await run(["files", dir.replace(/\\/g, "/")]);
    out.programs = await run(["programs"]);
    out.web = await run(["web", server.url.origin]);
    out.sockets = await run(["sockets", String(freePort()), String(freePort())]);
    out.secrets = await run(["secrets"]);
    out.around = await run(["around"]);
    for (const name of ["HATTELE_DENY_FS", "hattele_deny_net"]) out[name] = await run(["rights", name, "0"], { HATTELE_DENY_FS: "1", HATTELE_DENY_EXEC: "1", HATTELE_DENY_NET: "1" });
    out.write = await run(["rights", "HATTELE_DENY_FS_WRITE", ""], { HATTELE_DENY_FS_WRITE: "1", HATTELE_DENY_EXEC: "1", HATTELE_DENY_NET: "1" });
  } finally { server.stop(true); rmSync(dir, { recursive: true, force: true }); }
  return out;
}
