package collector

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	netrav1 "github.com/trick77/netra/internal/shared/gen/netra/v1"
)

// stuckRig is a /proc under a temp directory and a StuckTasks on a clock the
// test moves.
type stuckRig struct {
	t    *testing.T
	root string
	at   time.Time
	s    *StuckTasks
}

func newStuckRig(t *testing.T) *stuckRig {
	t.Helper()
	r := &stuckRig{t: t, root: t.TempDir(), at: time.Date(2026, 1, 5, 12, 0, 0, 0, time.UTC)}
	r.task(1, 1, "systemd", "S", 100)
	r.s = NewStuckTasks(r.root, NewProcs(r.root, true))
	r.s.now = func() time.Time { return r.at }
	return r
}

func (r *stuckRig) task(pid, tid int, name, state string, switches int) {
	r.t.Helper()
	dir := filepath.Join(r.root, strconv.Itoa(pid), "task", strconv.Itoa(tid))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		r.t.Fatalf("mkdir: %v", err)
	}
	status := fmt.Sprintf("Name:\t%s\nUmask:\t0022\nState:\t%s (whatever)\nPid:\t%d\n"+
		"voluntary_ctxt_switches:\t%d\nnonvoluntary_ctxt_switches:\t7\n", name, state, tid, switches)
	if err := os.WriteFile(filepath.Join(dir, "status"), []byte(status), 0o644); err != nil {
		r.t.Fatalf("write status: %v", err)
	}
}

func (r *stuckRig) scrape() *netrav1.StuckTaskSnapshot {
	r.t.Helper()
	res, err := r.s.Collect(context.Background())
	if err != nil {
		r.t.Fatalf("Collect: %v", err)
	}
	return res.StuckTasks
}

// run scrapes once a minute, calling each before every scrape, and returns the
// last snapshot.
func (r *stuckRig) run(minutes int, each func(m int)) *netrav1.StuckTaskSnapshot {
	r.t.Helper()
	var last *netrav1.StuckTaskSnapshot
	for m := range minutes {
		if each != nil {
			each(m)
		}
		last = r.scrape()
		r.at = r.at.Add(time.Minute)
	}
	return last
}

func TestAThreadThatNeverRunsIsStuckAfterFiveMinutes(t *testing.T) {
	r := newStuckRig(t)
	r.run(10, nil)

	// One thread of a process whose main thread is fine.
	began := r.at
	r.task(812, 812, "app", "S", 10)
	r.task(812, 815, "io-worker", "D", 42)

	if got := r.run(5, nil); got.GetCount() != 0 {
		t.Fatalf("reported after four minutes: %v", got)
	}
	got := r.run(1, nil)
	if got.GetCount() != 1 || len(got.GetTasks()) != 1 {
		t.Fatalf("snapshot = %v, want the one hung thread", got)
	}
	task := got.GetTasks()[0]
	if task.GetPid() != 812 || task.GetTid() != 815 || task.GetName() != "io-worker" {
		t.Errorf("task = %v, want io-worker 812/815", task)
	}
	if task.GetSinceMs() != began.UnixMilli() {
		t.Errorf("since = %d, want %d, when it was first seen blocked", task.GetSinceMs(), began.UnixMilli())
	}

	// It comes back.
	r.task(812, 815, "io-worker", "S", 43)
	if got := r.run(1, nil); got == nil || got.GetCount() != 0 {
		t.Errorf("snapshot after it recovered = %v, want an empty one", got)
	}
}

// The false alarm this collector exists to avoid: a disk-bound thread caught in
// D at every single scrape, running in between.
func TestABusyThreadInDIsNeverStuck(t *testing.T) {
	r := newStuckRig(t)
	r.run(120, func(m int) {
		r.task(900, 900, "postgres", "D", 1000+300*m)
		if got := r.scrape(); got.GetCount() != 0 {
			t.Fatalf("minute %d: a thread that keeps running was reported: %v", m, got)
		}
	})
}

// A dead NFS server that refuses the connection has every waiting thread wake
// about once a second to try again.
func TestAThreadThatOnlyRetriesIsStuck(t *testing.T) {
	r := newStuckRig(t)
	got := r.run(10, func(m int) { r.task(812, 812, "df", "D", 10+76*m) })
	if got.GetCount() != 1 {
		t.Errorf("snapshot = %v, want the retrying thread", got)
	}
}

