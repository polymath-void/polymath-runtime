# Docker + Container User Manual — Polymath Runtime

**For:** Shuvo (new to Docker — never used it before).
**Style:** simple Banglish, step by step, one idea at a time. Every
section ends with the exact command or tap to use.
**Machines:** your laptop (HP Pavilion g6, Linux Mint) and the Muse VM.
Both run the same system — Polymath Runtime.
**Last updated:** 2026-12-26 ~00:40 +06. Laptop install is COMPLETE
(all 4 phases). VM engine is currently DOWN after a VM reboot — see
§10 for the restart commands.

---

## 1. What is Docker? (the tiffin-box idea)

Docker is a way to run an app inside a **box**, separate from the rest
of the computer. The box has everything the app needs inside it, so the
app always works the same way — on your laptop, on the VM, anywhere.

Think of it like a tiffin box:

- **Image = the recipe.** A recipe tells you how to make the box.
  Example: `polymath/dashboard:1` is the recipe for the dashboard.
  `nginx:latest` is the recipe for the nginx web server.
- **Container = the box made from the recipe.** You cook the recipe
  once, and you get a box. You can start the box, stop it, and throw
  it away — the recipe stays, so you can always make a new box.
- **prun = our tool that builds the box and runs the project.** It is
  a small program (written in Rust). You tell it "run this project",
  and it finds the right recipe, builds the box if needed, and starts
  it. You never type raw Docker commands if you do not want to.

Three words to remember:

- **Image** — the recipe (stored on disk, reusable).
- **Container** — one running box made from an image (start/stop it).
- **Volume** — the box's storage drawer. The box itself is throwaway,
  but its data lives in a volume, so the data survives a restart.

**What to do:** nothing yet — just remember image = recipe,
container = box, prun = the tool that runs it.

---

## 2. The apps you have now

### On the laptop (all running, verified 2026-12-26 ~00:40)

| App | What it is | Container name | Port | Open it |
|-----|-----------|----------------|------|---------|
| **Dashboard** | The new GUI — manage everything from the browser | `polymath-dashboard` | :8888 | http://100.89.172.2:8888/ |
| **Hub** | PodConnect Hub (your podcast project) | `podconnect-hub-run` | :3000 | http://100.89.172.2:3000/ |
| **nginx** | Real open-source web server (NOT a demo — the container is just named `nginx-demo`) | `nginx-demo` | :80 | http://100.89.172.2:80/ |
| **neofetch** | CLI app — prints system info (Debian logo, kernel, CPU) | run on demand | — | terminal (see §6) |
| **jq** | CLI app — JSON tool, v1.6 | run on demand | — | terminal (see §6) |

### On the VM (same apps, plus one test app)

| App | What it is | Container name | Port |
|-----|-----------|----------------|------|
| **Dashboard** | Same new GUI | `polymath-dashboard` | :8888 |
| **nginx** | Real web server | `nginx-demo` | :80 |
| **docker-demo** | A TEST app I wrote ("Hello from Docker!") — not a real app, VM only, not on the laptop | `docker-demo-run` | :3000 |
| **neofetch / jq** | Same CLI apps, run on demand | — | — |

**Note:** `docker-demo` is a demo I made to prove the dashboard works.
`nginx` is a real app. Do not mix them up.

**What to do:** open the laptop dashboard on your phone now —
http://100.89.172.2:8888/ (phone needs Tailscale ON — see §9).

---

## 3. See what is running

### From the dashboard (easiest)

