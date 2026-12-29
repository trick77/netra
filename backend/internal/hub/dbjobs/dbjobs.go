// Package dbjobs warns when TimescaleDB's own jobs -- rollups, retention,
// pruning -- stop succeeding.
//
// Not a condition: those belong to a host, and these jobs belong to the hub's
// database. It exists because every one of them once failed for eight days with
// nobody told; a rollup that stays broken loses data for good once the raw rows
// pass their seven days.
package dbjobs

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"
	"unicode"

	"github.com/trick77/ship/kit/logging"
	tknotify "github.com/trick77/toolkit/notify"
)

// Interval is how often the watcher looks. The most frequent jobs run every
// five minutes, and a job is only overdue an hour late.
const Interval = 5 * time.Minute

// cooldown is the least time between two warnings. An outage reaches the jobs
// by schedule, the five-minute ones first and the daily ones a day later, and
// must not send one message per step.
const cooldown = time.Hour

// storeTimeout ends a query that never returns, on a lock say, which would
// otherwise block the loop for good without a log line.
const storeTimeout = time.Minute

// The caps keep a message within what every channel takes: Pushover stops at
// 1024 characters, and Telegram refuses a message past its limit, which would
// then fail on every retry. The hub's log has the full list and errors.
const (
	maxListed = 5
	maxError  = 60
	maxBody   = 1000
)

// Store is what the watcher needs from the database.
type Store interface {
	OverdueJobs(ctx context.Context, now time.Time) ([]Job, error)
}

// Sender delivers one message: a *tknotify.Channels.
type Sender interface {
	Send(title, body string) error
}

// Watcher tells people about overdue jobs: once when they appear, again every
// repeat, and once when all are back.
//
// Its state is in memory only: a hub restart during an outage warns again, or
// sends no all-clear when the jobs recover before the new process has warned.
type Watcher struct {
	store  Store
	sender Sender
	repeat time.Duration

	// interval and storeTimeout are always the constants in production;
	// fields only so a test need not wait them out.
	interval     time.Duration
	storeTimeout time.Duration

	// suspects are the jobs overdue on the previous pass. A job counts from
	// the second one: after a long downtime every job is overdue until the
	// scheduler has caught up.
	suspects map[int32]bool
	// logged and announced are the failing jobs already in the log and in a
	// message.
	logged    map[int32]bool
	announced map[int32]bool
	// outage is true from the first warning to the all-clear.
	outage   bool
	lastSent time.Time
}

// New builds a Watcher. A nil sender only logs; repeat zero never reminds.
func New(store Store, sender Sender, repeat time.Duration) *Watcher {
	return &Watcher{
		store: store, sender: sender, repeat: repeat,
		interval: Interval, storeTimeout: storeTimeout,
		suspects: map[int32]bool{}, logged: map[int32]bool{}, announced: map[int32]bool{},
	}
}

// SetIntervalForTest drives the loop faster than every five minutes.
func (w *Watcher) SetIntervalForTest(d time.Duration) { w.interval = d }

// SetStoreTimeoutForTest ends a hanging query sooner than a minute.
func (w *Watcher) SetStoreTimeoutForTest(d time.Duration) { w.storeTimeout = d }

// Run checks on a ticker until the context ends.
func (w *Watcher) Run(ctx context.Context) {
	ticker := time.NewTicker(w.interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := w.Once(ctx, time.Now()); err != nil && ctx.Err() == nil {
				slog.Error("database job check failed", "area", "dbjobs", logging.Err(err))
			}
		}
	}
}

// Once runs a single pass. A failed read changes nothing: it says nothing
// about the jobs.
func (w *Watcher) Once(ctx context.Context, now time.Time) error {
	storeCtx, cancel := context.WithTimeout(ctx, w.storeTimeout)
	overdue, err := w.store.OverdueJobs(storeCtx, now)
	cancel()
	if err != nil {
		return err
	}

	suspects := map[int32]bool{}
	var failing []Job
	for _, j := range overdue {
		suspects[j.ID] = true
		if w.suspects[j.ID] {
			failing = append(failing, j)
		}
	}
	w.suspects = suspects

	w.log(failing)
	return w.notify(failing, now)
}

// log writes one line per job that starts or stops failing.
func (w *Watcher) log(failing []Job) {
	current := map[int32]bool{}
	for _, j := range failing {
		current[j.ID] = true
		if !w.logged[j.ID] {
			slog.Error("database job is not succeeding", "area", "dbjobs",
				"job", j.ID, "proc", j.Proc, "target", j.Target,
				"last_success", lastSuccess(j), "last_error", j.LastError)
		}
	}
	for id := range w.logged {
		if !current[id] {
			slog.Info("database job succeeds again", "area", "dbjobs", "job", id)
		}
	}
	w.logged = current
}

func (w *Watcher) notify(failing []Job, now time.Time) error {
	if w.sender == nil {
		return nil
	}

	current := map[int32]bool{}
	news := false
	for _, j := range failing {
		current[j.ID] = true
		news = news || !w.announced[j.ID]
	}
	// A job that recovered is news when it breaks again, even while others
	// keep the outage open.
	for id := range w.announced {
		if !current[id] {
			delete(w.announced, id)
		}
	}

	if len(failing) == 0 {
		// Suspects hold the all-clear back: it says "all".
		if !w.outage || len(w.suspects) > 0 {
			return nil
		}
		if err := w.send("[Netra] database jobs succeed again",
			"All TimescaleDB jobs of the hub's database succeed again.\n"); err != nil {
			return err
		}
		w.outage = false
		return nil
	}

	since := now.Sub(w.lastSent)
	if w.outage && (!news || since < cooldown) && (w.repeat <= 0 || since < w.repeat) {
		return nil
	}
	title, body := render(failing)
	if err := w.send(title, body); err != nil {
		// Still unannounced, so the next pass tries again.
		return err
	}
	w.outage, w.announced, w.lastSent = true, current, now
	return nil
}

// send treats a message that reached at least one channel as sent.
func (w *Watcher) send(title, body string) error {
	err := w.sender.Send(title, body)
	var sendErr *tknotify.SendError
	if errors.As(err, &sendErr) && sendErr.Partial {
		slog.Warn("send failed on some channels", "area", "dbjobs", logging.Err(err))
		return nil
	}
	return err
}

func render(failing []Job) (title, body string) {
	noun := "jobs are"
	if len(failing) == 1 {
		noun = "job is"
	}
	title = fmt.Sprintf("[Netra] %d database %s not succeeding", len(failing), noun)

	var sb strings.Builder
	sb.WriteString("Charts lose data for good when a rollup stays broken for days.\n\n")
	for i, j := range failing {
		if i == maxListed {
			fmt.Fprintf(&sb, "- and %d more\n", len(failing)-maxListed)
			break
		}
		line := fmt.Sprintf("job %d %s", j.ID, j.Proc)
		if j.Target != "" {
			line += " on " + j.Target
		}
		line += ", last success " + lastSuccess(j)
		if j.LastError != "" {
			line += ": " + clip(j.LastError, maxError)
		}
		sb.WriteString("- " + clean(line) + "\n")
	}
	return title, clip(sb.String(), maxBody)
}

func clip(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n-1]) + "…"
}

func lastSuccess(j Job) string {
	if j.LastSuccess == nil {
		return "never"
	}
	return j.LastSuccess.UTC().Format("2006-01-02 15:04 UTC")
}

// clean keeps a multi-line database error on its own line.
func clean(s string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, s)
}
