# Read API

Read-only access to hosts, events and conditions for a script or an agent on another machine.

What went wrong on a host in the last 3 days takes two calls:

```sh
curl -H "Authorization: Bearer $(cat ~/.config/netra/token)" \
  "https://<host>/api/v1/events?hostname=<name>&since=3d&severity=warning"
curl -H "Authorization: Bearer $(cat ~/.config/netra/token)" \
  "https://<host>/api/v1/conditions/history?hostname=<name>&since=3d&severity=warning"
```

Events are things that happened: a kernel error, a RAID array degrading, a unit failing, a container restarting, a
package upgrade. Conditions are states that open and resolve: a full disk, a failing drive, a host gone silent, load
above normal. netra stores no logs: of the kernel log only the lines matching a known problem, as events.

## Token

Create one on the Settings page under "API tokens" (30 days, 90 days or never expiring); it is shown once. Send it as
`Authorization: Bearer api_…`.

It opens GET on the routes below. Any other route or method answers 403, an unknown, expired or revoked token 401.
Rotating `BACKEND_ADMIN_TOKEN` ends every session, not these tokens: after a leak revoke them on that page too.

Errors are `{"error": "…"}`: 400 for a bad parameter value, 404 for an unknown host. An unknown parameter is ignored,
and an unknown `type` or `kind` matches nothing: neither is an error.

Times in answers are RFC 3339 in UTC, sizes are bytes.

## `GET /api/v1/events`

Newest first. Filters combine.

| Parameter | Meaning |
| --- | --- |
| `hostname` | exact, case-sensitive; not together with `host` |
| `host` | the numeric id from `/hosts`. Without `host` and `hostname`: every host. Sent empty, either one is a 400 |
| `since`, `until` | RFC 3339, unix milliseconds, or an age back from now: `3d`, `72h`, `15m`. **Default: the 24 hours before `until`**, and `until` is now |
| `severity` | this severity and above: `info`, `warning`, `critical`. **Default `info`, which is everything: to find problems pass `warning`** |
| `type` | one event type, exact (below) |
| `limit` | rows, at least 1. **Default 500**, above 5000 it is taken as 5000 |

A `+` in a time zone offset must be sent as `%2B`; `Z` needs no escaping. Events are kept 90 days: an older `since` is
accepted, but finds nothing beyond that.

The answer is a bare array, `[]` when nothing matched. There is no paging: an array as long as `limit` may be cut at the
old end, so narrow the range or raise `limit`.

| Field | Meaning |
| --- | --- |
| `id` | an opaque string |
| `host_id`, `hostname` | the host |
| `ts` | when it happened; for a condition's event, when the hub noticed |
| `type` | below |
| `subject` | what it is about: a device, array, unit, container, package. Null for the host as a whole |
| `severity` | `info`, `warning`, `critical` |
| `detail` | an object, its shape is the emitter's and depends on `type` |

### Event types

| `type` | What | `severity` | `detail` |
| --- | --- | --- | --- |
| `disk_error`, `ata_error`, `scsi_error`, `nvme_error`, `md_fail`, `fs_error`, `oom_kill`, `hw_error`, `kernel_fault` | a kernel log line of that class | `critical` | `message` (the line), `priority`, `count` (lines folded into this event), `suppressed` (further ones in the quiet time before it) |
| `thermal` | the kernel reports a CPU or zone too hot | `warning` | as above |
| `link_change` | a network link went up or down | `info` | as above |
| `mdraid` | an md array changed state, or was first seen | `critical` degraded, `warning` degraded and rebuilding, else `info` | `state`, `level`, `raid_disks`, `degraded` (missing members), `sync_action`, `prev_sync_action`, `mismatch_cnt` |
| `unit` | a systemd unit failed, or left the failed state; no other transitions | `critical` failed, else `info` | `state`, `substate`, `previous_state` |
| `container_restart` | Docker restarted a container in place | `warning` | `from`, `to`, `delta` (restarts in this event), `ts_source`: `observed` makes `ts` an upper bound |
| `container_recreate` | a container was replaced, usually a redeploy | `info` | as above, `image_from` and `image_to` if the image changed |
| `package` | a package was installed, upgraded or removed | `info` | `action` (`install`, `upgrade`, `remove`), `from_version`, `to_version` |
| `hub` | the agent could not deliver to the hub for a while | `critical` if data was lost or the token rejected, else `info` | `reason`, `outage_ms`, `failures`, `lost` |
| `presence` | an intermittent host went off or came back | `info` | `state` (`on`, `off`), `last_seen` |
| `notification` | netra sent a message about the host | `info`, `warning` if it reached no channel | `outcome` (`sent`, `partial`, `failed`), `failed`, `alerts`, `more` |
| a condition kind (below) | a condition opened, got worse or resolved | that of the condition, `info` when it resolved | `transition` (`opened`, `escalated`, `cleared`), `opened_ts`, `reason` and `open_ms` when `cleared` |

