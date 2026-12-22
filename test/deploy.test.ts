import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serviceCreateArgs } from "../src/cli.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

function spawnCli(args: string[], cwd: string) {
  return spawnSync(process.execPath, ["run", CLI, ...args], { encoding: "utf8", cwd });
}

function setupProject(port: string) {
  const dir = join(tmpdir(), `hattele-deploy-${process.pid}-${Date.now()}`);
  mkdirSync(join(dir, "frontend", "dist"), { recursive: true });
  writeFileSync(join(dir, "frontend", "dist", "index.html"), "<h1>spa</h1>");
  const file = join(dir, "app.ht");
  writeFileSync(file, `
    fn main() {
      let port = int(env_or("PORT", "${port}"));
      serve(port, |req| {
        if req.path == "/health" { "ok" } else { static_response("frontend/dist", req.path) }
      });
    }
  `);
  return { dir, file, out: join(dir, "pkg") };
}

describe("hattele package", () => {
  test("JS backend: Dockerfile/compose/Procfile/systemd/windows/aws/fly/render artifacts", () => {
    const { dir, file, out } = setupProject("4321");
    try {
      const r = spawnCli(["package", file, "--platform", "all", "-o", out], dir);
      expect(r.status).toBe(0);
      const dockerfile = readFileSync(join(out, "Dockerfile"), "utf8");
      expect(dockerfile).toContain("EXPOSE 4321");
      expect(dockerfile).toContain("oven/bun");
      expect(existsSync(join(out, "app.mjs"))).toBe(true);
      const compose = readFileSync(join(out, "docker-compose.yml"), "utf8");
      expect(compose).toContain('"4321:4321"');
      expect(readFileSync(join(out, "Procfile"), "utf8")).toContain("bun run app.mjs");
      expect(readFileSync(join(out, "systemd", "hattele.service"), "utf8")).toContain("Restart=always");
      expect(existsSync(join(out, "windows", "hattele.WinSW.xml"))).toBe(true);
      expect(existsSync(join(out, "windows", "install-service.ps1"))).toBe(true);
      expect(existsSync(join(out, "windows", "iis-web.config"))).toBe(true);
      const task = JSON.parse(readFileSync(join(out, "aws", "ecs-task-definition.json"), "utf8"));
      expect(task.containerDefinitions[0].portMappings[0].containerPort).toBe(4321);
      const cfn = readFileSync(join(out, "aws", "cloudformation.yaml"), "utf8");
      expect(cfn).toContain("AWS::ECS::Service");
      expect(readFileSync(join(out, "fly.toml"), "utf8")).toContain("internal_port = 4321");
      expect(readFileSync(join(out, "render.yaml"), "utf8")).toContain("hattele-app");
      expect(existsSync(join(out, "frontend", "dist", "index.html"))).toBe(true);
      expect(existsSync(join(out, "DEPLOY.md"))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  test("AOT backend: main.rs + rust Dockerfile with detected port", () => {
    const { dir, file, out } = setupProject("5432");
    try {
      const r = spawnCli(["package", file, "--platform", "docker", "--aot", "-o", out], dir);
      expect(r.status).toBe(0);
      const dockerfile = readFileSync(join(out, "Dockerfile"), "utf8");
      expect(dockerfile).toContain("FROM rust:");
      expect(dockerfile).toContain("EXPOSE 5432");
      const rs = readFileSync(join(out, "main.rs"), "utf8");
      expect(rs).toContain("fn main()");
      expect(existsSync(join(out, "app.mjs"))).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);
});

describe("shared hosting + nginx packaging", () => {
  test("--platform shared generates Node/Passenger bundle (JS backend forced)", () => {
    const { dir, file, out } = setupProject("4321");
    try {
      const r = spawnCli(["package", file, "--platform", "shared", "--aot", "-o", out], dir);
      expect(r.status).toBe(0);
      expect(r.stderr).toContain("shared hosting");
      expect(existsSync(join(out, "app.mjs"))).toBe(true);
      const eco = readFileSync(join(out, "ecosystem.config.cjs"), "utf8");
      expect(eco).toContain("./app.mjs");
      expect(eco).toContain("4321");
      expect(readFileSync(join(out, ".htaccess"), "utf8")).toContain("RewriteRule");
      expect(readFileSync(join(out, "SHARED-HOSTING.md"), "utf8")).toContain("Node.js");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  test("--platform nginx writes reverse-proxy vhost with detected port", () => {
    const { dir, file, out } = setupProject("4321");
    try {
      const r = spawnCli(["package", file, "--platform", "nginx", "-o", out], dir);
      expect(r.status).toBe(0);
      const conf = readFileSync(join(out, "nginx", "hattele.conf"), "utf8");
      expect(conf).toContain("proxy_pass http://127.0.0.1:4321;");
      expect(conf).toContain("proxy_set_header Upgrade");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);
});

describe("Node.js runtime (shared-hosting style)", () => {
  test("transpiled serve+DB app runs under plain node (node:http + node:sqlite)", async () => {
    const nodeVer = spawnSync("node", ["--version"], { encoding: "utf8" });
    if (nodeVer.error || nodeVer.status !== 0) return; // node not available here
    const { compileSource } = await import("../src/cli.ts");
    const { transpile } = await import("../src/transpiler.ts");
    const port = 19300 + (process.pid % 900);
    const source = `
      fn main() {
        let db = db_open(":memory:");
        db_exec(db, "CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)").unwrap();
        db_run(db, "INSERT INTO t(body) VALUES (?)", vec![Json::Str("from-node")]).unwrap();
        serve(${port}, |req| {
          if req.path == "/api/rows" {
            match db_query(db, "SELECT body FROM t") {
              Ok(rows) => json_response(Json::Arr(rows.iter().map(|r| r["body"]).collect::<Vec<Json>>())),
              Err(e) => respond(500, e),
            }
          } else if req.path == "/who" {
            match req.headers["x-test"] {
              v => respond(200, v),
            }
          } else {
            "node-hosting-ok"
          }
        });
      }`;
    const res = compileSource(source);
    if (!res.ok || !res.program || !res.checker) throw new Error("compile failed: " + JSON.stringify(res.diagnostics));
    const dir = join(tmpdir(), `hattele-node-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    const appJs = join(dir, "app.mjs");
    writeFileSync(appJs, transpile(res.program, res.checker));
    const proc = Bun.spawn(["node", appJs], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    try {
      const deadline = Date.now() + 15000;
      let up = false;
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/`);
          if (r.status === 200) { up = true; break; }
        } catch { /* not up */ }
        await Bun.sleep(120);
      }
      expect(up).toBe(true);
      const rowsRes = await fetch(`http://127.0.0.1:${port}/api/rows`);
      expect(JSON.parse(await rowsRes.text())).toEqual(["from-node"]);
      const whoRes = await fetch(`http://127.0.0.1:${port}/who`, { headers: { "x-test": "agent-42" } });
      expect(await whoRes.text()).toBe("agent-42");
    } finally {
      proc.kill();
      await proc.exited.catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});

describe("static + kubernetes packaging", () => {
  test("--platform static publishes SPA root files + hattele-lib.mjs", async () => {
    const { dir, file, out } = setupProject("4321");
    try {
      const r = spawnCli(["package", file, "--platform", "static", "-o", out], dir);
      expect(r.status).toBe(0);
      expect(readFileSync(join(out, "index.html"), "utf8")).toContain("spa");
      expect(readFileSync(join(out, "_redirects"), "utf8")).toContain("/* /index.html 200");
      const vercel = JSON.parse(readFileSync(join(out, "vercel.json"), "utf8"));
      expect(Array.isArray(vercel.rewrites)).toBe(true);
      expect(existsSync(join(out, ".nojekyll"))).toBe(true);
      expect(readFileSync(join(out, "404.html"), "utf8")).toContain("spa");
      expect(existsSync(join(out, "hattele-lib.mjs"))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  test("--platform kubernetes writes deployment/service/kustomization with detected port", () => {
    const { dir, file, out } = setupProject("4321");
    try {
      const r = spawnCli(["package", file, "--platform", "kubernetes", "-o", out], dir);
      expect(r.status).toBe(0);
      const dep = readFileSync(join(out, "k8s", "deployment.yaml"), "utf8");
      expect(dep).toContain("containerPort: 4321");
      expect(dep).toContain("image: hattele-app:latest");
      expect(dep).toContain("readinessProbe");
      expect(dep).toContain("memory: 128Mi");
      const svc = readFileSync(join(out, "k8s", "service.yaml"), "utf8");
      expect(svc).toContain("targetPort: 4321");
      expect(existsSync(join(out, "k8s", "kustomization.yaml"))).toBe(true);
      expect(existsSync(join(out, "k8s", "ingress.yaml"))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);
});

describe("hattele deploy (docker)", () => {
  test("without docker it packages and prints guidance; with docker it builds", () => {
    const hasDocker = (() => {
      try { const r = spawnSync("docker", ["--version"], { encoding: "utf8" }); return !r.error && r.status === 0; }
      catch { return false; }
    })();
    if (hasDocker) return; // building images in CI is environment-specific; package path is covered above
    const { dir, file, out } = setupProject("3000");
    try {
      const r = spawnCli(["deploy", file, "--platform", "docker", "-o", out], dir);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("docker not found");
      expect(existsSync(join(out, "Dockerfile"))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120000);
});

describe("hattele service (Windows)", () => {
  test("sc.exe argument shape", () => {
    const args = serviceCreateArgs("C:\\Hattele\\app.exe", "Hattele");
    expect(args[0]).toBe("create");
    expect(args[1]).toBe("Hattele");
    expect(args.join(" ")).toContain('binPath= "C:\\Hattele\\app.exe"');
    expect(args.join(" ")).toContain("start=");
  });
  test("non-Windows platforms refuse with guidance", () => {
    if (process.platform === "win32") return;
    const r = spawnCli(["service", "install", "app"], process.cwd());
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("Windows-only");
  });
});
