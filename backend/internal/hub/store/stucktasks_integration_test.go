package store_test

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/trick77/netra/internal/hub/conditions"
	"github.com/trick77/netra/internal/hub/store"
	netrav1 "github.com/trick77/netra/internal/shared/gen/netra/v1"
)

func applyStuck(ctx context.Context, t *testing.T, s *store.Store, host int32,
	at time.Time, count uint32, tasks ...*netrav1.StuckTask) {
	t.Helper()
	if err := s.ApplyStuckTasks(ctx, host, &netrav1.StuckTaskSnapshot{
		TsMs: at.UnixMilli(), Count: count, Tasks: tasks,
	}); err != nil {
		t.Fatalf("ApplyStuckTasks: %v", err)
	}
}

func scanStuck(ctx context.Context, t *testing.T, s *store.Store, host int32,
	now time.Time) (conditions.Scan, conditions.Key) {
	t.Helper()
	scan, err := s.ScanConditions(ctx, now, nil, hubUp)
	if err != nil {
		t.Fatalf("ScanConditions: %v", err)
	}
	if !scan.Evaluated[conditions.KindStuckTasks] {
		t.Fatal("stuck tasks were not evaluated")
	}
	return scan, conditions.Key{HostID: host, Kind: conditions.KindStuckTasks}
}

func TestIntegrationStuckTasksOpenAndClear(t *testing.T) {
	ctx, s := condCtx(t)
	host := newHost(ctx, t, s, "stuck")
	now := time.Now().UTC().Truncate(time.Second)
	seedHostCurrent(ctx, t, s, host, now)
	began := now.Add(-12 * time.Minute)

	applyStuck(ctx, t, s, host, now, 40,
		&netrav1.StuckTask{Pid: 812, Tid: 812, Name: "nfsd", SinceMs: began.UnixMilli()},
		&netrav1.StuckTask{Pid: 812, Tid: 813, Name: "nfsd", SinceMs: began.UnixMilli()},
		&netrav1.StuckTask{Pid: 900, Tid: 900, Name: "ls", SinceMs: now.Add(-6 * time.Minute).UnixMilli()})

	scan, key := scanStuck(ctx, t, s, host, now)
	f, bad := scan.Bad[key]
	if !bad {
		t.Fatalf("not raised; unjudged=%v seen=%v", scan.Unjudged[key], scan.Seen[key])
	}
	if f.Severity != conditions.SeverityWarning || !f.OpenedTS.Equal(began) || f.OpenedAtLeast {
		t.Errorf("finding = %+v, want a warning since %v", f, began)
	}
	names, _ := f.Detail["tasks"].([]string)
	if !slices.Equal(names, []string{"nfsd (pid 812)", "ls (pid 900)"}) || f.Detail["count"] != int32(40) {
		t.Errorf("detail = %v, want 40 with nfsd once and ls", f.Detail)
	}

	// The log's opening row names them too.
	if err := s.ApplyConditions(ctx, []conditions.Action{{Open: &f}}, now); err != nil {
		t.Fatalf("ApplyConditions: %v", err)
	}
	opened := eventDetail(ctx, t, s, host, conditions.KindStuckTasks, "opened")
	if opened["count"] != 40.0 || opened["tasks"] == nil {
		t.Errorf("opening event = %v, want the count and the tasks", opened)
	}

	applyStuck(ctx, t, s, host, now, 0)
	scan, key = scanStuck(ctx, t, s, host, now)
	if _, bad := scan.Bad[key]; bad || !scan.Seen[key] {
		t.Errorf("after an empty snapshot: bad=%v seen=%v, want seen and fine", bad, scan.Seen[key])
	}

	// A replayed batch from before that.
	applyStuck(ctx, t, s, host, now.Add(-time.Minute), 1,
		&netrav1.StuckTask{Pid: 812, Tid: 812, Name: "nfsd", SinceMs: began.UnixMilli()})
	scan, key = scanStuck(ctx, t, s, host, now)
	if _, bad := scan.Bad[key]; bad {
		t.Error("an older snapshot brought the stuck tasks back")
	}
}

// An agent that does not say is not an agent that says there are none: too old
// to know the message, or restarted and not sure yet.
func TestIntegrationStuckTasksUnjudgedWithoutACurrentSnapshot(t *testing.T) {
	ctx, s := condCtx(t)
	now := time.Now().UTC().Truncate(time.Second)

	old := newHost(ctx, t, s, "old-agent")
	seedHostCurrent(ctx, t, s, old, now)
	scan, key := scanStuck(ctx, t, s, old, now)
	if !scan.Unjudged[key] || scan.Seen[key] {
		t.Errorf("no snapshot: unjudged=%v seen=%v, want unjudged only", scan.Unjudged[key], scan.Seen[key])
	}

	restarted := newHost(ctx, t, s, "restarted")
	seedHostCurrent(ctx, t, s, restarted, now)
	applyStuck(ctx, t, s, restarted, now.Add(-conditions.StaleAfter-time.Minute), 0)
	scan, key = scanStuck(ctx, t, s, restarted, now)
	if !scan.Unjudged[key] || scan.Seen[key] {
		t.Errorf("stale snapshot: unjudged=%v seen=%v, want unjudged only", scan.Unjudged[key], scan.Seen[key])
	}

	// An agent that can no longer look must not hold a condition open forever.
	blind := newHost(ctx, t, s, "blind")
	seedHostCurrent(ctx, t, s, blind, now)
	applyStuck(ctx, t, s, blind, now.Add(-2*time.Hour), 1,
		&netrav1.StuckTask{Pid: 812, Tid: 812, Name: "nfsd", SinceMs: now.Add(-3 * time.Hour).UnixMilli()})
	scan, key = scanStuck(ctx, t, s, blind, now)
	if _, bad := scan.Bad[key]; bad || scan.Unjudged[key] || scan.Seen[key] {
		t.Errorf("long gone: bad=%v unjudged=%v seen=%v, want none", bad, scan.Unjudged[key], scan.Seen[key])
	}
}