A package run of more than three is folded: three of its packages are listed, each with the run's size in `run_size`,
and one of them says in `more` how many are left out. No route lists those; `version_changed_at` in the host's
`packages` finds the ones still installed.

With `severity=warning` recoveries are missing: they are `info`. Whether a condition is over is in its history.

## `GET /api/v1/conditions/history`

Every condition open at some point in the range, resolved ones included, also when it opened before `since`.

Takes `host`, `hostname`, `since`, `until`, `severity` and `limit` as above, with the same defaults, and `kind`, one
condition kind, exact. Every condition is at least a `warning`, so only `severity=critical` leaves anything out.

`since` reaches back at most 90 days, further is a 400: resolved conditions are deleted 90 days after they resolved, and
a longer range would be incomplete without saying so.

The answer:

- `since`, `until`: the range applied.
- `conditions`, latest `opened_ts` first:
  - `id`, `host_id`, `hostname`.
  - `kind`: below. `subject`: what it is about, `""` for the host as a whole.
  - `severity`: `warning` or `critical`, the current one, or the last one before it resolved.
  - `opened_ts`: when it began. `opened_at_least`: true means it began then or earlier, netra cannot see further back.
  - `resolved_ts`: null while it is still open.
  - `resolved_reason`: `cleared`, the problem went away; `vanished`, its subject did (unmounted, drive pulled), which is
    not a recovery. Null while open.
  - `detail`: the numbers of the last measurement, shaped by the kind.

As many `conditions` as `limit` may be cut, and the ones that opened first go first, even if they are still open.

### Condition kinds

| `kind` | `subject` | `detail` |
| --- | --- | --- |
| `silent`: stopped reporting for 3 minutes | `""` | `last_seen` |
| `sporadic`: reports with gaps over the last 3 hours | `""` | `present` of `span` intervals had data |
| `failed-units`: systemd units failed | `""` | `count`, `units` (some of the names) |
| `disk`: filesystem nearly full | the mount's label | `pct`, `free`, `mount` |
| `drive`: SMART errors or wear | the device | `text` (the worst finding), `alarms` (how many), `device` |
| `array`: md array missing members; `warning` while it rebuilds | the array | `degraded` (missing members) of `raid_disks`, `level`, `sync_action`, `sync_done` of `sync_total` sectors, both absent when no sync runs |
| `stuck-tasks`: tasks hanging in uninterruptible sleep | `""` | `count`, `tasks` (the first few) |
| `temperature`: above the sensor's own normal or its limit | the sensor | `value`, `smoothed`, `warn`, `crit`, `normal`, `unit` |
| `processes`: process count above the host's normal | `""` | as for `temperature` |
| `load`: load the CPU in use does not explain, above normal | `""` | as for `temperature`, `load` (the raw load) |

## `GET /api/v1/conditions`

What is open now, on every host. No parameters.

- `conditions`: as in the history, without the `resolved_*` fields, ordered by host, and with
  - `measured_ts`: when the subject was last measured. Null for kinds about the host itself, except `stuck-tasks`.
  - `stale`: true when that is too long ago: the condition is still listed because nothing says it ended, but its
    numbers are old.
