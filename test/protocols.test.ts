import { describe, expect, test } from "bun:test";
import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { common } from "../src/common.ts";
import { checkSource, host } from "./helpers.ts";

const { __myInterpolate: myInterpolate, __myParamLiteral: myParamLiteral, __pgParamText: pgParamText } = common, { __myRsaToken: myRsaToken, __parseRsaPem: parseRsaPublicKeyPem } = host;

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const ROOT = join(import.meta.dir, "..");
let fileCounter = 0;

async function runBackend(source: string, native: boolean): Promise<{ code: number; stdout: string; stderr: string }> {
  const file = join(tmpdir(), `hattele-proto-${process.pid}-${fileCounter++}.ht`);
  writeFileSync(file, source);
  try {
    const proc = Bun.spawn([process.execPath, "run", CLI, "run", ...(native ? ["--native"] : []), file], {
      stdin: "ignore", stdout: "pipe", stderr: "pipe", cwd: ROOT,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code: code ?? 1, stdout, stderr };
  } finally {
    try { unlinkSync(file); } catch { /* best effort */ }
  }
}

async function runBackendAot(source: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const dir = mkdtempSync(join(tmpdir(), "hattele-proto-aot-"));
  try {
    const ht = join(dir, "prog.ht");
    const exe = join(dir, process.platform === "win32" ? "prog.exe" : "prog");
    writeFileSync(ht, source);
    const b = spawnSync(process.execPath, ["run", CLI, "build", ht, "--aot", "-o", exe], { encoding: "utf8", cwd: dir });
    if (b.status !== 0) return { code: b.status ?? 1, stdout: b.stdout ?? "", stderr: b.stderr ?? "" };
    const proc = Bun.spawn([exe], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code: code ?? 1, stdout, stderr };
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function rsaDecryptPkcs1(privateKey: any, data: Buffer): Buffer {
  const padded = privateDecrypt({ key: privateKey, padding: constants.RSA_NO_PADDING }, data);
  if (padded[0] !== 0 || padded[1] !== 2) throw new Error("bad PKCS#1 padding header");
  const sep = padded.indexOf(0, 2);
  if (sep < 10) throw new Error("bad PKCS#1 padding separator");
  return padded.subarray(sep + 1);
}

describe("bound parameters and MySQL safe interpolation (pure helpers)", () => {
  test("myParamLiteral escapes strings and renders json scalars", () => {
    expect(myParamLiteral({ $v: "Str", a: ["O'Reilly\\x"] })).toBe("'O\\'Reilly\\\\x'");
    expect(myParamLiteral({ $v: "Num", a: [42] })).toBe("42");
    expect(myParamLiteral({ $v: "Bool", a: [true] })).toBe("1");
    expect(myParamLiteral({ $v: "Null" })).toBe("NULL");
    expect(myParamLiteral("a' OR '1'='1")).toBe("'a\\' OR \\'1\\'=\\'1'");
  });

  test("myInterpolate only replaces outside quoted strings and counts placeholders", () => {
    const sql = myInterpolate("SELECT '?', ?, ? FROM t WHERE s = 'it''s ?'", [
      { $v: "Str", a: ["bob"] },
      { $v: "Num", a: [7] },
    ]);
    expect(sql).toBe("SELECT '?', 'bob', 7 FROM t WHERE s = 'it''s ?'");
    expect(() => myInterpolate("SELECT ?", [])).toThrow(/not enough parameters/);
    expect(() => myInterpolate("SELECT 1", [{ $v: "Num", a: [1] }])).toThrow(/placeholder/);
  });

  test("pgParamText converts Hattele values to PostgreSQL text params", () => {
    expect(pgParamText({ $v: "Null" })).toBeNull();
    expect(pgParamText({ $v: "Str", a: ["x"] })).toBe("x");
    expect(pgParamText({ $v: "Num", a: [7] })).toBe("7");
    expect(pgParamText({ $v: "Bool", a: [false] })).toBe("false");
    expect(pgParamText(12)).toBe("12");
    expect(pgParamText(true)).toBe("true");
  });
});

describe("MySQL caching_sha2_password RSA full auth (real RSA round-trip)", () => {
  test("parse PEM + encrypt: PKCS#1 v1.5 payload decrypts to (password^scramble^NUL)", () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const parsed = parseRsaPublicKeyPem(pem);
    expect(parsed.k).toBe(256);
    expect(parsed.e).toBe(65537n);
    const scramble = Uint8Array.from({ length: 20 }, (_, i) => (i * 7 + 3) & 0xff);
    const token = myRsaToken("p@ssw0rd!", scramble, pem);
    expect(token.length).toBe(256);
    const plain = rsaDecryptPkcs1(privateKey, Buffer.from(token));
    const pw = Buffer.concat([Buffer.from("p@ssw0rd!", "utf8"), Buffer.from([0])]);
    const expected = Buffer.from(pw.map((b, i) => b ^ scramble[i % scramble.length]));
    expect(plain.equals(expected)).toBe(true);
  });

  test("wrong scramble does not match and malformed PEM is rejected", () => {
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const scramble = new Uint8Array(20).fill(1);
    const token = myRsaToken("pw", scramble, pem);
    const wrong = Uint8Array.from(scramble.map((b) => b ^ 0xff));
    expect(Buffer.from(myRsaToken("pw", wrong, pem)).equals(Buffer.from(token))).toBe(false);
    expect(() => myRsaToken("pw", scramble, "not a pem")).toThrow();
  });
});

describe("PostgreSQL extended-protocol bound parameters (mock wire server)", () => {
  test("pg_query_p sends Parse/Bind values separately and decodes the row (VM + native)", async () => {
    const seen: { sql: string; params: string[] }[] = [];
    const sockets: any[] = [];
    const server = createServer((sock) => {
      sockets.push(sock);
      let buf = Buffer.alloc(0);
      let startupDone = false;
      let pendingSql = "";
      let pendingParams: string[] = [];
      const cstr = (b: Buffer, off: number) => { const z = b.indexOf(0, off); return { s: b.subarray(off, z).toString("utf8"), next: z + 1 }; };
      const sendMsg = (ty: string, payload: Buffer) => {
        const head = Buffer.alloc(5);
        head.write(ty, 0, "ascii");
        head.writeInt32BE(payload.length + 4, 1);
        sock.write(Buffer.concat([head, payload]));
      };
      const rowDesc = () => {
        const p = Buffer.alloc(2 + 5 + 18);
        p.writeInt16BE(1, 0);
        p.write("name", 2, "utf8"); p[6] = 0;
        p.writeInt32BE(0, 7); p.writeInt16BE(0, 11); p.writeInt32BE(25, 13);
        p.writeInt16BE(-1, 17); p.writeInt32BE(-1, 19); p.writeInt16BE(0, 23);
        sendMsg("T", p);
      };
      sock.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (!startupDone) {
          if (buf.length < 4) return;
          const len = buf.readInt32BE(0);
          if (buf.length < len) return;
          buf = buf.subarray(len);
          startupDone = true;
          const ok = Buffer.alloc(4); ok.writeInt32BE(0, 0);
          sendMsg("R", ok);
          sendMsg("S", Buffer.concat([Buffer.from("server_version\0"), Buffer.from("16\0")]));
          sendMsg("K", Buffer.alloc(8));
          sendMsg("Z", Buffer.from("I"));
        }
        for (;;) {
          if (buf.length < 5) return;
          const ty = String.fromCharCode(buf[0]);
          const len = buf.readInt32BE(1);
          if (buf.length < len + 1) return;
          const payload = buf.subarray(5, len + 1);
          buf = buf.subarray(len + 1);
          if (ty === "P") {
            const name = cstr(payload, 0);
            pendingSql = cstr(payload, name.next).s;
          } else if (ty === "B") {
            const portal = cstr(payload, 0);
            const stmt = cstr(payload, portal.next);
            let off = stmt.next;
            const nfmt = payload.readInt16BE(off); off += 2 + 2 * nfmt;
            const nparams = payload.readInt16BE(off); off += 2;
            const params: string[] = [];
            for (let i = 0; i < nparams; i++) {
              const plen = payload.readInt32BE(off); off += 4;
              if (plen < 0) { params.push("<null>"); continue; }
              params.push(payload.subarray(off, off + plen).toString("utf8"));
              off += plen;
            }
            pendingParams = params;
          } else if (ty === "S") {
            seen.push({ sql: pendingSql, params: pendingParams });
            rowDesc();
            const dr = Buffer.concat([Buffer.from([0, 1]), Buffer.from([0, 0, 0, 5]), Buffer.from("alice")]);
            sendMsg("D", dr);
            sendMsg("C", Buffer.from("SELECT 1\0"));
            sendMsg("Z", Buffer.from("I"));
          }
        }
      });
    });
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
    const port = (server.address() as any).port;
    const src = `
      fn main() {
        let c = pg_connect("host=127.0.0.1 port=${port} user=u password=p dbname=d").unwrap();
        let q = "SELECT name FROM users WHERE id = $1 AND name = $2";
        let rows = pg_query_p(c, q, vec![Json::Num(7.0), Json::Str("bob")]).unwrap();
        let name = match rows[0]["name"] { Json::Str(s) => s, Json::Null => "?", Json::Bool(_) => "?", Json::Num(_) => "?", Json::Arr(_) => "?", Json::Obj(_) => "?" };
        println!("row {}", name);
        let n = pg_exec_p(c, "UPDATE users SET name = $1 WHERE id = $2", vec![Json::Str("bob"), Json::Num(7.0)]).unwrap();
        println!("affected {}", n);
        pg_close(c);
      }`;
    try {
      const chk = checkSource(src);
      expect(chk.diagnostics.filter((d) => d.level === "error")).toEqual([]);
      const vm = await runBackend(src, false);
      expect(vm.code).toBe(0);
      expect(vm.stdout).toContain("row alice");
      expect(vm.stdout).toContain("affected 1");
      expect(seen[0]).toEqual({ sql: "SELECT name FROM users WHERE id = $1 AND name = $2", params: ["7", "bob"] });
      expect(seen[1]).toEqual({ sql: "UPDATE users SET name = $1 WHERE id = $2", params: ["bob", "7"] });
      const nat = await runBackend(src, true);
      expect(nat.code).toBe(0);
      expect(nat.stdout).toBe(vm.stdout);
      const aot = await runBackendAot(src);
      expect(aot.code, aot.stderr).toBe(0);
      expect(aot.stdout).toBe(vm.stdout);
    } finally {
      sockets.forEach((s) => { try { s.destroy(); } catch { /* ignore */ } });
      server.close();
    }
  }, 90000);
});

