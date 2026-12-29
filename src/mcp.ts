// Model Context Protocol, protocol layer: JSON-RPC, versions and transports.
// The tools, resources and prompts themselves live in cli.ts.
//
// Two eras share one server. Clients up to 2025-11-25 open with `initialize`;
// from 2026-07-28 every request names its version in `_meta` and nothing is
// remembered between requests. The request itself says which rules apply.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const MODERN_VERSIONS = ["2026-07-28"];
const V = "io.modelcontextprotocol/protocolVersion", CAPS = "io.modelcontextprotocol/clientCapabilities", INFO = "io.modelcontextprotocol/serverInfo";
/** Failure to find a resource; the error code depends on the protocol version. */
export const RESOURCE_NOT_FOUND = -32002;

export interface McpServer {
  name: string; version: string; instructions: string;
  tools: any[]; resources: any[]; prompts: any[];
  callTool(name: string, args: any): Promise<any>;
  readResource(uri: string): any;
  getPrompt(name: string, args: Record<string, string>): any;
}
interface Reply { body: any; status: number }

const rpcError = (code: number, message: string, data?: any) => Object.assign(new Error(message), { rpcCode: code, data });
const isObject = (x: any): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
const errorReply = (id: any, code: number, message: string, status = 200, data?: any): Reply =>
  ({ body: { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } }, status });

const CAPABILITIES = { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false }, prompts: { listChanged: false } };
const CACHEABLE = new Set(["server/discover", "tools/list", "resources/list", "resources/templates/list", "resources/read", "prompts/list"]);

async function dispatch(s: McpServer, method: string, params: any, modern: boolean): Promise<any> {
  const text = (key: string): string => {
    if (typeof params[key] !== "string") throw rpcError(-32602, `\`${key}\` must be a string`);
    return params[key];
  };
  const args = () => {
    if (params.arguments !== undefined && !isObject(params.arguments)) throw rpcError(-32602, "`arguments` must be an object");
    return params.arguments ?? {};
  };
  switch (method) {
    case "tools/list": return { tools: s.tools };
    case "tools/call": {
      const name = text("name"), a = args();
      if (!s.tools.some((t) => t.name === name)) throw rpcError(-32602, `Unknown tool: ${name}`);
      // A tool that fails is a result the model can read and correct, not a protocol error.
      try { return await s.callTool(name, a); }
      catch (e: any) { return { content: [{ type: "text", text: String(e?.message ?? e) }], isError: true }; }
    }
    case "resources/list": return { resources: s.resources };
    case "resources/templates/list": return { resourceTemplates: [] };
    case "resources/read": return { contents: [s.readResource(text("uri"))] };
    case "prompts/list": return { prompts: s.prompts };
    case "prompts/get": return s.getPrompt(text("name"), args());
  }
  if (modern && method === "server/discover") return { supportedVersions: MODERN_VERSIONS, capabilities: CAPABILITIES, instructions: s.instructions };
  if (!modern && method === "ping") return {};
  if (!modern && method === "initialize") {
    const asked = params.protocolVersion;
    return {
      protocolVersion: LEGACY_VERSIONS.includes(asked) ? asked : LEGACY_VERSIONS[0],
      capabilities: CAPABILITIES, serverInfo: { name: s.name, version: s.version }, instructions: s.instructions,
    };
  }
  throw rpcError(-32601, `Method not found: ${method}`);
}

/** Answer one decoded message; null for notifications and responses. */
export async function handleMessage(s: McpServer, msg: any, headers?: IncomingMessage["headers"]): Promise<Reply | null> {
  if (!isObject(msg) || msg.jsonrpc !== "2.0") return errorReply(null, -32600, "Invalid Request: expected a JSON-RPC 2.0 object", 400);
  const hasId = "id" in msg, id = msg.id;
  if (typeof msg.method !== "string") return hasId && ("result" in msg || "error" in msg) ? null : errorReply(hasId ? id ?? null : null, -32600, "Invalid Request: no method", 400);
  if (!hasId) return null;
  if (typeof id !== "string" && typeof id !== "number") return errorReply(null, -32600, "Invalid Request: id must be a string or number", 400);
  if (msg.params !== undefined && !isObject(msg.params)) return errorReply(id, -32602, "`params` must be an object", 400);
  const params = msg.params ?? {}, method: string = msg.method, meta = isObject(params._meta) ? params._meta : {};
  const header = (name: string) => { const h = headers?.[name]; return typeof h === "string" ? h.trim() : undefined; };
  const headerVersion = header("mcp-protocol-version");
  const modern = V in meta || method === "server/discover" || (headerVersion !== undefined && MODERN_VERSIONS.includes(headerVersion));

  if (modern) {
    const version = meta[V];
    if (typeof version !== "string") return errorReply(id, -32602, `Invalid params: _meta["${V}"] is required`, 400);
    if (headers) {
      const wrong = headerMismatch(header, version, method, params);
      if (wrong) return errorReply(id, -32020, `Header mismatch: ${wrong}`, 400);
    }
    if (!MODERN_VERSIONS.includes(version)) return errorReply(id, -32022, "Unsupported protocol version", 400, { supported: MODERN_VERSIONS, requested: version });
    if (!isObject(meta[CAPS])) return errorReply(id, -32602, `Invalid params: _meta["${CAPS}"] is required`, 400);
  } else if (headerVersion !== undefined && method !== "initialize" && !LEGACY_VERSIONS.includes(headerVersion)) {
    return errorReply(id, -32022, "Unsupported protocol version", 400, { supported: [...MODERN_VERSIONS, ...LEGACY_VERSIONS], requested: headerVersion });
  }

  try {
    let result = await dispatch(s, method, params, modern);
    if (modern) {
      result = { resultType: "complete", ...result, _meta: { ...result._meta, [INFO]: { name: s.name, version: s.version } } };
      if (CACHEABLE.has(method)) Object.assign(result, { ttlMs: 300000, cacheScope: "public" });
    }
    return { body: { jsonrpc: "2.0", id, result }, status: 200 };
  } catch (e: any) {
    let code = typeof e?.rpcCode === "number" ? e.rpcCode : -32603;
    if (modern && code === RESOURCE_NOT_FOUND) code = -32602;
    return errorReply(id, code, String(e?.message ?? e), modern && code === -32601 ? 404 : 200, e?.data);
  }
}

