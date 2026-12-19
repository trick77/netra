package store_test

import (
	"context"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/trick77/netra/internal/hub/conditions"
	"github.com/trick77/netra/internal/hub/store"
	netrav1 "github.com/trick77/netra/internal/shared/gen/netra/v1"
)

func mdSnap(at time.Time, arrays ...*netrav1.MdArray) *netrav1.MdSnapshot {
	return &netrav1.MdSnapshot{TsMs: at.UnixMilli(), Arrays: arrays}
}

func mdArray(name, sync string) *netrav1.MdArray {
	return &netrav1.MdArray{
		Name: name, Level: "raid1", RaidDisks: 2, State: "clean", SyncAction: sync,
		Members: []*netrav1.MdMember{
			{Device: "sdc1", State: "in_sync", Slot: proto.Uint32(0)},
			{Device: "sdd1", State: "in_sync", Slot: proto.Uint32(1)},
		},
	}
}

// mdRows is md_arrays for one host: name → sync_action.
func mdRows(t *testing.T, s *store.Store, hostID int32) map[string]string {
	t.Helper()
	rows, err := s.Pool().Query(context.Background(),
		`SELECT name, sync_action FROM md_arrays WHERE host_id = $1`, hostID)
	if err != nil {
		t.Fatalf("read md_arrays: %v", err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var name, sync string
		if err := rows.Scan(&name, &sync); err != nil {
			t.Fatalf("scan: %v", err)
		}
		out[name] = sync
	}
	return out
}

// A snapshot is the whole set: what it omits is gone, an empty one clears the
// host, and one older than what is stored changes nothing.
func TestIntegrationApplyMdSnapshotReplacesTheSet(t *testing.T) {
	ctx := context.Background()
	s := openMigrated(t)
	id := seedInterfaceHost(t, s, "md-host")
	t0 := time.Now().Add(-5 * time.Minute).Truncate(time.Millisecond)

	// Given: two arrays, one of them checking.
	if err := s.ApplyMdSnapshot(ctx, id, mdSnap(t0, mdArray("md1", "check"), mdArray("md2", "idle"))); err != nil {
		t.Fatalf("ApplyMdSnapshot: %v", err)
	}
	if got := mdRows(t, s, id); got["md1"] != "check" || got["md2"] != "idle" {
		t.Fatalf("rows = %v", got)
	}

	// When: md2 is gone and md1 finished.
	if err := s.ApplyMdSnapshot(ctx, id, mdSnap(t0.Add(time.Minute), mdArray("md1", "idle"))); err != nil {
		t.Fatalf("ApplyMdSnapshot: %v", err)
	}
	if got := mdRows(t, s, id); len(got) != 1 || got["md1"] != "idle" {
		t.Fatalf("rows after md2 left = %v, want md1 idle alone", got)
	}

	// When: a replayed, older snapshot arrives.
	if err := s.ApplyMdSnapshot(ctx, id, mdSnap(t0, mdArray("md1", "check"), mdArray("md2", "idle"))); err != nil {
		t.Fatalf("ApplyMdSnapshot: %v", err)
	}
	if got := mdRows(t, s, id); len(got) != 1 || got["md1"] != "idle" {
		t.Fatalf("an older snapshot moved the rows: %v", got)
	}

	// When: the host has no arrays any more.
	if err := s.ApplyMdSnapshot(ctx, id, mdSnap(t0.Add(2*time.Minute))); err != nil {
		t.Fatalf("ApplyMdSnapshot: %v", err)
	}
	if got := mdRows(t, s, id); len(got) != 0 {
		t.Errorf("rows after an empty snapshot = %v, want none", got)
	}
}

// A load condition says which md arrays were at work: a scrub parks threads
// in I/O wait, which Linux counts as load on a quiet CPU.
func TestIntegrationLoadConditionNamesTheArraysAtWork(t *testing.T) {
	ctx, s := condCtx(t)
	host := newHost(ctx, t, s, "md-load")
	now := time.Now().UTC().Truncate(time.Minute)
	seedHostCurrent(ctx, t, s, host, now)

	// Eight days at a load of 1.5, then three quarters of an hour at 9 -- past
	// LoadOpenFor -- with md1 checking and md2 idle.
	seedHostSeries(ctx, t, s, host, now.Add(-45*time.Minute), 8*24*60, 300, 1.5)
	seedHostSeries(ctx, t, s, host, now, 45, 300, 9)
	if err := s.ApplyMdSnapshot(ctx, host, mdSnap(now, mdArray("md1", "check"), mdArray("md2", "idle"))); err != nil {
		t.Fatalf("ApplyMdSnapshot: %v", err)
	}

	if err := s.FoldSamples(ctx); err != nil {
		t.Fatalf("FoldSamples: %v", err)
	}
	// The fold reads a week back at most, and the host kinds want more than a
	// week of watching: backdate the state's start as a host running for a
	// month would have it.
	if _, err := s.Pool().Exec(ctx,
		`UPDATE metric_ewma SET first_ts = first_ts - interval '30 days'
		  WHERE host_id = $1 AND kind = $2`, host, conditions.KindLoad); err != nil {
		t.Fatalf("backdate ewma: %v", err)
	}
	scan, err := s.ScanConditions(ctx, now, nil, hubUp)
	if err != nil {
		t.Fatalf("ScanConditions: %v", err)
	}

	finding, bad := scan.Bad[conditions.Key{HostID: host, Kind: conditions.KindLoad}]
	if !bad {
		key := conditions.Key{HostID: host, Kind: conditions.KindLoad}
		t.Fatalf("a load of 9 against a normal of 1.5 was not raised; unjudged=%v seen=%v",
			scan.Unjudged[key], scan.Seen[key])
	}
	got, _ := finding.Detail["md_sync"].([]string)
	if len(got) != 1 || got[0] != "md1 check" {
		t.Errorf("md_sync = %v, want [md1 check]", finding.Detail["md_sync"])
	}

	// And the log's opening row says so too, not only the condition row.
	if err := s.ApplyConditions(ctx, []conditions.Action{{Open: &finding}}, now); err != nil {
		t.Fatalf("ApplyConditions: %v", err)
	}
	var logged string
	if err := s.Pool().QueryRow(ctx, `
		SELECT detail->'md_sync'->>0 FROM events
		 WHERE host_id = $1 AND type = $2`, host, conditions.KindLoad).Scan(&logged); err != nil {
		t.Fatalf("read the opening event: %v", err)
	}
	if logged != "md1 check" {
		t.Errorf("opening event md_sync[0] = %q, want md1 check", logged)
	}
}

type mdSyncRow struct {
	Action    string
	Ended     bool
	Completed *bool
	Mismatch  *int64
}

// mdSyncRows is md_syncs for one array, oldest first.
func mdSyncRows(t *testing.T, s *store.Store, hostID int32, name string) []mdSyncRow {
	t.Helper()
	rows, err := s.Pool().Query(context.Background(), `
		SELECT action, ended_at IS NOT NULL, completed, mismatch_cnt
		  FROM md_syncs WHERE host_id = $1 AND name = $2 ORDER BY started_at`, hostID, name)
	if err != nil {
		t.Fatalf("read md_syncs: %v", err)
	}
	defer rows.Close()
	var out []mdSyncRow
	for rows.Next() {
		var r mdSyncRow
		if err := rows.Scan(&r.Action, &r.Ended, &r.Completed, &r.Mismatch); err != nil {
			t.Fatalf("scan: %v", err)
		}
		out = append(out, r)
	}
	return out
}

func mdRunning(name, action string, done, total, speed uint64) *netrav1.MdArray {
	a := mdArray(name, action)
	a.SyncDoneSectors, a.SyncTotalSectors, a.SyncSpeedKibs = &done, &total, &speed
	return a
}

func mdIdle(name string, mismatch uint64) *netrav1.MdArray {
	a := mdArray(name, "idle")
	a.MismatchCnt = &mismatch
	return a
}

// A check run to its end is one row, finished, with the count the kernel
// shows once idle. One stopped half way is not finished, and an array that
// leaves the snapshot closes what it had open.
func TestIntegrationApplyMdSnapshotKeepsSyncHistory(t *testing.T) {
	ctx := context.Background()
	s := openMigrated(t)
	id := seedInterfaceHost(t, s, "md-sync-host")
	t0 := time.Now().Add(-time.Hour).Truncate(time.Millisecond)
	apply := func(at time.Duration, arrays ...*netrav1.MdArray) {
		t.Helper()
		if err := s.ApplyMdSnapshot(ctx, id, mdSnap(t0.Add(at), arrays...)); err != nil {
			t.Fatalf("ApplyMdSnapshot: %v", err)
		}
	}

	// md1: a check to the end, its last reading a minute short. md2: a check
	// stopped at half. md3: a rebuild, then the array is gone.
	apply(0, mdIdle("md1", 4), mdIdle("md2", 0), mdArray("md3", "idle"))
	// A 1 TB array (2e9 sectors) at 100 MB/s: 10M sectors short is under a
	// minute to go, half way is hours.
	const tb, speed = 2_000_000_000, 100_000
	apply(time.Minute, mdRunning("md1", "check", 100, tb, speed),
		mdRunning("md2", "check", 100, tb, speed), mdRunning("md3", "recover", 10, tb, speed))
	apply(2*time.Minute, mdRunning("md1", "check", tb-10_000_000, tb, speed),
		mdRunning("md2", "check", tb/2, tb, speed), mdRunning("md3", "recover", 20, tb, speed))
	apply(3*time.Minute, mdIdle("md1", 128), mdIdle("md2", 64))

	yes, no := true, false
	want := map[string]mdSyncRow{
		"md1": {Action: "check", Ended: true, Completed: &yes, Mismatch: ptr(int64(128))},
		"md2": {Action: "check", Ended: true, Completed: &no, Mismatch: ptr(int64(64))},
		"md3": {Action: "recover", Ended: true, Completed: &no},
	}
	for name, w := range want {
		got := mdSyncRows(t, s, id, name)
		if len(got) != 1 {
			t.Fatalf("%s: %d rows, want 1: %+v", name, len(got), got)
		}
		g := got[0]
		if g.Action != w.Action || g.Ended != w.Ended || !sameBool(g.Completed, w.Completed) || !sameInt(g.Mismatch, w.Mismatch) {
			t.Errorf("%s: got %s ended=%v completed=%v mismatch=%v, want %s ended=%v completed=%v mismatch=%v",
				name, g.Action, g.Ended, show(g.Completed), show(g.Mismatch),
				w.Action, w.Ended, show(w.Completed), show(w.Mismatch))
		}
	}

	// A replayed, older snapshot opens nothing.
	apply(time.Minute, mdRunning("md1", "check", 100, tb, speed))
	if got := mdSyncRows(t, s, id, "md1"); len(got) != 1 {
		t.Fatalf("a replayed snapshot changed md1's history: %+v", got)
	}

	// A check that starts again opens a second row.
	apply(4*time.Minute, mdRunning("md1", "check", 10, tb, speed))
	if got := mdSyncRows(t, s, id, "md1"); len(got) != 2 || got[1].Ended {
		t.Fatalf("md1 after a new check = %+v, want a second, open row", got)
	}

	// A repair straight after it closes the check, unfinished, and opens its
	// own row.
	apply(5*time.Minute, mdRunning("md1", "repair", 10, tb, speed))
	got := mdSyncRows(t, s, id, "md1")
	if len(got) != 3 || !got[1].Ended || !sameBool(got[1].Completed, &no) || got[2].Action != "repair" || got[2].Ended {
		t.Fatalf("md1 after a repair = %+v, want the check closed unfinished and an open repair", got)
	}
}

// A check run in slices, as Debian's mdcheck does it, is one sync: each
// resume carries the slices' counts and time on. A rebuild's end claims no
// count, and a check whose last readings were lost to an outage still
// counts as finished.
func TestIntegrationApplyMdSnapshotJoinsACheckRunInSlices(t *testing.T) {
	ctx := context.Background()
	s := openMigrated(t)
	id := seedInterfaceHost(t, s, "md-slices-host")
	t0 := time.Now().Add(-48 * time.Hour).Truncate(time.Millisecond)
	apply := func(at time.Duration, arrays ...*netrav1.MdArray) {
		t.Helper()
		if err := s.ApplyMdSnapshot(ctx, id, mdSnap(t0.Add(at), arrays...)); err != nil {
			t.Fatalf("ApplyMdSnapshot: %v", err)
		}
	}
	frozen := func(name string, mismatch uint64) *netrav1.MdArray {
		a := mdIdle(name, mismatch)
		a.SyncAction = "frozen"
		return a
	}
	const tb, speed = 2_000_000_000, 100_000

	// md1, night one: 6 h to 30 %, frozen with 5 counted. Night two: resumed
	// from there, to the end, 7 more.
	apply(0, mdRunning("md1", "check", 10, tb, speed))
	apply(6*time.Hour, mdRunning("md1", "check", tb*3/10, tb, speed))
	apply(6*time.Hour+time.Minute, frozen("md1", 5))
	if got := mdSyncRows(t, s, id, "md1"); len(got) != 1 || !sameBool(got[0].Completed, ptr(false)) {
		t.Fatalf("after night one = %+v, want one unfinished check", got)
	}
	apply(24*time.Hour, mdRunning("md1", "check", tb*3/10+1000, tb, speed))
	apply(30*time.Hour, mdRunning("md1", "check", tb-1000, tb, speed))
	apply(30*time.Hour+time.Minute, mdIdle("md1", 7))
	got := mdSyncRows(t, s, id, "md1")
	if len(got) != 1 || !sameBool(got[0].Completed, ptr(true)) || !sameInt(got[0].Mismatch, ptr(int64(12))) {
		t.Fatalf("after night two = %+v (completed %v, mismatch %v), want one finished check counting 12",
			got, show(got[0].Completed), show(got[0].Mismatch))
	}
	var active int64
	if err := s.Pool().QueryRow(ctx,
		`SELECT active_s FROM md_syncs WHERE host_id = $1 AND name = 'md1'`, id).Scan(&active); err != nil {
		t.Fatalf("read active_s: %v", err)
	}
	if want := int64((12*time.Hour + 2*time.Minute) / time.Second); active != want {
		t.Errorf("active_s = %d, want %d: the two slices, not the day between", active, want)
	}

	// md2: a rebuild after a check counting 128 ends; the kernel still shows
	// 128, which is not the rebuild's.
	apply(31*time.Hour, mdRunning("md2", "recover", 10, tb, speed))
	apply(31*time.Hour+time.Minute, mdIdle("md2", 128))
	if got := mdSyncRows(t, s, id, "md2"); len(got) != 1 || got[0].Mismatch != nil {
		t.Fatalf("rebuild = %+v, want no mismatch count", got)
	}

	// md3: 500 s from the end when the hub stopped hearing (10M sectors at
	// 10 MB/s), idle ten minutes later. 500 s is past the slack alone.
	apply(32*time.Hour, mdRunning("md3", "check", tb-10_000_000, tb, 10_000))
	apply(32*time.Hour+10*time.Minute, mdIdle("md3", 0))
	if got := mdSyncRows(t, s, id, "md3"); len(got) != 1 || !sameBool(got[0].Completed, ptr(true)) {
		t.Fatalf("check after an outage = %+v, want finished", got)
	}
}

func sameBool(a, b *bool) bool { return (a == nil) == (b == nil) && (a == nil || *a == *b) }

func sameInt(a, b *int64) bool { return (a == nil) == (b == nil) && (a == nil || *a == *b) }

func show[T any](p *T) any {
	if p == nil {
		return nil
	}
	return *p
}