describe("MySQL caching_sha2 full-auth handshake (mock wire server)", () => {
  test("my_query_p performs RSA full auth and interpolates bound params (VM + native)", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const scramble = Buffer.from("12345678abcdefghijkl", "ascii").subarray(0, 20);
    const password = "s3cret!";
    const state = { loggedIn: false, query: "" };
    const sockets: any[] = [];
    const server = createServer((sock) => {
      sockets.push(sock);
      let buf = Buffer.alloc(0);
      let stage = 0;
      let seq = 0;
      const writePacket = (payload: Buffer) => {
        const head = Buffer.alloc(4);
        head.writeUIntLE(payload.length, 0, 3);
        head[3] = seq & 0xff;
        sock.write(Buffer.concat([head, payload]));
        seq = (seq + 1) & 0xff;
      };
      const g1 = Buffer.concat([
        Buffer.from([10]), Buffer.from("8.0.0-mock\0"), Buffer.from([1, 0, 0, 0]),
        scramble.subarray(0, 8), Buffer.from([0]),
        Buffer.from([0xff, 0xff]),
        Buffer.from([33, 2, 0]),
        Buffer.from([0xff, 0xff]),
        Buffer.from([21]), Buffer.alloc(10),
        scramble.subarray(8, 20), Buffer.from([0]),
        Buffer.from("caching_sha2_password\0"),
      ]);
      writePacket(g1);
      sock.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        for (;;) {
          if (buf.length < 4) return;
          const len = buf.readUIntLE(0, 3);
          if (buf.length < 4 + len) return;
          const payload = buf.subarray(4, 4 + len);
          buf = buf.subarray(4 + len);
          if (stage === 0) {
            stage = 1;
            writePacket(Buffer.from([0x01, 0x04]));
          } else if (stage === 1) {
            if (payload[0] !== 0x02) { writePacket(Buffer.concat([Buffer.from([0xff, 0x15, 0x04]), Buffer.from("expected public key request")])); stage = 99; continue; }
            stage = 2;
            writePacket(Buffer.concat([Buffer.from([0x01]), Buffer.from(pem, "utf8")]));
          } else if (stage === 2) {
            let plain: Buffer;
            try { plain = rsaDecryptPkcs1(privateKey, payload); }
            catch { writePacket(Buffer.concat([Buffer.from([0xff, 0x15, 0x04]), Buffer.from("#28000access denied")])); stage = 99; continue; }
            const pw = Buffer.concat([Buffer.from(password, "utf8"), Buffer.from([0])]);
            const expected = Buffer.from(pw.map((b, i) => b ^ scramble[i % scramble.length]));
            if (!plain.equals(expected)) { writePacket(Buffer.concat([Buffer.from([0xff, 0x15, 0x04]), Buffer.from("#28000access denied")])); stage = 99; continue; }
            state.loggedIn = true;
            stage = 3;
            writePacket(Buffer.from([0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]));
          } else if (stage === 3) {
            if (payload[0] !== 0x03) { writePacket(Buffer.concat([Buffer.from([0xff, 0x15, 0x04]), Buffer.from("expected COM_QUERY")])); stage = 99; continue; }
            state.query = payload.subarray(1).toString("utf8");
            stage = 4;
            seq = 1;
            writePacket(Buffer.from([0x01]));
            const col = Buffer.concat([
              Buffer.from([3]), Buffer.from("def"), Buffer.from([0]), Buffer.from([0]), Buffer.from([0]),
              Buffer.from([1]), Buffer.from("v"), Buffer.from([0]),
              Buffer.from([0x0c]), Buffer.from([33, 0, 0, 0, 1, 0, 0, 0, 0, 0]),
            ]);
            writePacket(col);
            writePacket(Buffer.from([0xfe, 0, 0, 2, 0]));
            writePacket(Buffer.from([0x02, 0x6f, 0x6b]));
            writePacket(Buffer.from([0xfe, 0, 0, 2, 0]));
          }
        }
      });
    });
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
    const port = (server.address() as any).port;
    const src = `
      fn main() {
        let c = my_connect("host=127.0.0.1 port=${port} user=root password=${password} database=test").unwrap();
        let rows = my_query_p(c, "SELECT name FROM users WHERE name = ? AND id = ?", vec![Json::Str("O'Reilly"), Json::Num(7.0)]).unwrap();
        let name = match rows[0]["v"] { Json::Str(s) => s, Json::Null => "?", Json::Bool(_) => "?", Json::Num(_) => "?", Json::Arr(_) => "?", Json::Obj(_) => "?" };
        println!("row {}", name);
        my_close(c);
      }`;
    try {
      const chk = checkSource(src);
      expect(chk.diagnostics.filter((d) => d.level === "error")).toEqual([]);
      const vm = await runBackend(src, false);
      expect(vm.code, vm.stderr).toBe(0);
      expect(state.loggedIn).toBe(true);
      expect(vm.stdout).toContain("row ok");
      expect(state.query).toBe("SELECT name FROM users WHERE name = 'O\\'Reilly' AND id = 7");
      const nat = await runBackend(src, true);
      expect(nat.code, nat.stderr).toBe(0);
      expect(nat.stdout).toBe(vm.stdout);
      state.loggedIn = false;
      state.query = "";
      const aot = await runBackendAot(src);
      expect(aot.code, aot.stderr).toBe(0);
      expect(aot.stdout).toBe(vm.stdout);
      expect(state.loggedIn).toBe(true);
      expect(state.query).toBe("SELECT name FROM users WHERE name = 'O\\'Reilly' AND id = 7");
    } finally {
      sockets.forEach((s) => { try { s.destroy(); } catch { /* ignore */ } });
      server.close();
    }
  }, 90000);
});