- `kinds`: every kind netra knows, open or not: `kind`, `label` (what it means, in words), `severity` (the one it opens
  at when nothing says otherwise), and for `disk` the `thresholds`. A disk is a problem when it is over the percentage
  and under the free bytes.

## `GET /api/v1/hosts`

Every host, by name: a bare array. The figures are those of the last scrape, null when the host never reported them.
For 14 minutes after the hub starts no `silent` condition opens; `received_at` shows a quiet host even then.

| Field | Meaning |
| --- | --- |
| `id` | the `{id}` in the routes below and the `host` filter above |
| `hostname` | |
| `received_at` | when the hub last heard from it. **Older than 3 minutes: not reporting**; null: never has |
| `last_seen` | the time of its newest data, by the host's own clock |
| `intermittent` | not always on: being off is normal, so it never gets a `silent` or `sporadic` condition |
| `cpu_total`, `mem_used`, `mem_total`, `uptime_s`, `threads` | CPU in percent, uptime in seconds, logical CPUs |
| `memory_installed` | the physically present memory in bytes, the size to call the machine by. `mem_total` is what the kernel can use of it: percentages go against that. Null when the agent does not know |
| `net_rx_bytes`, `net_tx_bytes` | bytes per second, all interfaces |
| `services_total`, `services_failed`, `failed_units`, `failed_since` | systemd; `failed_units` holds at most three names. Counts are null without systemd |
| `filesystems` | as in the route below, only those with a reading |
| `capabilities` | collectors that could not run or are limited, and why: `{"smart": "no-device-access"}`. Explains missing data |
| `os_name`, `location`, `provider`, `facility` | |

## `GET /api/v1/hosts/{id}`

One host: the fields above, plus `kernel`, `arch`, `host_type`, `cpu_model`, `cores`, `memory_total`, `agent_version`,
`go_version`, `fingerprint`, `latitude`, `longitude` and `created_at`.

## `GET /api/v1/hosts/{id}/…`

What a host has now, each a bare array, `[]` when there is none.

| Route | Rows |
| --- | --- |
| `containers` | `container_key` (the `subject` of container events), `name`, `image`, `docker_state`, `health`, `started_at`, `restarts_window` and `recreates_window` (in the last `restarts_window_seconds`, 24 h), `last_restart`, `labels`, `is_agent`. A stopped or removed container stays listed: its `last_seen` falls behind the host's |
| `filesystems` | `label` (the `subject` of `disk`), `mountpoint`, `total`, `used`, `free`, `ts` of the reading. Fullness as `df` shows it: `used / (used + free)`. A `ts` far behind the host's `last_seen`: unmounted or hanging |
| `addresses` | `iface`, `address`, `family` (4, 6), `scope` (`public`, `private`, …), `vrf`, `description` |
| `interfaces` | `iface`, `oper_state` (`up`, `down`, `unknown`, …; virtual ones are often `unknown`), `speed_mbps`, `duplex`, `mtu`, `mac`, `physical` |
| `drives` | `device` (the `subject` of `drive`; a reboot can give the name to another drive, the `serial` stays), `model`, `serial`, `size_bytes`, `last_seen`, and `attributes`, the latest SMART values: `id`, `raw`, `normalized`. ATA ids are the usual ones; NVMe has 1000 critical warning, 1001 percentage used, 1002 available spare, 1003 its threshold, 1004 media errors |
| `arrays` | md arrays: `name`, `level`, `state`, `raid_disks`, `degraded` (missing members), `members`, `sync_action`, `progress` (0 to 1), `speed_bps`, `eta_s`, `mismatch_cnt`, `last_sync`, `ts`, `stale`. `state` is `clean` on a degraded array too: read `degraded` |
| `packages` | `name`, `version`, `arch`, `format`, `size_bytes`, `version_changed_at` |
| `units` | only systemd units that need attention, failed or with 4 or more state changes in the last hour: `unit_name`, `state`, `substate`, `since`, `restarts_1h` (those changes). `[]` means all is well |

## Closed to tokens

The metric series, mutes, tokens, settings and other configuration, and everything that writes. For how a figure
developed over time use the web interface.
