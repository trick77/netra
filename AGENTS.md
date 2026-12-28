# netra

## Gate and release
- Gate = `make check`; local ship: `SHIP_CMD=<binary>`. `[skip patch-coverage]` skips patch coverage only.
- Commit subjects + PR titles: Go style `area: what` (`hub: …`, `agent: …`), gated by ship; release notes list them by area.
- Fresh clone: `make hooks` before the first push (no Makefile: `go run github.com/trick77/ship@master hooks`; check, conform and init install it too); without the pre-push hook a push skips the gate.
- store/read tests need TimescaleDB: the gate starts one. Without `SHIP_TEST_DSN` they skip, `make test` alone never
  catches schema drift.
- Gate starts on a fresh DB: it never sees what an image bump does to an existing one. Extension stayed old under a new
  Postgres, all jobs failed 8 days unnoticed (2026-12).
- Merge ships nothing: `gh workflow run Release -f bump=patch`. setup-agent.sh fetches `deploy/agent/` at the newest
  tag: a deploy/ change reaches hosts only with a release.

## Read API
- For scripts and agents: `docs/api.md`, opened by `api_…` tokens made under Settings. Rotating `BACKEND_ADMIN_TOKEN` signs sessions out, revokes no API token.
- Metric routes, mutes, config closed to tokens on purpose: metric shape is built for the charts and still moving, an open route is a contract. New read route stays closed until added to `tokenRoutes`.

## Schema
- Read `docs/schema.md` first; hypertables, continuous-aggregate queries and retention/compression/refresh policies are
  in the migrations only.
- `TestSchemaDoc` golden, moves with a TimescaleDB image bump too. Nothing checks a `model.go` field against a column.
  Regen in `backend/`, with `SHIP_TEST_DSN`: `SCHEMADOC_UPDATE=1 go test ./... -run TestSchemaDoc`.
