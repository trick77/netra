package collector

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	netrav1 "github.com/trick77/netra/internal/shared/gen/netra/v1"
)

const (
	// StuckAfter is how long a thread must sit in uninterruptible sleep before
	// it is reported, and how long this collector watches before it reports at
	// all.
	StuckAfter = 5 * time.Minute

	// retryRate is how often a second a hung thread may still be scheduled. A
	// thread waiting on a dead NFS server wakes up to retry: about once a
	// minute while the server is merely silent, up to 76 times a minute while
	// it refuses the connection (measured, v3 and v4, default options).
	// Disk work is an order of magnitude above it.
	retryRate = 2

	// maxStuckTasks bounds the threads named in one snapshot. A dead NFS
	// server can hang hundreds; the count says how many, the names only where
	// to start looking.
	maxStuckTasks = 20
)

// errNoThreads is a /proc whose thread status files could not be read.
var errNoThreads = errors.New("no thread status readable")

// StuckTasks reports threads that hang in uninterruptible sleep.
//
// State D alone says nothing: a thread doing heavy disk I/O is in D at most
// scrapes. What tells a hung one apart is its context-switch count, which moves
// every time the thread gets to run: D at every scrape with the count all but
// standing still means it got nowhere in between, however busy the host is.
//
// Neither kernel source of the same fact is enough. The hung-task watchdog
// skips TASK_KILLABLE, which is where a thread on a dead NFS server waits, and
// procs_blocked counts io_schedule() only, which an RPC wait does not go
// through.
//
// It reads /proc/<pid>/task/<tid>/status and nothing else of a process. Unlike
// /proc/<pid>/stat that file is not ptrace-checked, so a docker-default
// container raises no AppArmor denial over it (checked on a live host, 953
// threads in 20 ms). The name in it is comm, never argv.
type StuckTasks struct {
	procRoot string
	procs    *Procs

	// now is a seam so tests can drive elapsed time exactly. In production its
	// monotonic reading does not advance across a suspend, so a thread is not
	// called stuck for the hours the host was asleep.
	now func() time.Time

	// since is when the current unbroken run of readable scans began.
	since   time.Time
	blocked map[taskID]blockedTask

	capability string
}

type taskID struct{ pid, tid uint32 }

// blockedTask is a thread seen in D: its switch count at the last scan, and
// since when it has got nowhere.
type blockedTask struct {
	name     string
	switches uint64
	seen     time.Time
	since    time.Time
}

// sameWait reports whether t is still in the wait was saw it in: the same
// thread, scheduled at most as often as a retry would.
func (t blockedTask) sameWait(was blockedTask) bool {
	return t.name == was.name && t.switches >= was.switches &&
		float64(t.switches-was.switches) <= retryRate*t.seen.Sub(was.seen).Seconds()
}

// NewStuckTasks builds a StuckTasks collector reading from procRoot. procs
// answers whether that tree is the host's: it has asked already, and asking
// again would read PID 1's comm a second time (see Procs.nsOnce).
func NewStuckTasks(procRoot string, procs *Procs) *StuckTasks {
	return &StuckTasks{procRoot: procRoot, procs: procs, now: time.Now}
}

// Name implements Collector.
func (s *StuckTasks) Name() string { return "stucktasks" }

// Capabilities implements CapabilityReporter.
func (s *StuckTasks) Capabilities() map[string]string {
	if s.capability == "" {
		return nil
	}
	return map[string]string{"stuck_tasks": s.capability}
}

// Collect implements Collector.
func (s *StuckTasks) Collect(_ context.Context) (*Result, error) {
	now := s.now()

	pids, err := numericEntries(s.procRoot)
	if err != nil {
		s.forget(procsCapUnavailable)
		return &Result{}, nil //nolint:nilerr // stated as a capability, as Procs does for the same tree
	}
	if s.procs.namespaced(len(pids)) {
		s.forget(procsCapNamespaced)
		return &Result{}, nil
	}
	blocked, err := s.scan(pids, now)
	if err != nil {
		s.forget(procsCapUnavailable)
		return &Result{}, nil //nolint:nilerr // stated as a capability, as above
	}

	s.capability = procsCapOK
	s.blocked = blocked
	if s.since.IsZero() {
		s.since = now
	}
	if now.Sub(s.since) < StuckAfter {
		// Too early to know of any. An empty snapshot would claim there are
		// none, and the hub would close an open condition over an agent
		// restart.
		return &Result{}, nil
	}
	return &Result{StuckTasks: s.snapshot(now)}, nil
}