function headerMismatch(header: (n: string) => string | undefined, version: string, method: string, params: any): string | null {
  const plain = (h: string | undefined) => {
    const m = h === undefined ? null : /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(h);
    return m ? Buffer.from(m[1], "base64").toString("utf8") : h;
  };
  const want: [string, unknown][] = [["mcp-protocol-version", version], ["mcp-method", method]];
  if (method === "tools/call" || method === "prompts/get") want.push(["mcp-name", params.name]);
  if (method === "resources/read") want.push(["mcp-name", params.uri]);
  for (const [name, value] of want) {
    const got = name === "mcp-name" ? plain(header(name)) : header(name);
    if (got === undefined) return `${name} header is required`;
    if (got !== value) return `${name} header does not match the request body`;
  }
  return null;
}

async function handleText(s: McpServer, text: string, headers?: IncomingMessage["headers"]): Promise<Reply | null> {
  let msg: any;
  try { msg = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return errorReply(null, -32700, "Parse error: not valid JSON", 400); }
  if (!Array.isArray(msg)) return handleMessage(s, msg, headers);
  // Batches existed up to 2025-03-26.
  if (!msg.length) return errorReply(null, -32600, "Invalid Request: empty batch", 400);
  const out: any[] = [];
  for (const m of msg) { const r = await handleMessage(s, m, headers); if (r) out.push(r.body); }
  return out.length ? { body: out, status: 200 } : null;
}

export async function serveStdio(s: McpServer): Promise<void> {
  const rl = (await import("node:readline")).createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
  process.stdout.on("error", () => process.exit(0)); // the client went away
  for await (const line of rl) {
    if (!line.trim()) continue;
    const reply = await handleText(s, line);
    if (reply) process.stdout.write(JSON.stringify(reply.body) + "\n");
  }
}

const isLoopback = (host: string) => /^(localhost|127(\.\d{1,3}){3}|\[?::1\]?)$/i.test(host);
const hostOf = (value: string): string => { try { return new URL(value.includes("://") ? value : `http://${value}`).hostname; } catch { return ""; } };
const MAX_BODY = 8 * 1024 * 1024;

/** Streamable HTTP at /mcp. Off this machine it needs a token: its tools run programs. */
export function serveHttp(s: McpServer, opts: { port: number; host: string; token: string | null; origins: string[] }): Promise<number> {
  const local = isLoopback(opts.host);
  if (!local && !opts.token) throw new Error("listening beyond this machine needs a token: set HATTELE_MCP_TOKEN");
  const digest = (x: string) => createHash("sha256").update(x).digest();
  const deny = (res: ServerResponse, status: number, message: string, extra: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...extra });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message } }));
  };
  const server = createServer((req, res) => {
    void (async () => {
      const origin = req.headers.origin;
      const allowed = origin === undefined || opts.origins.includes(origin) || (local && isLoopback(hostOf(origin)));
      // Origin and Host checks stop web pages from reaching a local server through DNS rebinding.
      if (!allowed || (local && !isLoopback(hostOf(req.headers.host ?? "")))) return deny(res, 403, "Forbidden: origin or host not allowed");
      if (origin !== undefined) {
        res.setHeader("access-control-allow-origin", origin);
        res.setHeader("vary", "origin");
        res.setHeader("access-control-allow-methods", "POST, OPTIONS");
        res.setHeader("access-control-allow-headers", "content-type, accept, authorization, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id");
      }
      if ((req.url ?? "").split("?")[0] !== "/mcp") return deny(res, 404, "Not found: the MCP endpoint is /mcp");
      if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
      if (opts.token) {
        const got = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
        if (!timingSafeEqual(digest(got), digest(opts.token))) return deny(res, 401, "Unauthorized", { "www-authenticate": "Bearer" });
      }
      if (req.method !== "POST") return deny(res, 405, "Method not allowed: use POST", { allow: "POST, OPTIONS" });
      if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return deny(res, 415, "Content-Type must be application/json");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > MAX_BODY) { deny(res, 413, "Request too large", { connection: "close" }); return req.destroy(); }
        chunks.push(c as Buffer);
      }
      const reply = await handleText(s, Buffer.concat(chunks).toString("utf8"), req.headers);
      if (!reply) { res.writeHead(202); return res.end(); }
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    })().catch(() => { if (!res.headersSent) deny(res, 500, "Internal error"); else res.end(); });
  });
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(opts.port, opts.host, () => done((server.address() as any).port));
  });
}
