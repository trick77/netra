package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/trick77/netra/internal/hub/conditions"
	"github.com/trick77/netra/internal/hub/store"
)

func setIntermittent(ctx context.Context, t *testing.T, s *store.Store, host int32) {
	t.Helper()
	if _, err := s.Pool().Exec(ctx,
		`UPDATE hosts SET intermittent = true WHERE id = $1`, host); err != nil {
		t.Fatalf("flag host: %v", err)
	}
}

// postAt moves the host's last post, as an ingest at that moment would.
func postAt(ctx context.Context, t *testing.T, s *store.Store, host int32, at time.Time) {
	t.Helper()
	if _, err := s.Pool().Exec(ctx,
		`UPDATE host_current SET last_seen = $2, received_at = $2 WHERE host_id = $1`,
		host, at); err != nil {
		t.Fatalf("host_current: %v", err)
	}
}

// seedGappySamples writes thirty minutes of scrapes ending at end, a fifth of
// them missing: sporadic on an ordinary host.
func seedGappySamples(ctx context.Context, t *testing.T, s *store.Store, host int32, end time.Time) {
	t.Helper()
	for i := 29; i >= 0; i-- {
		if i%5 == 3 {
			continue
		}
		if _, err := s.Pool().Exec(ctx,
			`INSERT INTO host_samples (host_id, ts) VALUES ($1, $2)`,
			host, end.Add(-time.Duration(i)*time.Minute)); err != nil {
			t.Fatalf("host_samples: %v", err)
		}
	}
}

// passAt runs one whole evaluation at now, on a hub that is long warmed up.
func passAt(ctx context.Context, t *testing.T, s *store.Store, now time.Time) {
	t.Helper()
	e := conditions.New(s, now.Add(-24*time.Hour))
	e.SetClockForTest(func() time.Time { return now })
	if err := e.Once(ctx); err != nil {
		t.Fatalf("Once at %v: %v", now, err)
	}
}

// openSeverity is the severity of the host's open condition of this kind, ""
// when none is open.
func openSeverity(ctx context.Context, t *testing.T, s *store.Store, host int32, kind string) string {
	t.Helper()
	open, err := s.OpenConditions(ctx)
	if err != nil {
		t.Fatalf("OpenConditions: %v", err)
	}
	for _, o := range open {
		if o.Key.HostID == host && o.Key.Kind == kind {
			return o.Severity
		}
	}
	return ""
}

type presenceEvent struct {
	TS                        time.Time
	State, LastSeen, Severity string
}

func presenceEvents(ctx context.Context, t *testing.T, s *store.Store, host int32) []presenceEvent {
	t.Helper()
	rows, err := s.Pool().Query(ctx, `
		SELECT ts, detail ->> 'state', coalesce(detail ->> 'last_seen', ''), severity
		  FROM events
		 WHERE host_id = $1 AND type = 'presence' AND subject IS NULL
		 ORDER BY ts`, host)
	if err != nil {
		t.Fatalf("query presence events: %v", err)
	}
	defer rows.Close()
	var out []presenceEvent
	for rows.Next() {
		var e presenceEvent
		if err := rows.Scan(&e.TS, &e.State, &e.LastSeen, &e.Severity); err != nil {
			t.Fatalf("scan presence event: %v", err)
		}
		e.TS = e.TS.UTC()
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("read presence events: %v", err)
	}
	return out
}

func wantPresence(ctx context.Context, t *testing.T, s *store.Store, host int32, want ...presenceEvent) {
	t.Helper()
	got := presenceEvents(ctx, t, s, host)
	if len(got) != len(want) {
		t.Fatalf("presence events = %+v, want %+v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("presence event %d = %+v, want %+v", i, got[i], want[i])
		}
	}
}

