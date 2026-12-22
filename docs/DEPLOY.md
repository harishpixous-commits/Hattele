# Deploying Hattele apps anywhere

Hattele apps are deployable as **one binary or one container** on any host:
your own Windows/Linux machine, a VPS, Docker clouds (Fly, Render, Railway,
Heroku), AWS, or any container platform. Two commands cover everything:

```sh
hattele package examples/spa_backend.ht --platform all   # generate artifacts into dist-package/
hattele deploy  examples/spa_backend.ht --platform docker # package + docker build
```

## Port pattern (important for clouds)

Cloud platforms inject the port via the `PORT` environment variable. Read it
in Hattele instead of hardcoding:

```hattele
fn main() {
    let port = int(env_or("PORT", "3000"));
    serve(port, |req| { ... });
}
```

`hattele package` auto-detects this pattern (and literal ports) for `EXPOSE`,
compose mappings, Fly `internal_port`, ECS `containerPort`, etc.

## Choose your backend

| Backend | Command | Binary | Use when |
|---|---|---|---|
| JS (Bun) | `hattele build --exe` / package default | ~110 MB exe, or `bun run app.mjs` in Docker (`oven/bun`) | You need SQLite DB, WebSockets, AES‑GCM, gzip/regex |
| AOT (Rust) | `hattele build --aot` / `package --aot` | **~5 MB native exe**, ms startup | Smallest/fastest artifact; CLI tools and HTTP servers (single-threaded accept loop). `db_*`/`serve_ws`/AES/gzip/regex trap with a clear error — use JS backend for those |

## Docker (any cloud)

`hattele package` writes a `Dockerfile` (+ `.dockerignore`, `docker-compose.yml`,
`Procfile`, `DEPLOY.md`) into `dist-package/`:

```sh
hattele package examples/webapp.ht --platform docker
cd dist-package
docker build -t hattele-app .
docker run -d -p 3000:3000 -v hattele-data:/app/data hattele-app
# or: docker compose up -d --build
```

Multi-stage builds: Rust builder → slim runtime (AOT) or `oven/bun` (JS).
Persist SQLite under `/app/data` (open `"data/app.db"`) with a volume.

## Fly.io / Render / Railway / Heroku

- **Fly**: `hattele package --platform fly` writes `fly.toml`; `fly launch` + `fly deploy`.
- **Render**: `hattele package --platform render` writes a blueprint (`render.yaml`, Docker runtime).
- **Railway**: point it at the packaged folder/`Dockerfile`; set `PORT` in Variables (Railway injects it).
- **Heroku**: container stack (`heroku container:push web`) or slug build with the generated `Procfile` + Bun installed via buildpack (JS backend).

## AWS

`hattele package --platform aws` generates:

- `aws/ecs-task-definition.json` — Fargate task definition (logs to CloudWatch, EFS volume at `/app/data`, replace the `REPLACE_ME` image/region/account placeholders)
- `aws/cloudformation.yaml` — one-template stack: log group, ECS cluster, execution role, Fargate service, security group for the app port

Typical flow:

```sh
# 1. Build + push the image to ECR
aws ecr create-repository --repository-name hattele
docker build -t hattele-app dist-package
docker tag hattele-app <account>.dkr.ecr.<region>.amazonaws.com/hattele:latest
docker push <account>.dkr.ecr.<region>.amazonaws.com/hattele:latest

# 2. Deploy the stack
aws cloudformation deploy --stack-name hattele \
  --template-file dist-package/aws/cloudformation.yaml \
  --parameter-overrides ImageURI=<account>.dkr.ecr.<region>.amazonaws.com/hattele:latest \
  --capabilities CAPABILITY_IAM
```

Alternatives: **App Runner** (point it at the Dockerfile/ECR image — HTTPS and
scaling handled for you), **EC2/Lightsail** (run the Linux AOT binary under the
generated systemd unit), **Elastic Beanstalk** single-container Docker platform
(uses the root `Dockerfile` directly). Lambda is *not* a fit for Hattele's
long-running `serve` model — use ECS/App Runner/EC2 instead.

## Windows hosting

- **Windows Service**: build the AOT exe (`hattele build app.ht --aot -o app.exe`),
  copy it with `windows/hattele.WinSW.xml` + WinSW, run
  `windows/install-service.ps1` as Administrator — or directly:
  `hattele service install app.exe` (uses `sc.exe`; a wrapper like WinSW is
  recommended for console executables).
- **Native exe, no service**: the AOT `app.exe` runs like any console program
  (double-click, Task Scheduler, or a terminal).
- **IIS front door**: put `windows/iis-web.config` (URL Rewrite + ARR
  reverse proxy) in front of `http://localhost:<port>` for HTTPS termination
  and classic IIS hosting.

`hattele package --platform windows --aot` generates all of the above and
compiles `app.exe` for you when `rustc` is available.

## Linux VMs (systemd)

`hattele package --platform systemd` writes a unit (`User=hattele`,
`WorkingDirectory=/opt/hattele`, `Restart=always`). Copy the binary/`app.mjs`
+ `frontend/` there, drop the unit in `/etc/systemd/system/`, then
`systemctl daemon-reload && systemctl enable --now hattele`.

## Shared hosting — Bluehost / Hostinger (cPanel & hPanel)

Classic shared plans can't run daemons, Docker, or native binaries — but your
Hattele app still fits two ways:

**Node.js app (full backend, recommended).** `hattele package --platform shared`
generates `app.mjs` (transpiled JS — runs on Bun *or* Node ≥ 22 via the
`node:http`/`node:sqlite` fallbacks), `ecosystem.config.cjs` (PM2), `.htaccess`,
and `SHARED-HOSTING.md` with click-by-click steps. In hPanel/cPanel create a
Node.js application pointed at the uploaded folder with startup file `app.mjs`;
the panel injects `PORT`, which the `int(env_or("PORT", …))` pattern picks up.
Upload via File Manager, FTP, or Git deployment.

**Static-only site.** Build your React/Angular frontend, upload its `dist/` to
`public_html/` — the generated `.htaccess` provides SPA fallback routing on
Apache. The API then lives on a separate host (VPS/container), configured via
your frontend's Shelley env/config value at build time.

## VPS (Bluehost/Hostinger VPS, or any Linux VM)

You get root — use the strongest path: upload the AOT binary (or `app.mjs` +
Bun), run it under the generated **systemd** unit, and front it with **Nginx**
(`--platform nginx` writes a reverse-proxy vhost for `127.0.0.1:<port>` with
WebSocket upgrade headers; add TLS with certbot). Or run the Docker image.

## Data & secrets

- **Database**: SQLite file path is relative to the working directory — point
  it at your volume (`db_open("data/app.db")`) and enable WAL
  (`PRAGMA journal_mode=WAL`) for synced durability.
- **Secrets**: read from environment (`env("DATABASE_URL")`, …), never bake
  into source; `let secret` + taint checks in the compiler help keep them out
  of logs and error messages.
- **Sandboxing untrusted Hattele code**: run with `--sandbox --timeout-ms … --max-memory …`.
