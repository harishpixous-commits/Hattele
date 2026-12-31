import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { transpile } from "../src/transpiler.ts";
import { VM } from "../src/vm.ts";

export function runSource(source: string, opts: { release?: boolean; args?: string[]; input?: string; denyNet?: boolean; denyFs?: boolean; denyFsWrite?: boolean; denyExec?: boolean; sandbox?: boolean; maxSteps?: number; timeoutMs?: number; maxMemoryBytes?: number } = {}) {
  const res = compileSource(source, { release: opts.release });
  if (!res.ok || !res.bundle) {
    const diags = [
      ...res.diagnostics.map((d) => `${d.line}:${d.col} ${d.level}: ${d.msg}`),
      ...res.compilerErrors.map((e) => `${e.line}:${e.col} error: ${e.msg}`),
      ...(res.parseError ? [`${res.parseError.line}:${res.parseError.col} ${res.parseError.msg}`] : []),
    ].join("\n");
    throw new Error("compile failed:\n" + diags);
  }
  const vm = new VM(res.bundle, {
    args: opts.args, input: opts.input, release: opts.release,
    denyNet: opts.denyNet || opts.sandbox, denyFs: opts.denyFs,
    denyFsWrite: opts.denyFsWrite || opts.sandbox, denyExec: opts.denyExec || opts.sandbox,
    maxSteps: opts.maxSteps, timeoutMs: opts.timeoutMs, maxMemoryBytes: opts.maxMemoryBytes,
  });
  try {
    const r = vm.run();
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, res, vm };
  } catch (e: any) {
    throw new Error("runtime failed: " + e.message + "\nstdout so far: " + vm.stdout);
  }
}

/** The functions of src/host.ts as a program without limits has them. */
export const host = new VM({ functions: [] } as any).host;

/** Everything a program prints, then its error or exit code, without places in the source: `(in f, line 3)`. */
export const plain = (text: string) => text.replace(/ \((in [^()]*, )?line \d+\)$/gm, "");

/** `res` run by the VM until it ends or fails. */
export function outcome(res: ReturnType<typeof compileSource>, args: string[] = [], release = false): string {
  const vm = new VM(res.bundle!, { args, release, maxSteps: 3e6 });
  let end = "";
  try { const r = vm.run(); if (r.exitCode) end = `exit ${r.exitCode}`; } catch (e: any) { end = `error: ${e.message}\n`; }
  return vm.stdout + vm.stderr + end;
}

const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => (process: unknown) => Promise<void>;
let lastJs: { res: unknown; run: (process: unknown) => Promise<void> } | undefined;
/** The same program run by the JS backend, inside this process. */
export async function jsOutcome(res: ReturnType<typeof compileSource>, args: string[] = []): Promise<string> {
  if (lastJs?.res !== res) lastJs = { res, run: new AsyncFunction("process", transpile(res.program!, res.checker!)) };
  const quit = {};
  let out = "", code: number | null = null;
  const file = { write(s: string) { if (code === null) out += s; } };
  const process = { argv: ["bun", "p.mjs", ...args], stdout: file, stderr: file, env: {}, versions: {}, on() {}, exit(c: number) { code ??= c; throw quit; } };
  try { await lastJs.run(process); } catch (e) { if (e !== quit) throw e; }
  return out + (code && !(code === 1 && /error: [^]*\n$/.test(out)) ? `exit ${code}` : "");
}

export function checkSource(source: string) {
  return compileSource(source);
}

/** The codes of all errors. */
export const codesOf = (src: string) => compileSource(src).diagnostics.filter((d) => d.level === "error").map((d) => d.code);

/** What the JS backend (release semantics) prints. */
export function jsOut(src: string): string {
  const res = compileSource(src);
  const dir = mkdtempSync(join(tmpdir(), "ht-js-"));
  try {
    const file = join(dir, "p.mjs");
    writeFileSync(file, transpile(res.program!, res.checker!));
    const r = spawnSync(process.execPath, ["run", file], { encoding: "utf8" });
    return r.stdout.replace(/\r\n/g, "\n").trim();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** VM and JS backend must print the same thing. */
export function runBoth(src: string): string {
  const vm = runSource(src).stdout.trim();
  expect(jsOut(src)).toBe(vm);
  return vm;
}

let browser: string | null | undefined;
/** A browser that can really dump a page headless, or null. Some installed ones start and print nothing. */
export function findBrowser(): string | null {
  if (browser !== undefined) return browser;
  const candidates = [
    process.env.HATTELE_BROWSER ?? "",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
  ].filter((p) => p && existsSync(p));
  browser = null;
  for (const p of candidates) {
    const profile = mkdtempSync(join(tmpdir(), "hattele-browser-"));
    const r = spawnSync(p, ["--headless=new", "--disable-gpu", "--no-sandbox", `--user-data-dir=${profile}`, "--dump-dom", "data:text/html,<p>works</p>"], { encoding: "utf8", timeout: 20000 });
    const works = r.stdout?.includes("works");
    if (!works && process.platform === "win32") {
      // The launcher may have left a detached browser behind: stop the one using this profile.
      spawnSync("powershell", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${basename(profile)}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`]);
    }
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* still closing */ }
    if (works) { browser = p; break; }
  }
  if (!browser) {
    const why = `no browser here can run headless (tried ${candidates.join(", ") || "none"}); set HATTELE_BROWSER to run the browser checks`;
    if (process.env.CI) throw new Error(why); // never skip them silently there
    console.warn(why);
  }
  return browser;
}
