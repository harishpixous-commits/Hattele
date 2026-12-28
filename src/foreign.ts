// Calling Python and npm libraries: `py_call`, `py_run`, `npm_call`.
//
// Each call starts the interpreter with a small bootstrap, sends the request as
// JSON on stdin and reads one reply from stdout: `O` + JSON for a value, `E` +
// text for an error. Anything the library prints goes to stderr instead.
// No shell is involved, and data is never turned into code.

const PY_BOOT = `
import sys, json, importlib
sys.stdin.reconfigure(encoding="utf-8")
req = json.loads(sys.stdin.read())
out, sys.stdout = sys.stdout, sys.stderr
def plain(o):
    for name in ("tolist", "to_dict", "isoformat"):
        f = getattr(o, name, None)
        if callable(f): return f()
    if isinstance(o, (set, frozenset, tuple)): return list(o)
    if isinstance(o, (bytes, bytearray)): return list(o)
    if hasattr(o, "__iter__"): return list(o)
    return str(o)
def keys(o):
    if isinstance(o, dict): return {k if isinstance(k, str) else str(k): keys(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)): return [keys(v) for v in o]
    return o
try:
    if "code" in req:
        env = {"__name__": "__hattele__", "input": req["input"], "result": None}
        exec(compile(req["code"], "<py_run>", "exec"), env)
        val = env["result"]
    else:
        f = importlib.import_module(req["module"])
        for part in req["name"].split("."): f = getattr(f, part)
        val = f(*req["args"]) if callable(f) else f
    reply = "O" + json.dumps(keys(val), default=lambda o: keys(plain(o)), allow_nan=False)
except BaseException as e:
    reply = "E" + type(e).__name__ + ": " + str(e)
out.buffer.write(reply.encode("utf-8", "replace"))
out.flush()
`.trim();

const JS_BOOT = `
const { createRequire } = require("node:module"), { pathToFileURL } = require("node:url"), { join } = require("node:path");
console.log = console.info = console.error;
let text = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (text += d));
process.stdin.on("end", async () => {
  let reply;
  try {
    const req = JSON.parse(text);
    let id = req.module;
    try { id = createRequire(join(process.cwd(), "x.js")).resolve(id); if (require("node:path").isAbsolute(id)) id = pathToFileURL(id).href; } catch (e) { if (e.code === "MODULE_NOT_FOUND") throw e; }
    const mod = await import(id);
    const walk = (root) => { let self, f = root; for (const p of req.name ? req.name.split(".") : []) { self = f; f = f == null ? undefined : f[p]; } return [self, f]; };
    let [self, f] = req.name ? walk(mod) : [undefined, mod.default ?? mod];
    if (f === undefined && mod.default != null) [self, f] = walk(mod.default);
    if (f === undefined) throw new Error("no export named " + req.name + " in " + req.module);
    const val = await (typeof f === "function" ? f.apply(self, req.args) : f);
    reply = "O" + (JSON.stringify(val, (k, v) => typeof v === "bigint" ? Number(v) : v instanceof Set ? [...v] : v instanceof Map ? Object.fromEntries(v) : v) ?? "null");
  } catch (e) { reply = "E" + String((e && e.message) || e).split("\\n")[0]; }
  process.stdout.write(reply, () => process.exit(0));
});
`.trim();

/** Interpreter commands to try, in order. Windows uses the Python list backwards: there `python3` is often only a store stub. */
export function foreignCommands(lang: "py" | "js"): { cmds: string[]; args: string[]; env: string } {
  return lang === "py"
    ? { cmds: ["python3", "python"], args: ["-c", PY_BOOT], env: "HATTELE_PYTHON" }
    : { cmds: ["node", "bun"], args: ["-e", JS_BOOT], env: "HATTELE_NODE" };
}

/** The request a builtin sends: field names in argument order. */
export const FOREIGN: Record<string, { lang: "py" | "js"; fields: string[] }> = {
  py_call: { lang: "py", fields: ["module", "name", "args"] },
  py_run: { lang: "py", fields: ["code", "input"] },
  npm_call: { lang: "js", fields: ["module", "name", "args"] },
};
