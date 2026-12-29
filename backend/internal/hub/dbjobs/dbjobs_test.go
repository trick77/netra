package dbjobs

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/trick77/ship/kit/waittest"
	tknotify "github.com/trick77/toolkit/notify"
)

type fakeStore struct {
	jobs []Job
	err  error
}

func (f *fakeStore) OverdueJobs(context.Context, time.Time) ([]Job, error) { return f.jobs, f.err }

type fakeSender struct {
	titles, bodies []string
	err            error
}

func (f *fakeSender) Send(title, body string) error {
	f.titles, f.bodies = append(f.titles, title), append(f.bodies, body)
	return f.err
}

type rig struct {
	t      *testing.T
	store  *fakeStore
	sender *fakeSender
	w      *Watcher
	now    time.Time
}

func newRig(t *testing.T, repeat time.Duration) *rig {
	r := &rig{t: t, store: &fakeStore{}, sender: &fakeSender{},
		now: time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)}
	r.w = New(r.store, r.sender, repeat)
	return r
}

// pass runs one check after d with these jobs overdue and wants this many
// messages in total.
func (r *rig) pass(d time.Duration, want int, ids ...int32) {
	r.t.Helper()
	r.now = r.now.Add(d)
	r.store.jobs = nil
	for _, id := range ids {
		r.store.jobs = append(r.store.jobs, Job{ID: id, Proc: "p"})
	}
	before := len(r.sender.titles)
	err := r.w.Once(context.Background(), r.now)
	sendFailed := len(r.sender.titles) > before && r.sender.err != nil && !partial(r.sender.err)
	if (err != nil) != (r.store.err != nil || sendFailed) {
		r.t.Fatalf("Once: %v", err)
	}
	if len(r.sender.titles) != want {
		r.t.Fatalf("messages = %q, want %d", r.sender.titles, want)
	}
}

func partial(err error) bool {
	var s *tknotify.SendError
	return errors.As(err, &s) && s.Partial
}

func TestWarnsOnceRemindsAndClears(t *testing.T) {
	r := newRig(t, 24*time.Hour)
	r.pass(Interval, 0, 1)
	r.pass(Interval, 1, 1)
	r.pass(Interval, 1, 1)
	r.pass(24*time.Hour, 2, 1)
	r.pass(Interval, 3)
	if got := r.sender.titles[2]; !strings.Contains(got, "succeed again") {
		t.Errorf("title = %q", got)
	}
	r.pass(Interval, 3)
	// A new outage is news again.
	r.pass(Interval, 3, 1)
	r.pass(Interval, 4, 1)
}

func TestOnePassLateIsNotAnOutage(t *testing.T) {
	r := newRig(t, 24*time.Hour)
	r.pass(Interval, 0, 1)
	r.pass(Interval, 0)
	r.pass(Interval, 0, 1)
}

func TestJobsJoiningAnOutageWaitForTheCooldown(t *testing.T) {
	r := newRig(t, 0)
	r.pass(Interval, 0, 1)
	r.pass(Interval, 1, 1)
	r.pass(Interval, 1, 1, 2)
	r.pass(Interval, 1, 1, 2)
	r.pass(cooldown, 2, 1, 2)
	// Repeat zero: never reminded.
	r.pass(1000*time.Hour, 2, 1, 2)
}

func TestNoAllClearWhileAnotherJobTurnsOverdue(t *testing.T) {
	r := newRig(t, 24*time.Hour)
	r.pass(Interval, 0, 1)
	r.pass(Interval, 1, 1)
	r.pass(Interval, 1, 2)
	r.pass(cooldown, 2, 2)
	if got := r.sender.titles[1]; !strings.Contains(got, "not succeeding") {
		t.Errorf("title = %q, want a warning", got)
	}
	r.pass(Interval, 3)
}

func TestAJobBreakingAgainIsNewsDuringAnOutage(t *testing.T) {
	r := newRig(t, 0)
	r.pass(Interval, 0, 1, 2)
	r.pass(Interval, 1, 1, 2)
	r.pass(cooldown, 1, 2)
	r.pass(Interval, 1, 1, 2)
	r.pass(Interval, 2, 1, 2)
}