1. Open the dashboard (laptop: http://100.89.172.2:8888/).
2. The **Simple view** shows every app with a badge:
   `RUNNING` (green, answering) or `STOPPED`.
3. That is it — the dashboard already checked each app with a real
   request, so RUNNING means it really answers.

### From the terminal (laptop)

Open a terminal on the laptop and run:

```bash
~/polymath-runtime/engine/adapters/laptop/nerdctl.sh ps
```

This lists the running containers: name, image, and status (Up =
running). To see stopped ones too, add `-a`:

```bash
~/polymath-runtime/engine/adapters/laptop/nerdctl.sh ps -a
```

### From the terminal (VM)

On the VM, the command is different (the engine lives in the project):

```bash
cd ~/workspace/projects/polymath-docker
NERDCTL_TOML="$PWD/engine/adapters/sandbox-vm/nerdctl.toml" ./resources/runtime/bin/nerdctl ps
```

**What to do:** run the `ps` command for your machine and check the
three containers (dashboard, Hub, nginx) say `Up`.

---

## 4. Open an app

### From the dashboard GUI (Simple view)

1. Open the dashboard: http://100.89.172.2:8888/ (laptop).
2. Find the app card (e.g. PodConnect Hub).
3. If the app is RUNNING, an **Open app** button appears on the card.
4. Tap **Open app** — the app opens in a new browser tab.

The button only appears when the app's health probe is live. If the
app is STOPPED, there is no Open app button — start it first (§5).

### By typing the URL directly

You can also open any app by its address. On the laptop (Tailscale IP
`100.89.172.2`):

- Dashboard: http://100.89.172.2:8888/
- Hub: http://100.89.172.2:3000/
- nginx: http://100.89.172.2:80/

On the VM (Tailscale IP `100.116.95.51`):

- Dashboard: http://100.116.95.51:8888/
- nginx: http://100.116.95.51:80/
- docker-demo: http://100.116.95.51:3000/

**What to do:** tap **Open app** on the Hub card and confirm the Hub
page loads.

---

## 5. Start, stop, restart an app

### From the dashboard GUI (easiest)

1. Open the dashboard.
2. Find the app card.
3. Tap **Start**, **Stop**, or **Restart**. That is it — the dashboard
   runs the job and shows the result.

### From the terminal (laptop)

Stop a container (it stays, just not running):

```bash
~/polymath-runtime/engine/adapters/laptop/nerdctl.sh stop nginx-demo
```

Start it again:

```bash
~/polymath-runtime/engine/adapters/laptop/nerdctl.sh start nginx-demo
```

Restart it (stop + start in one go):

```bash
~/polymath-runtime/engine/adapters/laptop/nerdctl.sh restart nginx-demo
```

Replace `nginx-demo` with the container name (`polymath-dashboard`,
`podconnect-hub-run`).

Start a project with prun (this is how an app is first launched from
its project folder):

```bash
~/bin/prun --project ~/polymath-runtime/apps/neofetch run --detach
```

### From the terminal (VM)

Same commands, but with the VM's nerdctl:

```bash
cd ~/workspace/projects/polymath-docker
NERDCTL_TOML="$PWD/engine/adapters/sandbox-vm/nerdctl.toml" ./resources/runtime/bin/nerdctl stop nginx-demo
NERDCTL_TOML="$PWD/engine/adapters/sandbox-vm/nerdctl.toml" ./resources/runtime/bin/nerdctl start nginx-demo
```

**What to do:** stop `nginx-demo` from the dashboard, confirm its
badge turns to STOPPED, then Start it again and confirm it is RUNNING.

---

## 6. Run a CLI app (neofetch, jq)

neofetch and jq are CLI apps — they have no web page. You run them
from the terminal and they print their output.

### neofetch (system info)

On the laptop:

```bash
~/bin/prun --project ~/polymath-runtime/apps/neofetch run
```

You will see the Debian logo, `Debian GNU/Linux 12`, the kernel
(`7.0.0-56-generic`), and your HP Pavilion g6 CPU. Exit 0 means it
worked.

### jq (JSON tool, v1.6)

On the laptop:

```bash
~/bin/prun --project ~/polymath-runtime/apps/jq run
```

Check the version inside the container:

```bash
echo '{"a":1}' | ~/bin/prun --project ~/polymath-runtime/apps/jq run -- jq .a
```

It prints `1`. That is the whole test — jq read the JSON and gave
back the value of `a`.

**What to do:** run the neofetch command and check you see the
Debian logo.

---

## 7. See logs (when something is wrong)

Logs are the app's own words about what it did. If an app does not
start, the logs say why.

### From the dashboard GUI

1. Open the dashboard, find the app card.
2. Tap **Logs**. The last lines appear.

### From the terminal (laptop)

Last 50 lines of a container's log:

```bash
~/polymath-runtime/engine/adapters/laptop/nerdctl.sh logs --tail 50 nginx-demo
```

Follow the log live (new lines appear as they happen; Ctrl+C to stop):

```bash
~/polymath-runtime/engine/adapters/laptop/nerdctl.sh logs -f nginx-demo
```

### From the terminal (VM)

```bash
cd ~/workspace/projects/polymath-docker
NERDCTL_TOML="$PWD/engine/adapters/sandbox-vm/nerdctl.toml" ./resources/runtime/bin/nerdctl logs --tail 50 nginx-demo
```

**What to do:** run `logs --tail 50 nginx-demo` and check the last
lines look normal (no error at the end).

---

## 8. Install a new app

Today there are two ways. The one-tap Install screen in the dashboard
is NOT built yet (that is Phase 4 of the package-install plan) — so
installing today is done from the terminal with prun.

### How an install works (the idea)

An app is a prun project: a folder with a `polymath.yaml` + a
`Dockerfile`. Installing means: write those two files, then build the
image (`prun build --app`). The package is installed at image-build
time (apt / .deb baked into the image), never at run time. The host
stays clean — nothing is installed on the laptop itself.

### Install a package by name (apt)

1. Make the app folder (example: `htop`):

```bash
mkdir -p ~/polymath-runtime/apps/htop
```

2. Write `~/polymath-runtime/apps/htop/polymath.yaml` (copy the
   neofetch one and change the name/image/run command), and
   `~/polymath-runtime/apps/htop/Dockerfile`:

```dockerfile
FROM polymath/runtime:base-bookworm
RUN apt-get update && apt-get install -y htop && apt-get clean && rm -rf /var/lib/apt/lists/*
```

3. Build it with the new prun:

```bash
~/bin/prun --project ~/polymath-runtime/apps/htop build --app
```

4. Run it:

```bash
~/bin/prun --project ~/polymath-runtime/apps/htop run
```

### Install from a .deb file

Same shape, but the Dockerfile copies the .deb in and installs it:

```dockerfile
FROM polymath/runtime:base-bookworm
COPY myapp.deb /tmp/myapp.deb
RUN dpkg -i /tmp/myapp.deb || apt-get install -f -y
```

Put the .deb file in the app folder next to the Dockerfile, then
`prun build --app` as above. (This is exactly how jq was installed:
3 .deb files + `dpkg -i`, no network inside the build.)

### What the dashboard Install screen will be (not built yet)

When Phase 4 lands: open the dashboard → **Install app** → type a
package name (e.g. `firefox`) or pick a .deb → watch progress → the
app appears in **My apps** with a **Launch** button. Until then, use
the terminal steps above.

**What to do:** do not install anything yet unless you have a real app
in mind — tell Muse which app you want and it will write the two
files for you.

---

## 9. Remote access from the phone

Remote access works through **Tailscale**. Your phone, laptop, and VM
are all on the same private Tailscale network (tailnet). The laptop's
Tailscale IP is `100.89.172.2`.

### What you need

1. **Laptop ON** (not asleep, not off). The apps run on the laptop.
2. **Phone: Tailscale app ON and connected** to the same tailnet.

### The URLs (open in the phone browser)

- Dashboard: http://100.89.172.2:8888/
- Hub: http://100.89.172.2:3000/
- nginx: http://100.89.172.2:80/

These work from anywhere — home WiFi, mobile data, outside — because
Tailscale connects over the internet. No port forwarding, no public
IP needed.

There is also an HTTPS link for the Hub through the laptop's mini
server: https://polymath-void.tailb574ad.ts.net:8443/hub/

### If a page does not load on the phone

1. Check Tailscale is ON and connected on the phone.
2. Check the laptop is ON (not asleep).
3. On the laptop, check the container is Up (§3).

**What to do:** on your phone, with Tailscale ON, open
http://100.89.172.2:8888/ and confirm the dashboard loads.

---

## 10. When a container does not start

Work through this list in order. Stop at the step that fixes it.

### Step 1 — Look at the logs

```bash
~/polymath-runtime/engine/adapters/laptop/nerdctl.sh logs --tail 50 <container-name>
```

The last lines usually name the problem (e.g. `bind() to 0.0.0.0:80
failed (13: Permission denied)` — that was the nginx :80 problem:
rootless Docker cannot bind ports below 1024. It was fixed with
`net.ipv4.ip_unprivileged_port_start=0`, saved in
`/etc/sysctl.d/99-unprivileged-ports.conf`, so it survives reboots).

### Step 2 — Check the restart policy

A container with `restart: always` comes back by itself after a
reboot. One with no restart policy stays stopped until you start it.
Current state on the laptop:

- Hub: `restart: always` — comes back after a reboot.
- Dashboard: `restart: unless-stopped` — comes back after a reboot
  (unless you stopped it yourself).
- nginx-demo: no restart policy yet — start it by hand after a
  reboot (`nerdctl start nginx-demo`), or ask Muse to add one.

### Step 3 — The engine itself is down

If `nerdctl ps` says `cannot access containerd socket`, the engine
(containerd) is not running. This happens on the VM after every VM
reboot, and on the laptop after a laptop reboot.

**On the laptop**, restart the engine with the adapter scripts:

```bash
~/polymath-runtime/engine/adapters/laptop/start-engine.sh
~/polymath-runtime/engine/adapters/laptop/start-buildkit.sh
```

Then check it answers: `~/polymath-runtime/engine/adapters/laptop/nerdctl.sh version` — the Server line should show v2.4.4. Then start the dashboard if it is down: `~/polymath-runtime/dashboard/start-dashboard-laptop.sh`. The Hub and dashboard have restart policies, so they come back by themselves once the engine is up; nginx-demo has no restart policy, so start it by hand (`nerdctl.sh start nginx-demo`).

**On the VM**, the engine is restarted with:

```bash
cd ~/workspace/projects/polymath-docker
engine/adapters/sandbox-vm/start-engine.sh
engine/adapters/sandbox-vm/start-buildkit.sh
dashboard/start-dashboard.sh --container
```

Then check: `curl http://127.0.0.1:8888/api/health` → 200.

### Step 4 — The VM reboot wiped the stack

The VM wipes everything outside the home directory on every reboot.
Containers that were running come back as orphans (Created state,
missing state files) and cannot be started — they must be removed
and recreated:

```bash
# VM only — remove the dead container, then recreate it the same way it was made
NERDCTL_TOML="$PWD/engine/adapters/sandbox-vm/nerdctl.toml" ./resources/runtime/bin/nerdctl rm <container-name>
```

Then re-run it (dashboard: `dashboard/start-dashboard.sh
--container`; nginx: `nerdctl run -d --name nginx-demo --network
host docker.io/library/nginx:latest`).

### Step 5 — Still stuck?

Tell Muse the exact error from the logs (§7). Do not delete volumes
or images to "fix" it — that deletes data.

**What to do:** if anything is down right now, start with Step 1
(logs) and tell Muse what the last lines say.

---

## 11. Quick cheat-sheet (all commands in one place)

### Laptop

```bash
# See what is running
~/polymath-runtime/engine/adapters/laptop/nerdctl.sh ps -a
# Logs
~/polymath-runtime/engine/adapters/laptop/nerdctl.sh logs --tail 50 <name>
# Stop / start / restart
~/polymath-runtime/engine/adapters/laptop/nerdctl.sh stop <name>
~/polymath-runtime/engine/adapters/laptop/nerdctl.sh start <name>
~/polymath-runtime/engine/adapters/laptop/nerdctl.sh restart <name>
# prun
~/bin/prun --version
~/bin/prun --project ~/polymath-runtime/apps/neofetch run
~/bin/prun --project ~/polymath-runtime/apps/jq run
# Health checks (expect 200)
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8888/api/health
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:80/
```

### VM

```bash
cd ~/workspace/projects/polymath-docker
export NERDCTL_TOML="$PWD/engine/adapters/sandbox-vm/nerdctl.toml"
./resources/runtime/bin/nerdctl ps -a
./resources/runtime/bin/nerdctl logs --tail 50 <name>
./resources/runtime/bin/nerdctl stop <name>
./resources/runtime/bin/nerdctl start <name>
~/bin/prun --version
# Engine restart after a VM reboot:
engine/adapters/sandbox-vm/start-engine.sh
engine/adapters/sandbox-vm/start-buildkit.sh
dashboard/start-dashboard.sh --container
```

### Phone (Tailscale ON)

- Dashboard: http://100.89.172.2:8888/
- Hub: http://100.89.172.2:3000/
- nginx: http://100.89.172.2:80/

---

## 12. What is NOT in this manual (and why)

- **GUI app install (Firefox window on screen)** — Phase 2 of the
  package-install plan, not built yet. It needs the X11 passthrough
  in prun and a live check on your laptop screen.
- **The dashboard Install screen** — Phase 4, not built yet (§8).
- **Portability proof** (moving images to another computer) — the
  images are built per-machine from source (Road 2); the tarball
  transfer proof is not marked complete.
- **The high-performance architecture plan** — a separate draft
  (`docs/high-performance-architecture-plan.md`), not a user manual.
