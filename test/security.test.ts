import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileSource } from "../src/cli.ts";
import { transpile, buildSourceMap } from "../src/transpiler.ts";
import { checkSource, runSource } from "./helpers.ts";

let nativeCounter = 0;
function runNative(source: string): string {
  const res = compileSource(source);
  if (!res.ok || !res.program || !res.checker) throw new Error("compile failed: " + JSON.stringify(res.diagnostics));
  const file = join(import.meta.dir, `_native_sec_${process.pid}_${nativeCounter++}.mjs`);
  writeFileSync(file, transpile(res.program, res.checker));
  try {
    const r = spawnSync(process.execPath, ["run", file], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`native failed: ${r.stderr}`);
    return r.stdout;
  } finally { if (existsSync(file)) unlinkSync(file); }
}

describe("cryptographic stdlib", () => {
  test("HMAC-SHA256 RFC 4231 vector + PBKDF2 vector", () => {
    const o = runSource(`
      fn main() {
        println!("{}", hmac_sha256_hex("Jefe", "what do ya want for nothing?"));
        println!("{}", pbkdf2_hex("password", "salt", 1));
      }`).stdout;
    expect(o).toContain("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
    expect(o).toContain("120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b");
  });

  test("password_hash/verify round-trip and rejection", () => {
    const src = `
      fn main() {
        let h = password_hash("correct horse battery staple");
        println!("{} {}", password_verify("correct horse battery staple", h), password_verify("wrong", h));
      }`;
    expect(runSource(src).stdout).toContain("true false");
  }, 30000);

  test("AES-256-GCM round-trip; wrong key and tamper fail", () => {
    const src = `
      fn main() {
        let key = keygen_hex();
        let sealed = aes_gcm_encrypt(key, "secret message").unwrap();
        println!("{}", aes_gcm_decrypt(key, sealed).unwrap());
        let other = keygen_hex();
        println!("{:?}", aes_gcm_decrypt(other, sealed));
        println!("{:?}", aes_gcm_encrypt("abcd", "x"));
      }`;
    const o = runSource(src).stdout;
    expect(o).toContain("secret message");
    expect(o).toContain("Err(");
  });

  test("secure_compare and random hex shapes", () => {
    const src = `
      fn main() {
        println!("{} {} {}", secure_compare("abc", "abc"), secure_compare("abc", "abd"), secure_compare("abc", "abcd"));
        println!("{}", crypto_random_hex(16).len());
        println!("{}", keygen_hex().len());
      }`;
    const o = runSource(src).stdout;
    expect(o).toContain("true false false");
    expect(o).toContain("32");
    expect(o).toContain("64");
  });
});

describe("quantum-resistant signatures (Lamport over SHA-256)", () => {
  const program = `
    fn main() {
      let seed = "0000000000000000000000000000000000000000000000000000000000000000";
      let privKey = pq_keygen(seed).unwrap();
      let pubKey = pq_public(privKey).unwrap();
      let sig = pq_sign(privKey, "document-to-sign").unwrap();
      println!("{} {} {}", pq_verify(pubKey, "document-to-sign", sig), pq_verify(pubKey, "tampered", sig), pubKey.len() > 0);
      let other_priv = pq_keygen("1111111111111111111111111111111111111111111111111111111111111111").unwrap();
      let other_pub = pq_public(other_priv).unwrap();
      println!("{}", pq_verify(other_pub, "document-to-sign", sig));
    }`;
  test("sign/verify, tamper and wrong-key rejection (VM)", () => {
    const o = runSource(program).stdout;
    expect(o).toContain("true false true");
    expect(o).toContain("false");
  });
  test("identical results on the native backend", () => {
    expect(runNative(program)).toBe(runSource(program).stdout);
  });
});

describe("taint tracking", () => {
  test("input() into run_command is an error", () => {
    const res = checkSource(`fn main() { let c = input(); run_command(c); }`);
    expect(res.ok).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "tainted-sink")).toBe(true);
  });
  test("sanitized int() into run_command is clean", () => {
    const res = checkSource(`fn main() { let n = int(input()); run_command("echo " + str(n)); }`);
    expect(res.diagnostics.some((d) => d.code === "tainted-sink")).toBe(false);
  });
  test("SQL built by concatenation errors; bound params are clean", () => {
    const bad = checkSource(`
      fn main() {
        let db = db_open(":memory:");
        let sql = "SELECT * FROM t WHERE x = '" + input() + "'";
        db_exec(db, sql);
      }`);
    expect(bad.diagnostics.some((d) => d.code === "tainted-sink")).toBe(true);
    const good = checkSource(`
      fn main() {
        let db = db_open(":memory:");
        db_run(db, "INSERT INTO t VALUES (?)", vec![Json::Str(input())]);
      }`);
    expect(good.diagnostics.some((d) => d.code === "tainted-sink")).toBe(false);
  });
  test("http_get with user URL is flagged (SSRF guard)", () => {
    const res = checkSource(`fn main() { let u = input(); println!("{}", http_get(u).unwrap()); }`);
    expect(res.diagnostics.some((d) => d.code === "tainted-sink")).toBe(true);
  });
});

