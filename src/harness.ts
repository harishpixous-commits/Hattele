// The Harness: pure case/report helpers shared by the `hattele harness` CLI
// command, the agent daemon (`harness` method), and the MCP `hattele_harness`
// tool. The harness is Hattele's single agent evaluation loop: compile ->
// verify -> smart-memory report -> sandboxed run (single or case-based) ->
// optional native-backend parity and compile bench, producing one structured
// verdict every agent (Claude, Codex, Gemini, Copilot, Cursor, Aider, any
// MCP/daemon client) can consume identically.

export interface HarnessCase {
  name: string;
  input?: string;
  args?: string[];
  expectedStdout?: string;
  expectedExitCode?: number;
}

export interface CaseRun {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  trap?: string;
}

export interface CaseResult {
  name: string;
  pass: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  trap?: string;
  expectedStdout?: string;
  expectedExitCode: number;
  failures: string[];
}

/** Normalize program output for comparison: unify line endings, ignore trailing blank lines. */
export function normalizeStdout(s: string): string {
  return String(s ?? "").replace(/\r\n/g, "\n").replace(/\n+$/g, "");
}

/** Validate/normalize a raw cases value (JSON file, daemon params, MCP args). */
export function validateCases(raw: unknown): HarnessCase[] {
  if (!Array.isArray(raw)) throw new Error("harness cases must be a JSON array of {name?, input?, args?, expectedStdout?, expectedExitCode?}");
  return raw.map((c: any, i: number) => {
    if (!c || typeof c !== "object" || Array.isArray(c)) throw new Error(`harness case ${i + 1} must be an object`);
    if (c.input !== undefined && typeof c.input !== "string") throw new Error(`harness case ${i + 1}: input must be a string`);
    if (c.expectedStdout !== undefined && typeof c.expectedStdout !== "string") throw new Error(`harness case ${i + 1}: expectedStdout must be a string`);
    if (c.args !== undefined && (!Array.isArray(c.args) || c.args.some((a: any) => typeof a !== "string"))) throw new Error(`harness case ${i + 1}: args must be an array of strings`);
    if (c.expectedExitCode !== undefined && !Number.isInteger(c.expectedExitCode)) throw new Error(`harness case ${i + 1}: expectedExitCode must be an integer`);
    return {
      name: typeof c.name === "string" && c.name ? c.name : `case-${i + 1}`,
      input: c.input,
      args: c.args,
      expectedStdout: c.expectedStdout,
      expectedExitCode: c.expectedExitCode,
    };
  });
}

/** Validate the program arguments (daemon/MCP boundary). */
export function validateArgs(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.some((a) => typeof a !== "string")) throw new Error("harness args must be an array of strings");
  return raw as string[];
}

/** Grade one case run against its expectations. A trap always fails the case. */
export function evaluateCase(c: HarnessCase, run: CaseRun): CaseResult {
  const expectedExitCode = c.expectedExitCode ?? 0;
  const failures: string[] = [];
  if (run.trap) failures.push(`runtime trap: ${run.trap}`);
  if (run.exitCode !== expectedExitCode) failures.push(`exit code ${run.exitCode} != expected ${expectedExitCode}`);
  if (c.expectedStdout !== undefined && normalizeStdout(run.stdout) !== normalizeStdout(c.expectedStdout)) {
    failures.push(`stdout mismatch: expected ${JSON.stringify(normalizeStdout(c.expectedStdout))}, got ${JSON.stringify(normalizeStdout(run.stdout))}`);
  }
  const result: CaseResult = {
    name: c.name,
    pass: failures.length === 0,
    exitCode: run.exitCode,
    stdout: run.stdout,
    stderr: run.stderr,
    expectedExitCode,
    failures,
  };
  if (run.trap) result.trap = run.trap;
  if (c.expectedStdout !== undefined) result.expectedStdout = c.expectedStdout;
  return result;
}

export function truncateText(s: string, max = 4000): { text: string; truncated: boolean } {
  const str = String(s ?? "");
  if (str.length <= max) return { text: str, truncated: false };
  return { text: str.slice(0, max) + "\n...[truncated]", truncated: true };
}

/** Stage names that failed, in canonical pipeline order. Skipped stages (pass === null) never fail the verdict. */
export function collectFailures(stages: Record<string, { pass: boolean | null }>): string[] {
  const order = ["compile", "verify", "run", "cases", "parity"];
  return order.filter((name) => stages[name] && stages[name].pass === false);
}