func TestAnInterruptedWaitStartsOver(t *testing.T) {
	r := newStuckRig(t)
	r.run(10, nil)
	r.task(812, 812, "app", "D", 42)
	r.run(4, nil)
	// Gone, and the number reused by a thread that happens to block as well.
	r.task(812, 812, "other", "D", 42)
	if got := r.run(4, nil); got.GetCount() != 0 {
		t.Errorf("the new thread inherited the old one's clock: %v", got)
	}
}

// An agent that just started does not know: no snapshot, never an empty one,
// which would close an open condition on the hub.
func TestNothingIsSaidBeforeTheFirstFiveMinutes(t *testing.T) {
	r := newStuckRig(t)
	r.task(812, 812, "app", "D", 42)
	for m := range 5 {
		if got := r.run(1, nil); got != nil {
			t.Fatalf("minute %d: snapshot = %v, want none", m, got)
		}
	}
	if got := r.run(1, nil); got.GetCount() != 1 {
		t.Errorf("snapshot = %v, want the hung thread", got)
	}
}

func TestTheNamedTasksAreCappedLongestFirst(t *testing.T) {
	r := newStuckRig(t)
	r.task(500, 500, "first", "D", 1)
	r.run(1, nil)
	for pid := 1000; pid < 1030; pid++ {
		r.task(pid, pid, "later", "D", 1)
	}
	got := r.run(10, nil)
	if got.GetCount() != 31 || len(got.GetTasks()) != maxStuckTasks {
		t.Fatalf("count %d with %d named, want 31 with %d", got.GetCount(), len(got.GetTasks()), maxStuckTasks)
	}
	if got.GetTasks()[0].GetName() != "first" {
		t.Errorf("first named = %v, want the longest stuck", got.GetTasks()[0])
	}
}

func TestStuckTasksStatesWhyItCannotLook(t *testing.T) {
	// Only this container's own processes.
	root := t.TempDir()
	r := &stuckRig{t: t, root: root, at: time.Now()}
	r.task(1, 1, "a", "D", 1)
	r.task(2, 2, "b", "D", 1)
	r.s = NewStuckTasks(root, NewProcs(root, false))
	r.s.now = func() time.Time { return r.at }
	if got := r.run(10, nil); got != nil {
		t.Errorf("a PID namespace's view was reported: %v", got)
	}
	if got := r.s.Capabilities()["stuck_tasks"]; got != "namespaced" {
		t.Errorf("capability = %q, want namespaced", got)
	}

	missing := NewStuckTasks(filepath.Join(root, "nope"), NewProcs(root, true))
	if _, err := missing.Collect(context.Background()); err != nil {
		t.Fatalf("Collect: %v", err)
	}
	if got := missing.Capabilities()["stuck_tasks"]; got != "unavailable" {
		t.Errorf("capability = %q, want unavailable", got)
	}
}

// A tree that could not be read for a while says nothing about that while.
func TestAGapInReadingStartsOver(t *testing.T) {
	r := newStuckRig(t)
	r.task(812, 812, "app", "D", 42)
	r.run(10, nil)

	root := r.s.procRoot
	r.s.procRoot = filepath.Join(root, "nope")
	if got := r.run(1, nil); got != nil {
		t.Errorf("snapshot from an unreadable tree: %v", got)
	}
	r.s.procRoot = root
	if got := r.run(5, nil); got != nil {
		t.Errorf("snapshot = %v, want none until it has watched long enough again", got)
	}
	if got := r.run(1, nil); got.GetCount() != 1 {
		t.Errorf("snapshot = %v, want the hung thread", got)
	}
}

func TestParseTaskStatusRefusesAnIncompleteFile(t *testing.T) {
	for name, raw := range map[string]string{
		"empty":       "",
		"no counts":   "Name:\tx\nState:\tD (disk sleep)\n",
		"one count":   "Name:\tx\nState:\tD (disk sleep)\nvoluntary_ctxt_switches:\t1\n",
		"no state":    "Name:\tx\nvoluntary_ctxt_switches:\t1\nnonvoluntary_ctxt_switches:\t1\n",
		"not a count": "State:\tD\nvoluntary_ctxt_switches:\tx\nnonvoluntary_ctxt_switches:\t1\n",
	} {
		if _, _, _, ok := parseTaskStatus([]byte(raw)); ok {
			t.Errorf("%s: accepted", name)
		}
	}
	got, _, _, ok := parseTaskStatus([]byte("Name:\ta\xffb\nState:\tD\nvoluntary_ctxt_switches:\t1\nnonvoluntary_ctxt_switches:\t2\n"))
	if !ok || got != "a?b" {
		t.Errorf("name = %q (ok %v), want a?b: protobuf refuses invalid UTF-8", got, ok)
	}
}
