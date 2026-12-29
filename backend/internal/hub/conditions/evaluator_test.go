package conditions_test

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/trick77/ship/kit/waittest"

	"github.com/trick77/netra/internal/hub/conditions"
)

// fakeStore is guarded because Run drives it from its own goroutine while the
// test reads the counters, and CI runs with -race.
type fakeStore struct {
	mu       sync.Mutex
	scan     conditions.Scan
	scanErr  error
	open     []conditions.Open
	openErr  error
	applied  []conditions.Action
	applyErr error
	passes   int
	folds    int
	foldErr  error
	// presenceAt is the `now` of every RecordPresence call.
	presenceAt  []time.Time
	presenceErr error
	// scannedOpen is what the last pass handed the scan, so a test can assert
	// the onset walk is told which conditions already have one.
	scannedOpen map[conditions.Key]bool
	// scannedSince is the uptime bound the pass handed down, which is what
	// stops a rate being counted over the hub's own downtime.
	scannedSince time.Time
}

func (f *fakeStore) ScanConditions(_ context.Context, _ time.Time,
	open map[conditions.Key]bool, since time.Time) (conditions.Scan, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.passes++
	f.scannedOpen = open
	f.scannedSince = since
	return f.scan, f.scanErr
}

// FoldSamples records that it was called and, when foldErr is set, that a fold
// failure does not cost the pass: the five kinds that owe the moving average
// nothing must still be evaluated.
func (f *fakeStore) FoldSamples(context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.folds++
	return f.foldErr
}

func (f *fakeStore) RecordPresence(_ context.Context, now time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.presenceAt = append(f.presenceAt, now)
	return f.presenceErr
}

func (f *fakeStore) OpenConditions(context.Context) ([]conditions.Open, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.open, f.openErr
}

func (f *fakeStore) ApplyConditions(_ context.Context, a []conditions.Action, _ time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.applied = append(f.applied, a...)
	return f.applyErr
}

func (f *fakeStore) passCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.passes
}

func (f *fakeStore) appliedActions() []conditions.Action {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.applied)
}

// silentScan is a pass in which one host has not been heard from.
func silentScan(hostID int32) conditions.Scan {
	k := conditions.Key{HostID: hostID, Kind: conditions.KindSilent}
	return conditions.Scan{
		Evaluated: map[string]bool{conditions.KindSilent: true},
		Seen:      map[conditions.Key]bool{k: true},
		Bad: map[conditions.Key]conditions.Finding{
			k: {Key: k, Severity: conditions.SeverityCritical},
		},
		Reporting: map[int32]bool{hostID: false},
	}
}

// The warm-up, and the bug it exists for.
//
// When the hub restarts, every host's last_seen is as old as the downtime, so
// the first pass would open `silent` for the whole fleet and close it again
// once the agents' buffered scrapes land -- recording one hub outage as N host
// outages, permanently, in the log alerting reads.
func TestSilenceIsNotJudgedDuringWarmUp(t *testing.T) {
	started := time.Date(2026, 9, 7, 12, 0, 0, 0, time.UTC)
	store := &fakeStore{scan: silentScan(1)}

	e := conditions.New(store, started)
	// One second after start-up: the hub has not been up long enough to know
	// the difference between a silent host and its own downtime.
	e.SetClockForTest(func() time.Time { return started.Add(time.Second) })

	if err := e.Once(context.Background()); err != nil {
		t.Fatalf("Once: %v", err)
	}
	if len(store.appliedActions()) != 0 {
		t.Fatalf("opened a condition during warm-up: %+v", store.appliedActions())
	}
}

// And the other half: during warm-up an already-open silent condition must not
// be RESOLVED either. Dropping the kind from Bad alone would leave Diff
// thinking every silent host had recovered.
func TestWarmUpDoesNotResolveOpenSilence(t *testing.T) {
	started := time.Date(2026, 9, 7, 12, 0, 0, 0, time.UTC)
	k := conditions.Key{HostID: 1, Kind: conditions.KindSilent}

	// A pass that says nothing is silent -- which during warm-up is not
	// something the hub is entitled to conclude.
	store := &fakeStore{
		scan: conditions.Scan{
			Evaluated: map[string]bool{conditions.KindSilent: true},
			Seen:      map[conditions.Key]bool{k: true},
			Bad:       map[conditions.Key]conditions.Finding{},
			Reporting: map[int32]bool{1: true},
		},
		open: []conditions.Open{{ID: 3, Key: k, Severity: conditions.SeverityCritical, MissingTicks: 1}},
	}

	e := conditions.New(store, started)
	e.SetClockForTest(func() time.Time { return started.Add(time.Second) })

	if err := e.Once(context.Background()); err != nil {
		t.Fatalf("Once: %v", err)
	}
	if len(store.appliedActions()) != 0 {
		t.Fatalf("resolved a silent condition during warm-up: %+v", store.appliedActions())
	}
}

