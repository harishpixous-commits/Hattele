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
| AOT (Rust) | `hattele build --aot` / `package --aot` | **~5 MB native exe**, ms startup | Smallest/fastest artifact; CLI tools and HTTP or WebSocket servers (single-threaded accept loop). SQLite (`db_*`), gzip and regex trap with a clear error and AES‑GCM gives an `Err` — use the JS backend for those |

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

## Plan-fit matrix (every tier works)

| Plan tier | What to use | Notes |
|---|---|---|
| **Free static hosting** (Netlify, Vercel, Cloudflare Pages, GitHub Pages) | `hattele package --platform static` | Publishes `frontend/dist` at the root with per-platform SPA routing (`_redirects`, `vercel.json`, `.nojekyll`+`404.html`). Frontend-only: APIs must live on a backend host below. `hattele-lib.mjs` (library build) rides along for Hattele logic in the browser. |
| **Free-tier PaaS** (Render free, Railway trial, Fly allowances) | JS Docker package (`--platform docker`) | Free dynos spin down when idle (cold starts) and have ephemeral disks — SQLite on the writable layer restarts empty; use a hosted/flow DB for persistence there. |
| **Shared hosting** (Bluehost/Hostinger cPanel & hPanel) | `--platform shared` (Node.js app) | See the shared-hosting section above. |
| **Small VPS** (512 MB–1 GB: Hostinger/Bluehost VPS, Hetzner, Lightsail…) | **AOT binary** (`--platform systemd` or Docker) | ~2–5 MB stripped binary, ms startup, tiny RSS — the sweet spot. Front with the generated Nginx vhost. |
| **Cloud containers** (Fly, Render paid, App Runner, ECS, Kubernetes) | `--platform docker|fly|aws|kubernetes` | Scale replicas horizontally for stateless APIs; SQLite stays single-writer (1 replica + PVC, or move hot data to a network DB). |
| **Dedicated / bare metal** | AOT binary under systemd | No runtime tax at all. |

## Kubernetes

`hattele package --platform kubernetes` writes `k8s/` manifests (Deployment with
resource requests/limits and probes, Service, PVC for `/app/data`, optional
Ingress, kustomization). Replace the image placeholder, then
`kubectl apply -k k8s/`. SQLite is single-writer — the template defaults to
**1 replica** on a ReadWriteOnce PVC; scale out by moving state to a network
database, not by adding SQLite replicas.

## Static hosting (free plans)

`hattele package --platform static` produces a publish-ready folder: your
`frontend/dist` (React/Angular/Vue build output) at the root, SPA routing files
for each platform (`_redirects` for Netlify/Cloudflare Pages, `vercel.json`
rewrites, `.nojekyll` + `404.html` for GitHub Pages), and `hattele-lib.mjs` —
your Hattele logic compiled to a browser-loadable JS module exporting your
functions by name. Connect the folder/repo to the host's Git integration or
drag-and-drop deploy; no server process runs there, so `/api/*` must point at
your separately deployed backend (set the API base in your frontend build env).

## Data & secrets

- **Database**: SQLite file path is relative to the working directory — point
  it at your volume (`db_open("data/app.db")`) and enable WAL
  (`PRAGMA journal_mode=WAL`) for synced durability.
- **Secrets**: read from environment (`env("DATABASE_URL")`, …), never bake
  into source; `let secret` + taint checks in the compiler help keep them out
  of logs and error messages.
- **Sandboxing untrusted Hattele code**: run with `--sandbox --timeout-ms … --max-memory …`.
  For a compiled program set `HATTELE_DENY_NET=1`, `HATTELE_DENY_FS=1`, `HATTELE_DENY_FS_WRITE=1` or
  `HATTELE_DENY_EXEC=1` in its environment; the program cannot take that back.