func TestAFailedSendIsRetried(t *testing.T) {
	r := newRig(t, 24*time.Hour)
	r.sender.err = errors.New("smtp down")
	r.pass(Interval, 0, 1)
	r.pass(Interval, 1, 1)
	r.pass(Interval, 2, 1)
	r.sender.err = nil
	r.pass(Interval, 3, 1)
	r.pass(Interval, 3, 1)
	// The all-clear too.
	r.sender.err = errors.New("smtp down")
	r.pass(Interval, 4)
	r.sender.err = nil
	r.pass(Interval, 5)
	r.pass(Interval, 5)
}

func TestAPartialSendCounts(t *testing.T) {
	r := newRig(t, 24*time.Hour)
	r.pass(Interval, 0, 1)
	r.sender.err = &tknotify.SendError{Partial: true, Err: errors.New("channel 2 (smtp)")}
	r.pass(Interval, 1, 1)
	r.pass(Interval, 1, 1)
}

func TestAFailedReadIsNotAnAllClear(t *testing.T) {
	r := newRig(t, 24*time.Hour)
	r.pass(Interval, 0, 1)
	r.pass(Interval, 1, 1)
	r.store.err = errors.New("database down")
	r.pass(Interval, 1)
	r.store.err = nil
	r.pass(Interval, 1, 1)
}

// hangingStore never answers; only the context ends its query.
type hangingStore struct {
	// ended gets the context error of each call; full, it drops the rest.
	ended chan error
}

func (h *hangingStore) OverdueJobs(ctx context.Context, _ time.Time) ([]Job, error) {
	<-ctx.Done()
	select {
	case h.ended <- ctx.Err():
	default:
	}
	return nil, ctx.Err()
}

// A query stuck on a lock costs one pass, not the loop, and leaves a log line.
func TestRunKeepsTickingAfterAHangingQuery(t *testing.T) {
	var logged bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	store := &hangingStore{ended: make(chan error, 2)}
	w := New(store, nil, time.Hour)
	w.SetIntervalForTest(time.Millisecond)
	w.SetStoreTimeoutForTest(time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	done := make(chan struct{})
	go func() {
		w.Run(ctx)
		close(done)
	}()

	for _, what := range []string{"the first query times out", "a later tick asks again"} {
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

func TestWithoutChannelsItOnlyLogs(t *testing.T) {
	store := &fakeStore{jobs: []Job{{ID: 1}}}
	w := New(store, nil, time.Hour)
	for range 2 {
		if err := w.Once(context.Background(), time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	if !w.logged[1] {
		t.Error("the failing job was not logged")
	}
}

func TestRender(t *testing.T) {
	ts := time.Date(2026, 12, 19, 9, 5, 0, 0, time.UTC)
	jobs := []Job{{ID: 1000, Proc: "policy_refresh_continuous_aggregate", Target: "host_samples_5m",
		LastSuccess: &ts, LastError: "cannot drop portal\nwhile"}}
	title, body := render(jobs)
	if title != "[Netra] 1 database job is not succeeding" {
		t.Errorf("title = %q", title)
	}
	want := "- job 1000 policy_refresh_continuous_aggregate on host_samples_5m, " +
		"last success 2026-12-19 09:05 UTC: cannot drop portal while\n"
	if !strings.Contains(body, want) {
		t.Errorf("body = %q", body)
	}

	for id := range int32(11) {
		jobs = append(jobs, Job{ID: id, Proc: "p"})
	}
	title, body = render(jobs)
	if title != "[Netra] 12 database jobs are not succeeding" || !strings.Contains(body, "- and 7 more\n") ||
		!strings.Contains(body, "last success never") {
		t.Errorf("render = %q, %q", title, body)
	}

	for i := range jobs {
		jobs[i].Proc = strings.Repeat("p", 63)
		jobs[i].Target = strings.Repeat("t", 63)
		jobs[i].LastError = strings.Repeat("ü", 5000)
	}
	if _, body = render(jobs); len([]rune(body)) > maxBody {
		t.Errorf("body has %d characters, want at most %d", len([]rune(body)), maxBody)
	}
}
