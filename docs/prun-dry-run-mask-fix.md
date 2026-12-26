# prun dry-run credential-mask fix

Date: 2026-12-25. VM copy only (`~/workspace/projects/polymath-docker/prun/`).
Nothing on the laptop, `~/bin/prun`, PLAN.md or dashboard/server code was touched.

## What leaked

`prun run --dry-run` printed the egress proxy credential unmasked.
The proxy value reaches a `nerdctl run` argv as a standalone
`KEY=value` arg after `--env` (see `proxy_env_args` in
`src/engine.rs`), and a `nerdctl build` argv as `--build-arg
KEY=value` (see `proxy_build_args`). The `--app` build path already
masked its dry-run output (`src/main.rs`, `cmd_build_app`); the
other dry-run print sites printed the raw argv.

## Sites fixed (all in `src/main.rs`, all now routed through `engine::mask_proxy_values`)

| Site | Command | Before |
| --- | --- | --- |
| `cmd_run` dry-run | `prun run --dry-run` | raw `argv` printed |
| `cmd_build` dry-run | `prun build --dry-run` | raw `argv` printed |
| `cmd_build_runtime` dry-run | `prun build --runtime-only --dry-run` | raw `args` printed |
| service dry-run loop | `prun run --dry-run` with services | raw `sargs` printed (service argv carries the same proxy env args) |
| `cmd_test` dry-run | `prun test --dry-run` | test command now passed through `mask_credential_urls` |
| `config set` dry-run | `prun config set --dry-run` | proxy-key values print as `***`; other values scrubbed of credential URLs |

Checked and left unchanged: `clean` / `prune` dry-run (volume names
only, no proxy values can appear). The non-dry-run `config set`
echo prints a value the user typed themselves; the host-env proxy
credential never flows through it, so it is out of scope.

Note on `build --runtime-only`: its argv carries no proxy args at
all (only the `*_VERSION` / `*_SHA256` toolchain pins), so its
dry-run output had no credential to mask — the masker is applied
there as defence in depth. The proxy-carrying build path is
`build --app`, which is verified masked below.

## Masker extension (`src/engine.rs`)

`mask_proxy_values` previously only handled `--build-arg KEY=value`
and bare `KEY=value` args. It now also handles:

- `-e` / `--env` as the flag before a standalone `KEY=value` arg
  (the run/service argv shape);
- joined flag forms `--build-arg=KEY=value`, `--env=KEY=value`;
- a bare credential URL as its own arg
  (`http://user:pass@host:3128`) — no `KEY=` to key on;
- a credential URL embedded in a non-proxy `KEY=value` pair
  (e.g. `DATABASE_URL=postgres://user:pass@host/db`) — only the
  userinfo between `://` and `@` becomes `***`, via the new public
  helper `mask_credential_urls`.

Non-proxy args pass through byte-identical. A bare value after
`-e`/`--env` with no `=` and no credential URL is a var-name
passthrough (`--env FOO`), not a secret, and is left alone.

## Tests

Full suite green: **50/50** (34 unit + 16 integration; was 45/45
before this change). New tests:

- `mask_proxy_values_masks_env_flag_standalone_values` — the
  run-style argv (`--env` / `-e` + `KEY=value`), secret absent,
  non-proxy env intact.
- `mask_proxy_values_masks_bare_credential_urls_and_joined_flags` —
  joined flags, bare credential URL, embedded `DATABASE_URL`
  userinfo, plain URLs untouched.
- `mask_proxy_values_masks_build_runtime_argv_shape` — build argv
  with toolchain pins + proxy build args; pins and tag intact.
- `mask_credential_urls_leaves_plain_text_untouched`.
- CLI: `run_dry_run_masks_proxy_credentials` — real binary,
  `prun run --dry-run` with a fake proxy credential in the
  environment; asserts `http_proxy=***` / `https_proxy=***` and
  that the fake secret never appears.

One failure on the first run was the live test
`test_mode_runs_live_in_base_image` (exit 4, engine down — the
bundled engine was not running after the VM restarts). Recovered
per rule #29 by starting it with
`engine/adapters/sandbox-vm/start-engine.sh` (containerd PID 3343,
nerdctl server v2.4.4); the full suite then passed 50/50.

## Live verification (new binary, `apps/neofetch`, boolean checks only)

- `prun run --dry-run`: exit 0, `http_proxy=***` ×1,
  `https_proxy=***` ×1, `grep -cE 'https?://[^ ]*@'` = 0,
  live proxy value absent from output: PASS.
- `prun build --app --dry-run`: exit 0, `http_proxy=***` ×1,
  `https_proxy=***` ×1, credential-URL matches = 0,
  live proxy value absent: PASS.
- `prun build --runtime-only --dry-run`: exit 0, credential-URL
  matches = 0, live proxy value absent: PASS (no proxy args in
  this argv, so no `***` appears — nothing to mask).
- `prun run --dry-run` with a service (temp copy of neofetch +
  a `cache` service): exit 0, service line printed once,
  `http_proxy=***` ×2 (service + run lines), credential-URL
  matches = 0, live proxy value absent: PASS.

## Binary — NOT activated

New binary: `prun/target/release/prun`, 2,078,864 bytes,
sha256 prefix `4d8f718dc24510bc`, built 2026-12-25 14:20 with
`cargo build --release --offline --locked`. It is **not**
activated: `~/bin/prun` still holds the old binary. Activation
and any PLAN.md update are left for Shuvo's call.

Activation command (do NOT run without his go):

```sh
cp ~/workspace/projects/polymath-docker/prun/target/release/prun ~/bin/prun
```

## Still open (not fixed here)

- `build --runtime-only` `--add-host` gap: the runtime build does
  not pin the egress proxy hostname (`--add-host
  hatch-egress-proxy:<gateway>`), unlike the `--app` build. That is
  a separate change and is still open.
