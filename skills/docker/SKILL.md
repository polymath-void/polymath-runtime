<!--
  Source: AtomicBot-ai/atomic-agent, starter-skills/docker/SKILL.md
  License: MIT. Fetched + vetted 2026-12-24 (read in full, no scripts
  bundled, no exfiltration/destructive instructions).
  Project note: this skill drives the `docker` CLI. In THIS project the
  engine is nerdctl (Docker-compatible) — every `docker <cmd>` here maps
  to `nerdctl <cmd>`. The `docker missing` setup playbook does not apply:
  our engine is bundled, never installed from Docker Desktop.
-->
---
name: docker
description: Manage Docker containers, images, volumes, and Compose stacks via the `docker` CLI — list, inspect, logs, run, build, stop, remove, compose up/down. Use for local container ops.
version: 1.0.1
requires_tools:
  - os.shell.run
dangerous: true
---

# docker

Drive local containers with the [`docker`](https://docs.docker.com/) CLI. Reads
(`ps`, `images`, `logs`, `inspect`) are safe to run directly; **writes**
(`run`, `build`, `stop`, `rm`, `rmi`, `prune`, `compose down`) mutate state and
surface the runtime approval gate — confirm intent with the user first.

## Setup health check (run first, every session)

Verify with **one solo step**:

```
docker version --format "{{.Server.Version}}"
```

Outcome map:

- `exit 0` + version → daemon reachable, proceed.
- `command not found: docker` → enter **Setup playbook → "docker missing"**.
- `Cannot connect to the Docker daemon` → enter **Setup playbook → "daemon not running"**.

## Setup playbook (when prerequisites are missing)

OFFER help; do not dump docs on the user.

### docker missing

Reply:

> "Docker is not installed. On macOS, install Docker Desktop
> (https://docker.com/products/docker-desktop) or run `brew install --cask docker`, then launch the app. Tell me when it is running and I will
> re-check."

Do NOT attempt to install Docker Desktop silently — it needs a GUI launch and
privileged setup.

### daemon not running

> "Docker is installed, but the daemon is not running. Open Docker Desktop (or
> run `systemctl start docker` on Linux), then tell me when it is up."

Do not try to start the daemon via `os.shell.run` on macOS — it requires the
Desktop app.

## When to use

- "List running containers / images", "show logs for ".
- "Run / build / stop / remove a container", "bring a compose stack up/down".
- Inspecting container config, ports, networks, volumes.

## When NOT to use

- Pushing to a registry or production deploys — confirm explicitly; high risk.
- Editing Dockerfiles — use `os.fs.*` tools, then `docker build`.
- Orchestration beyond Compose (Kubernetes) — out of scope; use a `kubectl` skill.

## Common operations

All examples invoke `os.shell.run` with `cmd: "docker"`. Reads are listed first.

### Reads (safe to run directly)

| Goal | args |
| --- | --- |
| Running containers | `["ps"]` |
| All containers | `["ps", "-a"]` |
| List images | `["images"]` |
| Container logs (last 100) | `["logs", "--tail", "100", ""]` |
| Inspect | `["inspect", ""]` |
| Resource stats (one shot) | `["stats", "--no-stream"]` |
| Compose status | `["compose", "ps"]` |

### Writes (confirm with the user first; approval gate fires)

| Goal | args |
| --- | --- |
| Run detached | `["run", "-d", "--name", "web", "-p", "8080:80", "nginx"]` |
| Build image | `["build", "-t", "myapp:dev", "."]` |
| Stop container | `["stop", ""]` |
| Remove container | `["rm", ""]` |
| Remove image | `["rmi", "myapp:dev"]` |
| Exec a command | `["exec", "", "sh", "-c", "echo hi"]` |
| Compose up | `["compose", "up", "-d"]` |
| Compose down | `["compose", "down"]` |

## Bind-mounted projects: interpreter-bound directories are not portable

Applies **only when a host directory is bind-mounted into a container**
(`-v "$PWD:/app"`, or a Compose `volumes:` entry). Skip this section entirely
for native, non-container work — a plain host-side `python -m venv` is fine and
needs no warning.

A virtual environment records **absolute paths to the interpreter that built
it**. A `.venv` created inside a container stores container paths, so it stops
working the moment it is used from the host — and the reverse is equally true.

Because the directory lives in the mounted project folder, it outlives the
container and looks like an ordinary project artifact. It is not one.

Other build output written into the mount is unusable across runtimes for a
related but distinct reason — platform and ABI mismatch rather than baked-in
paths: `node_modules` containing compiled native addons, and Go or Rust build
caches. `.tox` and `.nox` hit both, since they contain real virtual
environments. Treat all of them as runtime-specific.

This is normal Python behaviour, not a fault in the project or the container.

### Worked example

Create the environment inside a container against a bind mount:

```
docker run --rm -v /Users/me/proj:/app -w /app python:3.12 python -m venv .venv
```

Inside the container the environment resolves correctly:

```
/app/.venv/bin/python3.12 -> /usr/local/bin/python3.12   # exists in the image
/app/.venv/bin/python3    -> python3.12                  # relative
/app/.venv/bin/python     -> python3.12                  # relative
```

Note which link is absolute: the **versioned** name. `python` and `python3` are
relative links pointing at it, so inspecting `bin/python3` alone shows a bare `python3.12` and reveals nothing. The interpreter path is baked in twice — in
that versioned symlink, and in the `home` key of `pyvenv.cfg`. Back on the host
neither target exists, so the very same `.venv` is dead:

```
$ .venv/bin/python --version
.venv/bin/python: No such file or directory
$ grep '^home' .venv/pyvenv.cfg
home = /usr/local/bin                                    # a container path
```

Recreate it on the host with the host interpreter — into a **separate** directory, so the two never overwrite each other:

```
python3 -m venv .venv-host
```

Then install into whichever environment matches the runtime you are about to
use. Do not attempt to "repair" a foreign `.venv`; recreating is faster and
reliable.

## Guidance

- Never run `docker system prune -a` or `volume rm` without explicit,
  unambiguous user confirmation — they delete data irreversibly.
- Prefer `docker run --rm` for one-off commands so no stopped container
  is left behind.
- Prefer named volumes over bind mounts for anything that must survive
  the container (databases, caches) — bind mounts are for source code
  you are actively editing, and only then read-only where possible.
