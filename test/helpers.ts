import { compileSource } from "../src/cli.ts";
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

export function checkSource(source: string) {
  return compileSource(source);
}
