# Netra

Fleet monitoring for self-hosted Linux boxes. Two pieces:

* **hub** — one central service. Stores samples in TimescaleDB, serves the
  management UI and the read/admin API, and mints one token per host.
* **agent** — one container per monitored host. Scrapes every collector this
  host can run, every 60s (`config.ScrapeInterval` — fixed, deliberately not
  configurable) and POSTs them to `<hub>/api/agent/v1/ingest`.

The agent is stateless: its backlog is an in-memory ring buffer, so there is no
data directory to back up on a monitored host.

Both images are published on every release:
`ghcr.io/trick77/netra` and `ghcr.io/trick77/netra-agent`.

![The fleet: every host's CPU, memory, fullest filesystem and traffic, the ones that need attention on top](docs/img/fleet.png)

![One host: what is wrong, the four readings, recent events and every filesystem](docs/img/host.png)

<sub>A simulated fleet (`netra-sim`), not a real one.</sub>

---

## Deploy the hub

The hub sits behind Traefik. `compose.yaml` expects a Traefik instance already
on the box, with a certificate for your hostname pre-loaded in its static
config — there is no ACME resolver on Netra's router.

```sh
docker network create traefik      # external network, shared with your other stacks
mkdir -p data/timescaledb          # bind mount for the database; no chown needed
cp .env.example .env
```

The data directory needs no `chown`: the timescaledb entrypoint starts as root
and hands `PGDATA` to postgres (uid 70) itself, whoever created the directory.
After the first start it is uid 70, mode `0700`, so backing it up needs `sudo`.
The exception is **rootless Docker or `userns-remap`** — check with `docker info
--format '{{.SecurityOptions}}'` — where container-root cannot chown it and you
must `chown -R 70:70 data/timescaledb` yourself.

Fill in the three values in `.env`:

| Variable | How |
| --- | --- |
| `POSTGRES_PASSWORD` | `openssl rand -hex 32` |
| `BACKEND_ADMIN_TOKEN` | `openssl rand -hex 32` (at most 2048 bytes: the login form caps its body) |
| `PUBLIC_FQDN` | bare hostname Traefik routes to; agents post to `https://<PUBLIC_FQDN>` |

All three ship empty and all three are required: `docker compose up` refuses to
start until they are set, rather than falling back to a value that looks like it
works. An unset `PUBLIC_FQDN` in particular used to default to a domain this
project does not own, which started cleanly, reported healthy, and left agent
ingest unreachable with nothing anywhere saying why.

## Browser sign-in

Optional. Leave `BACKEND_OIDC_ISSUER` empty and the admin token is the only way
in, exactly as before.

| Variable | |
|---|---|
| `BACKEND_OIDC_ISSUER` | the provider's issuer URL — setting it turns sign-in on |
| `BACKEND_OIDC_CLIENT_ID` | |
| `BACKEND_OIDC_CLIENT_SECRET` | |

Register `https://<PUBLIC_FQDN>/auth/callback` as the redirect URI. It is
derived from `PUBLIC_FQDN` rather than configured separately, so it cannot drift from
the name Traefik routes on.

Setting the issuer without the credentials is refused at startup rather than
falling back to token-only login: a half-configured provider should not look
like a decision. Discovery runs once at startup for the same reason — a
provider that cannot be reached stops the hub, instead of surfacing as a broken
button to whoever tries first.

**The admin token keeps working.** It is what `netra-sim` and `curl` present,
and the way back in when the identity provider is the thing that is down —
which, for a monitoring hub, is when you most need to look at it. The login
page keeps the token form alongside the sign-in button.

**Everyone who signs in is an admin.** Netra has one role, so no group or claim
is read and none is requested. Who may sign in at all is decided at the
provider, as an authorization policy on this client — not here.

**Hex, not base64.** The password is interpolated raw into `BACKEND_DB_DSN`, and
base64's `/` terminates the URL authority — a base64 password makes the hub
crash-loop against a perfectly healthy database. `.env.example` explains the
rest of each variable.

```sh
docker compose up -d
```

The hub runs its migrations on startup. `/healthz` is liveness (the compose
healthcheck, via `netra -healthcheck`); `/readyz` also pings the database and
answers 503 while it is unreachable.

### When the first start fails

**`PostgreSQL Database directory appears to contain a database; Skipping
initialization`, on a directory you are sure is empty.** It is not empty. An
earlier `docker compose up` — including one that aborted for any reason —
already ran `initdb` there, and neither `down` nor `down -v` touches a bind
mount. Check rather than assume:

```sh
sudo cat data/timescaledb/PG_VERSION      # exists ⇒ initialised
```

The log line just above that message settles it on its own: `database system
was shut down at <time>` is read out of `pg_control` inside the data directory,
so a timestamp from seconds or minutes ago is a run that wrote to *this*
directory, not a stale one from before you cleared it.

That message is also not an error on its own. A hub that starts, migrates and
reports healthy against an already-initialised directory is working correctly;
only run the reset below if you actually want to lose the data.

**Starting the database over.** Stop the stack first — deleting `PGDATA` under
a running postgres leaves the container writing into an unlinked directory:

```sh
docker compose down
sudo rm -rf data/timescaledb && mkdir -p data/timescaledb
docker compose up -d
```

The `sudo` is load-bearing. After the first start the directory is uid 70, mode
`0700`, so a plain `rm -rf` fails partway through, leaves `PG_VERSION` behind,
and produces exactly the message above on the next start — which is how an
apparently fresh directory ends up skipping initialisation.

### What is exposed

Traefik fronts the whole hub on `PUBLIC_FQDN` — agent ingest, the read API,
the admin API and the management UI. The container publishes no host port at
all, so Netra cannot collide with anything else on the box and there is no
tunnel to set up: open <https://your-hostname/> and log in with
`BACKEND_ADMIN_TOKEN`.

That makes the token the only thing between the internet and an API that mints
agent tokens and deletes hosts. Generate it with `openssl rand -hex 32` — do
not invent one — and treat it as the credential to the whole fleet. Per-user
logins arrive with OIDC in phase 2.

Changing that token logs every open session out — the session cookie is signed
with a key derived from it.

### Memory

Both containers are capped in `compose.yaml`: 512 MB for the hub, 2 GB for
timescaledb. The database is additionally told what it has — `TS_TUNE_MEMORY`
and `TS_TUNE_NUM_CPUS` — because `timescaledb-tune` reads the host's
`/proc/meminfo` rather than the container's cgroup limit, and would otherwise
size a 31 GB machine's buffer pool for a database serving a handful of agents.
Raise all four together if your fleet outgrows them. Neither container has a
CPU limit, on purpose: Docker refuses a quota above the host's CPU count.

The agent is capped at 128 MB, with `GOMEMLIMIT` at 100 MiB so its garbage
collector works before the cap rather than after. An agent that gets
OOM-killed restarts and leaves a gap in its host's charts; raise
`AGENT_MEM_LIMIT` and `AGENT_GOMEMLIMIT` together in that host's `.env`, which
`setup-agent.sh` never overwrites. It has no CPU limit either: a throttled
agent would report its own stalls as hub latency.

**Upgrading an install created before those limits existed — order matters.**
The tune step runs on first init only, so an existing `data/timescaledb` still
carries the oversized `shared_buffers`, and Postgres under the new 2 GB cap
either refuses to start or is OOM-killed. Once that happens
`docker compose exec` has nothing to exec into, so fix the config *before* the
cap takes effect.

If the database holds nothing you need — it was initialised minutes ago, the
hub never came up — the short path is to let it re-init under the new
settings:

```sh
docker compose down
rm -rf data/timescaledb && mkdir -p data/timescaledb
docker compose up -d
```

Otherwise re-tune the live config first, while the container still starts under
the old (unlimited) compose file, and only then pull this change:

```sh
docker compose exec timescaledb timescaledb-tune \
  --conf-path=/var/lib/postgresql/data/postgresql.conf \
  --memory=2GB --cpus=2 --yes
docker compose restart timescaledb
```

A fresh install needs none of this.

### Updating TimescaleDB

A new image only replaces the files; the database keeps the extension version
it was created with until it is told otherwise. The hub does that on startup
and logs `timescaledb extension updated`. There is no way back to the older
version except a backup, so take one before bumping the image.

If it logs `timescaledb extension update failed` instead, the hub still runs on
the old version. Update by hand, with the hub stopped:

```sh
docker compose stop netra
docker compose exec timescaledb psql -X -U netra -d netra -c 'ALTER EXTENSION timescaledb UPDATE'
docker compose restart timescaledb
docker compose up -d
```

The image also installs the extension into the `postgres` database, which Netra
does not use and the hub does not update. An old version left there can make the
database log `job 3 threw an error` every six hours while the hub reports no
failing job. Netra's data is not affected. Remove it once:

```sh
docker compose exec timescaledb psql -X -U netra -d postgres -c 'DROP EXTENSION timescaledb'
```

---

## Notifications

Optional. Leave `BACKEND_NOTIFY_URLS` empty and nothing is sent.

| Variable | |
|---|---|
| `BACKEND_NOTIFY_URLS` | one or more [shoutrrr](https://shoutrrr.nickfedor.com/latest/services/overview/) URLs, separated by spaces |
| `BACKEND_NOTIFY_REPEAT` | reminder interval for a condition still open, default `24h`; `0` turns reminders off |

```sh
BACKEND_NOTIFY_URLS=smtp://user:pass@mail.example.com:587/?from=netra@example.com&to=ops@example.com ntfy://ntfy.sh/my-netra
```

Spaces, not commas: shoutrrr lists recipients with commas (`to=a@x,b@x`). The
URLs carry credentials and are never logged; a URL that does not parse, or
names another service, stops the hub at startup. Channels: `smtp` (e-mail),
`ntfy`, `pushover`, `gotify`, `telegram` and `generic` (a webhook,
`generic+https://…`). SMS has no native channel; point the webhook at an SMS
provider. A message gets 45 s over all channels, then what is still out is
cancelled; a URL's own `timeout=` does not change that.

Netra up to 0.1.8 used shoutrrr v0.8. What changed for its URLs:

- **Refused at startup** (the hub does not start; the error names the channel
  and the rule): `smtp` `from=`/`to=` that are not full addresses (`to=root`
  → `to=root@example.com`); an `ntfy` topic other than up to 64 letters,
  digits, `_` and `-` (a dot is refused); a `gotify` token that is
  not an application token (`A` and 14 characters, or `gtfya.…`).
- **Redirects**: a server answering with a redirect to another host, or from
  HTTPS to HTTP, fails every send. Point the URL at the final host.
- **`generic`**: without a template it sends `text/plain` (was
  `application/json`). Query keys that are its own (`template`, `title`,
  `titlekey`, `messagekey`, `method`, `contenttype`, `disabletls`,
  `skiptlsverify`) now configure the request instead of reaching the webhook;
  `__method=PUT` still forwards `method=PUT`.
- **`gotify`**: the token travels in the `X-Gotify-Key` header (`useheader=no`
  puts it back in the query); priority 0 is no longer forced, the
  application's default applies; `skiptlsverify=yes` skips verification,
  `disabletls=yes` no longer does.
- **`pushover`**: `priority=2` is now emergency.

What is sent, one message per host per minute at most:

- **Conditions**: opened, worse (warning to critical), still open every
  `BACKEND_NOTIFY_REPEAT`, cleared. A send that fails is retried next minute;
  a restart neither repeats nor drops a message. Conditions already open when
  notifications are first turned on are announced once.
- **One channel down**: when another channel took the message, only the failed
  one gets it redelivered, every minute for up to 15 minutes. A hub restart
  forgets these redeliveries.
- **Critical events** (kernel disk/NVMe/ATA errors, OOM kills, ...): only events
  at most 15 minutes old, so an agent replaying its buffer after an outage does
  not resend the past hour. One message per host, type and device per hour.
- **The hub's own database jobs** (rollups, retention, pruning): one message
  when jobs are more than an hour overdue for a success, repeated every
  `BACKEND_NOTIFY_REPEAT`, and one when all succeed again. About no host, so it
  cannot be muted and is not in the events log; the hub's log has each job,
  with or without channels. A hub restart during an outage warns again,
  or sends no all-clear when the jobs recover right after it.

**Mutes** silence one alert: on the host page, each alert line and each
notifying critical event has a Mute, for 1 h, 24 h, permanently or (for an
open condition) until it resolves. The same trouble coming back after that is
a new alert. The API also mutes a whole kind or host:
`POST /api/v1/mutes` with `{"host_id": 3, "kind": "disk", "subject": "/var",
"until_resolved": true}`; leave out `subject` for every subject of the kind,
`kind` for the whole host, `minutes` (0 = permanently) instead of
`until_resolved`. A condition opened under a mute is announced when the mute
ends if it is still open; an all-clear under a mute is dropped.

**Not always on**: a host that is switched off at times (a laptop, a lab box)
can be flagged as such on the admin hosts page, or with
`PATCH /api/v1/hosts/{id}` and `{"intermittent": true}`. The hub then never
opens `silent` or `sporadic` on it, so a real crash of that host is not
reported; one already open is closed, with its all-clear. Going off and coming back
are logged as info events of type `presence`, which never notify. Every other
condition is judged as usual.

**Settings → Notifications** shows the configured channels (or that there are
none) and sends a test message through each, reporting per channel whether it
was accepted and why not. The test bypasses mutes and is not logged as an event.

Every message about a host is an event of type `notification` in the events log, on
its host, listing the alerts it carried and any channel it failed on. A
message that reached no channel is logged once, as a warning, until one gets
through again (and again for each alert that joins it meanwhile).

---

## Mint an agent token

Each host gets its own token, prefixed `nta_`. In the UI, add the host; or over
the admin API:

```sh
curl -s -X POST https://your-hostname/api/v1/hosts \
  -H "Authorization: Bearer $BACKEND_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"hostname":"ark"}'
```

The response is the only place the plaintext token ever appears: the hub stores
a SHA-256 of it and nothing else. A lost token is replaced
(`POST /api/v1/hosts/{id}/token`), not recovered.

A misspelt host is renamed in place (Rename on the Agents page, or
`PATCH /api/v1/hosts/{id}` with `{"hostname":"…"}`), not deleted and
recreated: history and token stay, the agent keeps running untouched.

---

## Deploy an agent

The agent image is published for `linux/amd64` and `linux/arm64` — a Raspberry
Pi 5 on 64-bit Raspberry Pi OS works. 32-bit ARM (`linux/arm/v7`) is not built,
so a 32-bit Pi OS fails at the image pull. The hub image is `linux/amd64` only.

### With the setup script (recommended)

```sh
curl -fsSL https://raw.githubusercontent.com/trick77/netra/master/setup-agent.sh | sh
```

It probes what the host actually has — cgroup v2, the Docker socket, the D-Bus
socket, the package database, utmp, SMART devices, `/etc/machine-id`, the mount
table — asks before granting anything, and writes a `compose.yaml` and `.env`
into `./netra-agent`. It installs no software; Docker pulls the agent image when
the stack starts.

Everything read-only is enabled automatically. `SYS_ADMIN` (NVMe SMART health
and wear) is the only privilege it prompts for. `pid: host` is always granted:
without it the agent reports no process count and no per-container network, and
the run states the exposure rather than offering it — see *What each collector
needs* below.

The script is **interactive by design**: it reads `/dev/tty` and fails
immediately without one. There is no unattended mode; see *Fleets* below.

Values it would otherwise prompt for can be passed as flags:

```sh
curl -fsSL https://raw.githubusercontent.com/trick77/netra/master/setup-agent.sh | sh -s -- \
  --hub-url https://netra.example.com \
  --token-file /root/nta.token \
  --location "Zurich, CH" --provider Hetzner --host-type bare_metal \
  --start
```

Other flags worth knowing: `--sys-admin`, `--output-dir`, `--force` (required to
overwrite an existing `.env`), `--template-dir` (no network at all), `--ref`.
`sh setup-agent.sh --help` lists them all. `--pid-host` is still accepted and
does nothing, so existing provisioning does not fail on an unknown option.

Even with every value passed as a flag the run still needs a terminal: the
grants are confirmed interactively unless `--sys-admin` / `--unsupported-os`
take them by name.

### By hand

Skip the script when you want to decide each mount yourself.
`deploy/agent/compose.yaml.example` is the hand-written reference and documents
every mount, capability and device inline:

```sh
cp deploy/agent/compose.yaml.example compose.yaml
cp deploy/agent/env.tmpl .env && $EDITOR .env   # replace every __PLACEHOLDER__
mkdir -p /.netra                                # filesystem marker directory
docker compose up -d
```

Only two variables are required: `AGENT_HUB_URL` and `AGENT_TOKEN`. The agent
refuses to start without either. `deploy/agent/.env.example` marks every other
variable as consumed today or specified-but-not-yet-consumed.

Two things that bite:

* Optional binds ship **commented out**. A long-form bind does not create a
  missing source — uncomment only what this host actually has. Drives are the
  exception in the compose file `setup-agent.sh` renders: it grants `/dev` plus
  device cgroup rules unconditionally, and the agent scans for drives on every
  collection, so a disk swapped or passed through later is picked up with
  nothing to re-run. In this example both ship commented out, like every other
  privilege, and they have to be uncommented together — the bind supplies the
  device nodes and the rules supply permission to open them, so either alone
  collects nothing.
* Disk usage is measured through **empty marker directories** (`/.netra`,
  `/mnt/ark/.netra`, …) bind-mounted to `/netra/fs/<label>`, never by mounting
  the data. `statfs()` reports the filesystem containing the path, so this gives
  full disk and inode metrics with zero data exposure. That target is where the
  agent measures, never what it reports: `AGENT_FS_MOUNTS` in `.env` maps each
  label back to the host mount point, so the hub is told `/mnt/ark` rather than
  a path that exists only inside the container. `setup-agent.sh` writes both
  from the same detection, and repairs the mapping on a re-run.

### Fleets

There is no unattended mode. Template `deploy/agent/compose.yaml.example` and
`deploy/agent/.env.example` from whatever provisioning system you already run.
(`AGENT_ANSWERS_FILE` exists, but it is the shell suite's test seam — positional
answers, no compatibility promise — and is not a provisioning interface.)

---

## What each collector needs

| Needs | Collectors |
| --- | --- |
| Nothing but `/proc` and `/sys` | CPU, per-core CPU, memory, load, kernelstat, vmstat, limits, netstat, procs, users, disk I/O, sensors, mdraid |
| `network_mode: host` | network, addresses |
| A mount | containers (the host's cgroup v2 hierarchy, plus the Docker socket for names **and** for per-container `net_rx`/`net_tx`), filesystems (marker dirs), systemd (D-Bus socket), packages (dpkg or apk db) |
| `pid: host` | procs, stuck tasks (threads hanging in uninterruptible sleep), and per-container `net_rx`/`net_tx` |
| An explicit privilege | SMART (`SYS_RAWIO`, plus `SYS_ADMIN` for NVMe, plus the `/dev` bind and its device cgroup rules) |

A collector that cannot run reports **why** as a capability and is skipped. It
never prevents the agent from starting, and an unavailable metric is left NULL
rather than reported as 0. So a host that grants none of the optional access
still delivers everything in the first row.

Containers are the one collector whose two mounts do different jobs. The host's
cgroup v2 hierarchy — bound to `/host/sys/fs/cgroup`, granted automatically by
both deploy paths — supplies the container **list** and every metric. The Docker
socket only names them: without it containers still report in full, keyed by raw
64-hex id instead of compose `project/service`. Not mounting it is a supported
configuration; a socket that **is** mounted and stops answering is a different
state, and there the agent reports nothing for the containers it could not name
rather than inventing an id-keyed one per outage. Do not point
`AGENT_CGROUP_ROOT` at the agent's own `/sys/fs/cgroup`; Docker's default cgroup
namespace is private, so that tree holds no other container's scope.

`pid: host` is rendered unconditionally by both deploy paths, because two
things need it and only one of them is obvious. The process count is the
obvious one. The other is per-container
networking: rx/tx counters live in each container's own network namespace,
reached through the host PID its `cgroup.procs` names, and an agent confined to
its own PID namespace cannot resolve that PID — so every container on the host
reports no traffic. It was opt-in until it became clear that declining it
silently switched off a metric nothing mentioned.

The namespace alone is not enough to tell a `network_mode: host` container from
a bridged one, and that distinction matters because a host-networked container's
`/proc/<pid>/net/dev` *is* the host's file — counting it would attribute the
whole machine's traffic to one container. Netra reads
`HostConfig.NetworkMode` from the Docker socket to answer it, which is why the
socket now earns per-container networking as well as names. The alternative,
comparing `/proc/<pid>/ns/net` against PID 1's, needs `CAP_SYS_PTRACE`: that
readlink goes through `ptrace_may_access`, which requires the capability for a
non-dumpable target *even when the uids match*, and `no-new-privileges` makes
every target non-dumpable. The counters themselves never needed it —
`/proc/<pid>/net/dev` is world-readable — so Netra does not ask for a capability
to answer a question the socket already answers. A host that declines the socket
falls back to the namespace comparison and reports a capability if it is denied,
rather than silently reporting nothing.

The namespace makes every process's `/proc` entry readable to the container,
`cmdline` and `environ` included. Netra reads neither, and
`backend/internal/agent/collector/argv_guard_test.go` fails the build if either name
appears in a Go string literal.

Netra used to report a per-process-name table as well, and no longer does. The
collector read `/proc/<pid>/stat` for every process on the host each scrape;
the kernel ptrace-checks each of those reads inside `do_task_stat`, and a
`docker-default` container fails that check against every unconfined host
process — one `apparmor="DENIED" operation="ptrace"` line a minute in the
host's kernel log, which is the log Netra exists to help an operator read. The
process **count** is unaffected: it comes from counting entries in `/proc`,
which needs no such read.

One long-standing exception remains: the logged-in session count needs either
the D-Bus socket, where logind answers it, or the `/var/run/utmp` bind. Modern
distributions have only the first — systemd 257 and later, Ubuntu 25.10 onwards,
are built without utmp because its record format overflows in 2038, so
`/run/utmp` is never created — while Alpine and other busybox systems have
neither, shipping no utmp writer and usually no logind either.

---

## Build from source

Go (hub, agent, simulator) lives in `backend/`, the React UI in `ui/`. Run
everything through `make` from the repository root.

```sh
make build          # hub + agent into bin/
make build-hub      # runs `make fe-build` first
make build-agent
```

Build the UI with `make fe-build`: it clears the stale build and keeps the
tracked `backend/internal/hub/web/dist/.gitkeep` that `go:embed` needs.

Container images: one `Containerfile`, built from the repository root. The hub is
the default target, the agent is `--target netra-agent`, e.g.
`podman build -f Containerfile --target netra-agent .`.

## Gate and tests

The gate is [ship](https://github.com/trick77/ship), configured in `ship.yaml`:

```sh
make hooks                                    # once per clone: the pre-push hook runs the gate
make check                                    # the gate by hand
make test                                     # Go tests (-race); store/read need SHIP_TEST_DSN
make fe-test                                  # UI tests
make test-setup-agent                         # setup-agent.sh's suite under sh and dash
```

The store and read tests run against real TimescaleDB: `make check` starts
`timescale/timescaledb` (ship.yaml `postgres:`) and sets `SHIP_TEST_DSN`; by hand,
point it at a superuser of your own (each test clones a migrated template database).

Releases are cut by hand: `gh workflow run Release -f bump=patch`.

## Docs

* Configuration reference: the four annotated deploy files — `compose.yaml`,
  `.env.example`, `deploy/agent/compose.yaml.example`,
  `deploy/agent/.env.example`