describe("request handlers", () => {
  // One answer that comes later than Bun's own limit of 10 idle seconds; the native server has no such limit.
  const source = (wait: number) => `async fn later(req: Request) -> Json {
    sleep_async(${wait}).await;
    Json::Str("answer for " + req.path)
}
fn main() { serve(0, |req| later(req)); }`;
  const ask = async (cmd: string[]) => {
    const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "inherit", cwd: ROOT });
    try {
      const out = proc.stdout.getReader();
      let text = "", m: RegExpMatchArray | null = null;
      while (!(m = text.match(/port (\d+)/))) { const r = await out.read(); if (r.done) throw new Error("server ended: " + text); text += new TextDecoder().decode(r.value); }
      const r = await fetch(`http://127.0.0.1:${m[1]}/x`, { timeout: false } as any);
      return `${r.status} ${await r.text()}`;
    } finally { proc.kill(); await proc.exited; }
  };
  test("a handler can be async and can take longer than ten seconds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hattele-later-"));
    try {
      const slow = join(dir, "slow.ht"), quick = join(dir, "quick.ht"), exe = join(dir, "quick.exe");
      writeFileSync(slow, source(13000));
      writeFileSync(quick, source(10));
      const js = ask([process.execPath, "run", CLI, "run", "--native", slow]);
      const b = Bun.spawn([process.execPath, "run", CLI, "build", quick, "--aot", "-o", exe], { stdout: "ignore", stderr: "inherit", cwd: dir });
      expect(await b.exited).toBe(0);
      expect(await ask([exe])).toBe('200 "answer for /x"');
      expect(await js).toBe('200 "answer for /x"');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120000);
});