// Quiet is normal for a flagged host and an outage for the one beside it.
func TestIntegrationAnIntermittentHostIsNeverSilent(t *testing.T) {
	ctx, s := condCtx(t)
	now := time.Now().UTC().Truncate(time.Minute)
	laptop := newHost(ctx, t, s, "laptop")
	server := newHost(ctx, t, s, "server")
	setIntermittent(ctx, t, s, laptop)
	seedHostCurrent(ctx, t, s, laptop, now.Add(-time.Hour))
	seedHostCurrent(ctx, t, s, server, now.Add(-time.Hour))

	passAt(ctx, t, s, now)

	if got := openSeverity(ctx, t, s, server, conditions.KindSilent); got != conditions.SeverityCritical {
		t.Errorf("server silent = %q, want critical", got)
	}
	if got := openSeverity(ctx, t, s, laptop, conditions.KindSilent); got != "" {
		t.Errorf("laptop silent = %q, want none", got)
	}
}

// A flagged host that was off within the window is not flaky.
func TestIntegrationAnIntermittentHostIsNeverSporadic(t *testing.T) {
	ctx, s := condCtx(t)
	now := time.Now().UTC().Truncate(time.Minute)
	laptop := newHost(ctx, t, s, "laptop")
	server := newHost(ctx, t, s, "server")
	setIntermittent(ctx, t, s, laptop)
	for _, host := range []int32{laptop, server} {
		seedHostCurrent(ctx, t, s, host, now)
		seedGappySamples(ctx, t, s, host, now)
	}

	passAt(ctx, t, s, now)

	if got := openSeverity(ctx, t, s, server, conditions.KindSporadic); got != conditions.SeverityWarning {
		t.Errorf("server sporadic = %q, want warning", got)
	}
	if got := openSeverity(ctx, t, s, laptop, conditions.KindSporadic); got != "" {
		t.Errorf("laptop sporadic = %q, want none", got)
	}
}

func TestIntegrationFlaggingAHostClosesItsSilence(t *testing.T) {
	ctx, s := condCtx(t)
	now := time.Now().UTC().Truncate(time.Minute)
	host := newHost(ctx, t, s, "laptop")
	seedHostCurrent(ctx, t, s, host, now.Add(-time.Hour))

	passAt(ctx, t, s, now)
	if openSeverity(ctx, t, s, host, conditions.KindSilent) == "" {
		t.Fatal("silent did not open before the flag was set")
	}

	setIntermittent(ctx, t, s, host)
	passAt(ctx, t, s, now.Add(time.Minute))
	passAt(ctx, t, s, now.Add(2*time.Minute))
	if got := openSeverity(ctx, t, s, host, conditions.KindSilent); got != "" {
		t.Errorf("silent is still open (%s) on a flagged host", got)
	}
	if d := eventDetail(ctx, t, s, host, conditions.KindSilent, "cleared"); d["reason"] != conditions.ReasonCleared {
		t.Errorf("reason = %v, want cleared", d["reason"])
	}
}

// Whatever the host is doing when the flag is set: on, off with samples still
// in the window, off for so long that none are.
func TestIntegrationFlaggingAHostClosesItsSporadic(t *testing.T) {
	for name, after := range map[string]time.Duration{
		"on":                  0,
		"off":                 time.Hour,
		"off past the window": conditions.SporadicWindow + time.Hour,
	} {
		t.Run(name, func(t *testing.T) {
			ctx, s := condCtx(t)
			start := time.Now().UTC().Truncate(time.Minute).Add(-6 * time.Hour)
			host := newHost(ctx, t, s, "laptop")
			seedHostCurrent(ctx, t, s, host, start)
			seedGappySamples(ctx, t, s, host, start)

			passAt(ctx, t, s, start)
			if openSeverity(ctx, t, s, host, conditions.KindSporadic) == "" {
				t.Fatal("sporadic did not open before the flag was set")
			}

			setIntermittent(ctx, t, s, host)
			now := start.Add(after)
			passAt(ctx, t, s, now.Add(time.Minute))
			passAt(ctx, t, s, now.Add(2*time.Minute))
			if got := openSeverity(ctx, t, s, host, conditions.KindSporadic); got != "" {
				t.Errorf("sporadic is still open (%s) on a flagged host", got)
			}
			if d := eventDetail(ctx, t, s, host, conditions.KindSporadic, "cleared"); d["reason"] != conditions.ReasonCleared {
				t.Errorf("reason = %v, want cleared", d["reason"])
			}
		})
	}
}