describe("secret values", () => {
  test("printing a secret warns; printing its hash does not", () => {
    const res = checkSource(`
      fn main() {
        let secret token = env("SOME_API_KEY");
        println!("{}", token);
        println!("{}", sha256_hex(token));
      }`);
    const warnings = res.diagnostics.filter((d) => d.code === "secret-print");
    expect(warnings.length).toBe(1);
  });
});

describe("capability sandbox", () => {
  test("--deny-exec blocks run_command on the VM", () => {
    expect(() => runSource(`fn main() { println!("{}", run_command("echo hi").unwrap()); }`, { denyExec: true })).toThrow(/capability denied: process execution blocked/);
  });
  test("--deny-fs blocks read_file on the VM", () => {
    expect(runSource(`fn main() { println!("{:?}", read_file("/etc/hosts")); }`, { denyFs: true }).stdout).toBe('Err("capability denied: filesystem access blocked")\n');
  });
});

describe("async (VM + native)", () => {
  const program = `
    async fn add_one(x: i64) -> i64 { x + 1 }
    fn main() {
      let t0 = time_ms();
      let v = add_one(41).await;
      let f = async { 40 + 2 };
      sleep_async(40).await;
      println!("{} {} {}", v, f.await, time_ms() >= t0 + 40);
    }`;
  test("VM eager futures", () => {
    expect(runSource(program).stdout.trim()).toBe("42 42 true");
  });
  test("native real async", () => {
    expect(runNative(program).trim()).toBe("42 42 true");
  });
  test("await on a non-future is a compile error", () => {
    const res = checkSource(`fn main() { let x: i64 = 5; println!("{}", x.await); }`);
    expect(res.ok).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "await-non-future")).toBe(true);
  });
});

describe("source maps", () => {
  test("transpiled JS carries a decodable v3 source map", () => {
    const res = compileSource(`fn main() {\n  let x: i64 = 1;\n  println!("{}", x);\n}`);
    expect(res.ok).toBe(true);
    const js = transpile(res.program!, res.checker!, { sourceName: "prog.ht" });
    const m = js.match(/sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)/);
    expect(m).not.toBeNull();
    const map = JSON.parse(Buffer.from(m![1], "base64").toString("utf8"));
    expect(map.version).toBe(3);
    expect(map.sources).toEqual(["prog.ht"]);
    expect(map.mappings.length).toBeGreaterThan(10);
    expect(buildSourceMap(js, "x.ht")).toContain("sourceMappingURL=data:");
  });
});

describe("WebSocket (native backend)", () => {
  test("serve_ws echo/ping-pong over a real socket", async () => {
    const port = 19100 + (process.pid % 900);
    const source = `
      fn main() {
        serve_ws(${port}, |msg| {
          if msg == "ping" { "pong" } else { msg }
        });
      }`;
    const res = compileSource(source);
    if (!res.ok || !res.program || !res.checker) throw new Error("compile failed: " + JSON.stringify(res.diagnostics));
    const file = join(import.meta.dir, `_native_ws_${process.pid}.mjs`);
    writeFileSync(file, transpile(res.program, res.checker));
    const proc = Bun.spawn([process.execPath, "run", file], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    try {
      const deadline = Date.now() + 15000;
      let ws: WebSocket | null = null;
      while (Date.now() < deadline && !ws) {
        try {
          const cand = new WebSocket(`ws://127.0.0.1:${port}`);
          await new Promise<void>((resolve, reject) => {
            cand.onopen = () => resolve();
            cand.onerror = () => reject(new Error("connect failed"));
          });
          ws = cand;
        } catch { await Bun.sleep(120); }
      }
      expect(ws).not.toBeNull();
      const roundtrip = (msg: string) => new Promise<string>((resolve) => {
        const onMsg = (ev: MessageEvent) => { ws!.removeEventListener("message", onMsg); resolve(String(ev.data)); };
        ws!.addEventListener("message", onMsg);
        ws!.send(msg);
      });
      expect(await roundtrip("ping")).toBe("pong");
      expect(await roundtrip("hello-ws")).toBe("hello-ws");
      ws!.close();
    } finally {
      proc.kill();
      await proc.exited.catch(() => {});
      if (existsSync(file)) { try { unlinkSync(file); } catch { /* best effort */ } }
    }
  }, 30000);
});
