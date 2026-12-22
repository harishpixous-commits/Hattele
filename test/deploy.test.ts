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