// One event per transition, however many passes see the state it led to.
func TestIntegrationPresenceLogsEachTransitionOnce(t *testing.T) {
	ctx, s := condCtx(t)
	start := time.Now().UTC().Truncate(time.Minute).Add(-6 * time.Hour)
	host := newHost(ctx, t, s, "laptop")
	setIntermittent(ctx, t, s, host)
	seedHostCurrent(ctx, t, s, host, start)

	passes := func(from time.Time) {
		t.Helper()
		for i := range 3 {
			passAt(ctx, t, s, from.Add(time.Duration(i)*time.Minute))
		}
	}

	// On, with no `off` before it: nothing arrived.
	passAt(ctx, t, s, start)
	wantPresence(ctx, t, s, host)

	off := start.Add(time.Hour)
	passes(off)
	wentOff := presenceEvent{off, "off", start.Format(time.RFC3339), "info"}
	wantPresence(ctx, t, s, host, wentOff)

	// Back with a single post, then quiet again.
	back := start.Add(2 * time.Hour)
	postAt(ctx, t, s, host, back)
	passAt(ctx, t, s, back)
	passAt(ctx, t, s, back.Add(time.Minute))
	cameBack := presenceEvent{back, "on", "", "info"}
	wantPresence(ctx, t, s, host, wentOff, cameBack)

	offAgain := back.Add(conditions.StaleAfter + time.Minute)
	passes(offAgain)
	wantPresence(ctx, t, s, host, wentOff, cameBack,
		presenceEvent{offAgain, "off", back.Format(time.RFC3339), "info"})
}

func TestIntegrationPresenceIsOnlyForFlaggedHostsThatReported(t *testing.T) {
	ctx, s := condCtx(t)
	now := time.Now().UTC().Truncate(time.Minute)
	unflagged := newHost(ctx, t, s, "server")
	seedHostCurrent(ctx, t, s, unflagged, now.Add(-time.Hour))
	never := newHost(ctx, t, s, "new-laptop")
	setIntermittent(ctx, t, s, never)
	// Proof the passes do write presence events.
	laptop := newHost(ctx, t, s, "laptop")
	setIntermittent(ctx, t, s, laptop)
	seedHostCurrent(ctx, t, s, laptop, now.Add(-time.Hour))

	passAt(ctx, t, s, now)
	passAt(ctx, t, s, now.Add(time.Minute))

	if got := presenceEvents(ctx, t, s, laptop); len(got) != 1 {
		t.Fatalf("laptop presence events = %+v, want one", got)
	}
	wantPresence(ctx, t, s, unflagged)
	wantPresence(ctx, t, s, never)

	// Never reported stays unjudged for both kinds, flagged or not.
	scan, err := s.ScanConditions(ctx, now, nil, hubUp)
	if err != nil {
		t.Fatalf("scan: %v", err)
	}
	for _, kind := range []string{conditions.KindSilent, conditions.KindSporadic} {
		if !scan.Unjudged[conditions.Key{HostID: never, Kind: kind}] {
			t.Errorf("%s was judged on a host that never reported", kind)
		}
	}
}

func TestIntegrationPresenceReportsADatabaseFailure(t *testing.T) {
	ctx, s := condCtx(t)
	host := newHost(ctx, t, s, "laptop")
	setIntermittent(ctx, t, s, host)
	now := time.Now().UTC()
	seedHostCurrent(ctx, t, s, host, now.Add(-time.Hour))

	for _, sql := range []string{
		// Refuses the insert, then the read.
		`ALTER TABLE events ADD CONSTRAINT no_presence CHECK (type <> 'presence')`,
		`ALTER TABLE events RENAME TO events_gone`,
	} {
		if _, err := s.Pool().Exec(ctx, sql); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
		if err := s.RecordPresence(ctx, now); err == nil {
			t.Errorf("no error after %s", sql)
		}
	}
	s.Pool().Close()
	if err := s.RecordPresence(ctx, now); err == nil {
		t.Error("no error on a closed pool")
	}
}