// forget drops what was learned when the tree cannot be read: a clock that ran
// on across the gap would claim a thread was seen stuck while nobody looked.
func (s *StuckTasks) forget(capability string) {
	s.capability = capability
	s.since = time.Time{}
	s.blocked = nil
}

// scan reads every thread and returns those in D, each carrying the clock it
// already had if it is still in the same wait. A thread or process that goes
// away meanwhile is skipped; one no longer in D is simply not in the result.
func (s *StuckTasks) scan(pids []uint32, now time.Time) (map[taskID]blockedTask, error) {
	blocked := map[taskID]blockedTask{}
	read := 0
	for _, pid := range pids {
		dir := filepath.Join(s.procRoot, strconv.FormatUint(uint64(pid), 10), "task")
		tids, err := numericEntries(dir)
		if err != nil {
			continue
		}
		for _, tid := range tids {
			raw, err := os.ReadFile(filepath.Join(dir, strconv.FormatUint(uint64(tid), 10), "status")) //nolint:gosec // reads the host pseudo-filesystem under procRoot, which comes from AGENT_PROC_ROOT at startup, never from request data
			if err != nil {
				continue
			}
			name, state, switches, ok := parseTaskStatus(raw)
			if !ok {
				continue
			}
			read++
			if state != 'D' {
				continue
			}
			id := taskID{pid: pid, tid: tid}
			t := blockedTask{name: name, switches: switches, seen: now, since: now}
			if was, seen := s.blocked[id]; seen && t.sameWait(was) {
				t.since = was.since
			}
			blocked[id] = t
		}
	}
	if read == 0 {
		return nil, errNoThreads
	}
	return blocked, nil
}

// snapshot is every thread stuck for StuckAfter, the longest first.
func (s *StuckTasks) snapshot(now time.Time) *netrav1.StuckTaskSnapshot {
	ts := now.UnixMilli()
	var tasks []*netrav1.StuckTask
	for id, t := range s.blocked {
		stuck := now.Sub(t.since)
		if stuck < StuckAfter {
			continue
		}
		tasks = append(tasks, &netrav1.StuckTask{
			Pid: id.pid, Tid: id.tid, Name: t.name,
			// Counted back from now, so the clock stepping meanwhile cannot
			// put the onset after the snapshot.
			SinceMs: ts - stuck.Milliseconds(),
		})
	}
	slices.SortFunc(tasks, func(a, b *netrav1.StuckTask) int {
		return cmp.Or(
			cmp.Compare(a.GetSinceMs(), b.GetSinceMs()),
			cmp.Compare(a.GetPid(), b.GetPid()),
			cmp.Compare(a.GetTid(), b.GetTid()))
	})
	out := &netrav1.StuckTaskSnapshot{
		TsMs:  ts,
		Count: uint32(len(tasks)), //nolint:gosec // a thread count, bounded by pid_max
	}
	out.Tasks = tasks[:min(len(tasks), maxStuckTasks)]
	return out
}

// numericEntries lists the entries of dir named by a number: the processes of
// /proc, or the threads of a task directory.
func numericEntries(dir string) ([]uint32, error) {
	f, err := os.Open(dir) //nolint:gosec // under procRoot, see scan
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", dir, err)
	}
	defer func() { _ = f.Close() }()
	names, err := f.Readdirnames(-1)
	if err != nil {
		return nil, fmt.Errorf("list %s: %w", dir, err)
	}
	out := make([]uint32, 0, len(names))
	for _, name := range names {
		if id, err := strconv.ParseUint(name, 10, 32); err == nil {
			out = append(out, uint32(id))
		}
	}
	return out, nil
}

// parseTaskStatus takes the name, the state letter and the sum of both
// context-switch counts from a thread's status file. ok is false unless the
// state and both counts are there.
func parseTaskStatus(raw []byte) (name string, state byte, switches uint64, ok bool) {
	counts := 0
	for line := range bytes.Lines(raw) {
		key, value, found := bytes.Cut(line, []byte(":"))
		if !found {
			continue
		}
		value = bytes.TrimSpace(value)
		switch string(key) {
		case "Name":
			// comm is any bytes a process cares to set, and protobuf refuses
			// to encode a string that is not UTF-8.
			name = strings.ToValidUTF8(string(value), "?")
		case "State":
			if len(value) > 0 {
				state = value[0]
			}
		case "voluntary_ctxt_switches", "nonvoluntary_ctxt_switches":
			n, err := strconv.ParseUint(string(value), 10, 64)
			if err != nil {
				return "", 0, 0, false
			}
			switches += n
			counts++
		}
	}
	return name, state, switches, state != 0 && counts == 2
}