// Past the warm-up it judges normally, or the guard is a permanent mute.
func TestSilenceIsJudgedOnceWarmedUp(t *testing.T) {
	started := time.Date(2026, 9, 7, 12, 0, 0, 0, time.UTC)
	store := &fakeStore{scan: silentScan(1)}

	e := conditions.New(store, started)
	e.SetClockForTest(func() time.Time { return started.Add(conditions.WarmUp + time.Second) })

	if err := e.Once(context.Background()); err != nil {
		t.Fatalf("Once: %v", err)
	}
	if len(store.appliedActions()) != 1 || store.appliedActions()[0].Open == nil {
		t.Fatalf("want one open action, got %+v", store.appliedActions())
	}
}

// The warm-up is about silence alone. A disk that is full is full whether or
// not the hub has been up long -- the reading came from the agent, not from
// the hub's sense of time.
func TestWarmUpDoesNotSuppressOtherKinds(t *testing.T) {
	started := time.Date(2026, 9, 7, 12, 0, 0, 0, time.UTC)
	k := conditions.Key{HostID: 1, Kind: conditions.KindDisk, Subject: "/var"}
	store := &fakeStore{scan: conditions.Scan{
		Evaluated: map[string]bool{conditions.KindDisk: true},
		Seen:      map[conditions.Key]bool{k: true},
		Bad: map[conditions.Key]conditions.Finding{
			k: {Key: k, Severity: conditions.SeverityCritical},
		},
		Reporting: map[int32]bool{1: true},
	}}

	e := conditions.New(store, started)
	e.SetClockForTest(func() time.Time { return started.Add(time.Second) })

	if err := e.Once(context.Background()); err != nil {
		t.Fatalf("Once: %v", err)
	}
	if len(store.appliedActions()) != 1 || store.appliedActions()[0].Open == nil {
		t.Fatalf("warm-up suppressed a disk condition: %+v", store.appliedActions())
	}
}

// The evaluator tells the scan how far back this PROCESS can vouch for.
//
// It is what stops `sporadic` -- a rate over missing sample buckets -- being
// counted across the hub's own downtime and reported as a fleet of flaky
// machines. The warm-up could not do this job: its window is minutes and the
// rate's is hours, so the hole a two-hour outage leaves outlives any warm-up.
func TestTheScanIsToldHowFarBackTheHubCanVouchFor(t *testing.T) {
	started := time.Date(2026, 9, 7, 12, 0, 0, 0, time.UTC)
	store := &fakeStore{scan: conditions.Scan{
		Evaluated: map[string]bool{},
		Seen:      map[conditions.Key]bool{},
		Bad:       map[conditions.Key]conditions.Finding{},
		Reporting: map[int32]bool{},
	}}

	e := conditions.New(store, started)
	e.SetClockForTest(func() time.Time { return started.Add(4 * time.Hour) })

	if err := e.Once(context.Background()); err != nil {
		t.Fatalf("Once: %v", err)
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	if !store.scannedSince.Equal(started) {
		t.Errorf("since = %v, want the process start %v", store.scannedSince, started)
	}
}

// A scan that cannot run is not an empty scan. Returning the error rather than
// proceeding is what stops a database blip resolving the whole fleet.
func TestAFailedScanStopsThePass(t *testing.T) {
	store := &fakeStore{scanErr: errors.New("connection refused")}
	e := conditions.New(store, time.Now().Add(-time.Hour))

	if err := e.Once(context.Background()); err == nil {
		t.Fatal("a failed scan was treated as a successful pass")
	}
	if len(store.appliedActions()) != 0 {
		t.Fatalf("wrote something after a failed scan: %+v", store.appliedActions())
	}
}

// A failed fold costs the averages one tick of freshness, not the pass.
func TestAFailedFoldDoesNotStopThePass(t *testing.T) {
	store := &fakeStore{foldErr: errors.New("connection refused")}
	e := conditions.New(store, time.Now().Add(-time.Hour))

	if err := e.Once(context.Background()); err != nil {
		t.Fatalf("Once: %v", err)
	}
	if store.passCount() != 1 {
		t.Fatalf("scans = %d, want 1", store.passCount())
	}
}

// Presence waits out the warm-up like silence does: right after a restart every
// host looks off. Past it, it runs on a pass that has nothing else to write.
func TestPresenceIsRecordedOnceWarmedUp(t *testing.T) {
	started := time.Date(2026, 9, 7, 12, 0, 0, 0, time.UTC)
	store := &fakeStore{}
	now := started.Add(conditions.WarmUp - time.Second)

	e := conditions.New(store, started)
	e.SetClockForTest(func() time.Time { return now })
	if err := e.Once(context.Background()); err != nil {
		t.Fatalf("Once: %v", err)
	}
	if store.passCount() != 1 || len(store.presenceAt) != 0 {
		t.Fatalf("passes = %d, presence recorded at %v; want one pass and none during warm-up",
			store.passCount(), store.presenceAt)
	}

	now = started.Add(conditions.WarmUp)
	if err := e.Once(context.Background()); err != nil {
		t.Fatalf("Once: %v", err)
	}
	if len(store.presenceAt) != 1 || !store.presenceAt[0].Equal(now) {
		t.Fatalf("presence recorded at %v, want once at %v", store.presenceAt, now)
	}
}

// A failed presence write costs the log a tick, not the conditions their pass.
func TestAFailedPresenceDoesNotStopThePass(t *testing.T) {
	started := time.Date(2026, 9, 7, 12, 0, 0, 0, time.UTC)
	store := &fakeStore{scan: silentScan(1), presenceErr: errors.New("connection refused")}

	e := conditions.New(store, started)
	e.SetClockForTest(func() time.Time { return started.Add(conditions.WarmUp) })
	if err := e.Once(context.Background()); err != nil {
		t.Fatalf("Once: %v", err)
	}
	if len(store.presenceAt) != 1 {
		t.Fatalf("presence calls = %d, want 1", len(store.presenceAt))
	}
	if len(store.appliedActions()) != 1 {
		t.Fatalf("actions = %+v, want the silent one", store.appliedActions())
	}
}

// The loop ticks, and keeps ticking through a failure.
//
// A pass that errors is one missed evaluation and the next is a tick away.
// Ending the loop instead would mean a transient database error silently
// stops condition tracking for the life of the process -- the kind of failure
// that is only noticed weeks later, when someone asks why nothing has opened.
func TestRunKeepsTickingAfterAFailedPass(t *testing.T) {
	store := &fakeStore{scanErr: errors.New("connection refused")}
	e := conditions.New(store, time.Now().Add(-time.Hour))
	e.SetIntervalForTest(time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	done := make(chan struct{})
	go func() {
		e.Run(ctx)
		close(done)
	}()

	waittest.For(t, "3 passes", func() bool { return store.passCount() >= 3 })

	cancel()
	waittest.Done(t, "Run returns when its context ends", done)
}

// hangingStore never answers its first query; only the context ends it.
type hangingStore struct {
	fakeStore
	// ended gets the context error of each call; full, it drops the rest.
	ended chan error
}

func (h *hangingStore) OpenConditions(ctx context.Context) ([]conditions.Open, error) {
	<-ctx.Done()
	select {
	case h.ended <- ctx.Err():
	default:
	}
	return nil, ctx.Err()
}

// A query stuck on a lock costs one pass, not the loop, and leaves a log line.
func TestRunKeepsTickingAfterAHangingPass(t *testing.T) {
	var logged bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	store := &hangingStore{ended: make(chan error, 2)}
	e := conditions.New(store, time.Now().Add(-time.Hour))
	e.SetIntervalForTest(time.Millisecond)
	e.SetPassTimeoutForTest(time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	done := make(chan struct{})
	go func() {
		e.Run(ctx)
		close(done)
	}()

	for _, what := range []string{"the first pass times out", "a later tick asks again"} {
		if err := waittest.Recv(t, what, store.ended); !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("%s: err = %v, want deadline exceeded", what, err)
		}
	}

	cancel()
	// Run has returned, so nothing writes the buffer any more.
	waittest.Done(t, "Run returns when its context ends", done)
	if !strings.Contains(logged.String(), context.DeadlineExceeded.Error()) {
		t.Errorf("log = %q, want the timed-out pass", logged.String())
	}
}

// slowFoldStore never finishes its fold; only the context ends it.
type slowFoldStore struct {
	fakeStore
	foldEnded error
	// scanCtxErr is the state of the context the scan was given.
	scanCtxErr error
}

func (s *slowFoldStore) FoldSamples(ctx context.Context) error {
	<-ctx.Done()
	s.foldEnded = ctx.Err()
	return ctx.Err()
}

func (s *slowFoldStore) ScanConditions(ctx context.Context, now time.Time,
	open map[conditions.Key]bool, since time.Time) (conditions.Scan, error) {
	s.scanCtxErr = ctx.Err()
	return s.fakeStore.ScanConditions(ctx, now, open, since)
}

// A fold that runs out of time leaves the scan its own, in the same pass.
func TestASlowFoldDoesNotUseUpThePass(t *testing.T) {
	started := time.Date(2026, 9, 7, 12, 0, 0, 0, time.UTC)
	store := &slowFoldStore{fakeStore: fakeStore{scan: silentScan(1)}}
	e := conditions.New(store, started)
	e.SetClockForTest(func() time.Time { return started.Add(conditions.WarmUp) })
	e.SetFoldTimeoutForTest(time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	ended := make(chan error, 1)
	go func() { ended <- e.Once(ctx) }()
	if err := waittest.Recv(t, "the pass ends", ended); err != nil {
		t.Fatalf("Once: %v", err)
	}
	if !errors.Is(store.foldEnded, context.DeadlineExceeded) {
		t.Errorf("fold ended with %v, want deadline exceeded", store.foldEnded)
	}
	if store.passCount() != 1 || store.scanCtxErr != nil {
		t.Errorf("scans = %d on a context with %v, want one on a live context",
			store.passCount(), store.scanCtxErr)
	}
	if len(store.appliedActions()) != 1 {
		t.Errorf("actions = %+v, want the silent one", store.appliedActions())
	}
}
