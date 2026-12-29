package notify_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/trick77/ship/kit/waittest"
	tknotify "github.com/trick77/toolkit/notify"

	"github.com/trick77/netra/internal/hub/notify"
)

type fakeStore struct {
	conds  []notify.Condition
	events []notify.Event
	marked []notify.Condition
	// condErr and eventErr fail the matching read.
	condErr, eventErr error
	// markErr and pruneErr fail the matching write.
	markErr, pruneErr error
	pruned            int
	// sinceSeen is the lower bound of the last event read.
	sinceSeen time.Time
	// records are the logged messages; recordErr fails the write.
	records   []record
	recordErr error
}

type record struct {
	hostID   int32
	severity string
	n        notify.Notification
}

func (f *fakeStore) RecordNotification(_ context.Context, hostID int32, _ time.Time, severity string, n notify.Notification) error {
	if f.recordErr != nil {
		return f.recordErr
	}
	f.records = append(f.records, record{hostID, severity, n})
	return nil
}

func (f *fakeStore) PendingConditions(context.Context, time.Time, time.Duration) ([]notify.Condition, error) {
	return f.conds, f.condErr
}

func (f *fakeStore) MarkNotified(_ context.Context, items []notify.Condition, _ time.Time) error {
	if f.markErr != nil {
		return f.markErr
	}
	f.marked = append(f.marked, items...)
	// Marked conditions are no longer pending, as in the database.
	left := f.conds[:0:0]
	for _, c := range f.conds {
		done := false
		for _, m := range items {
			if m.ID == c.ID {
				done = true
			}
		}
		if !done {
			left = append(left, c)
		}
	}
	f.conds = left
	return nil
}

func (f *fakeStore) CriticalEventsSince(_ context.Context, _, since time.Time) ([]notify.Event, error) {
	f.sinceSeen = since
	var out []notify.Event
	for _, e := range f.events {
		if e.TS.After(since) {
			out = append(out, e)
		}
	}
	return out, f.eventErr
}

func (f *fakeStore) PruneMutes(context.Context, time.Time) error {
	f.pruned++
	return f.pruneErr
}

type sent struct{ title, body string }

// fakeSender records messages. Hosts are sent concurrently, so it locks, and
// it keeps them sorted by title so a test can index them.
type fakeSender struct {
	mu   sync.Mutex
	sent []sent
	err  error
}

func (f *fakeSender) Send(title, body string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		var sendErr *tknotify.SendError
		if !errors.As(f.err, &sendErr) || !sendErr.Partial {
			return f.err
		}
	}
	f.sent = append(f.sent, sent{title, body})
	sort.Slice(f.sent, func(i, j int) bool { return f.sent[i].title < f.sent[j].title })
	return f.err
}

var t0 = time.Date(2026, 11, 18, 12, 0, 0, 0, time.UTC)

func newNotifier(st *fakeStore, snd *fakeSender, now *time.Time) *notify.Notifier {
	n := notify.New(st, snd, "https://netra.example.com", 24*time.Hour)
	n.SetClockForTest(func() time.Time { return *now })
	return n
}

func disk(id, host int32, what notify.What) notify.Condition {
	return notify.Condition{
		ID: id, HostID: host, Hostname: fmt.Sprintf("web%d", host),
		Kind: "disk", Subject: "/var", Severity: "critical",
		OpenedTS: t0.Add(-time.Hour), What: what,
		Detail: map[string]any{"pct": 96.4},
	}
}

func diskError(id, host int32, ts time.Time) notify.Event {
	return notify.Event{
		ID: id, HostID: host, Hostname: fmt.Sprintf("web%d", host),
		TS: ts, Type: "disk_error", Subject: "sda", Severity: "critical",
		Detail: map[string]any{"message": "I/O error, dev sda, sector 42"},
	}
}

func TestOpenedConditionIsSentAndMarked(t *testing.T) {
	now := t0
	st := &fakeStore{conds: []notify.Condition{disk(1, 1, notify.Opened)}}
	snd := &fakeSender{}
	n := newNotifier(st, snd, &now)

	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(snd.sent) != 1 {
		t.Fatalf("sent %d messages, want 1", len(snd.sent))
	}
	if !strings.Contains(snd.sent[0].title, "web1") || !strings.Contains(snd.sent[0].title, "Filesystem nearly full /var") {
		t.Errorf("title = %q", snd.sent[0].title)
	}
	if !strings.Contains(snd.sent[0].body, "https://netra.example.com/hosts/1") {
		t.Errorf("body has no host link: %q", snd.sent[0].body)
	}
	if len(st.marked) != 1 || st.marked[0].ID != 1 {
		t.Errorf("marked = %+v", st.marked)
	}
	if st.pruned != 1 {
		t.Errorf("mutes pruned %d times, want 1", st.pruned)
	}

	// Marked means done: the next tick says nothing.
	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(snd.sent) != 1 {
		t.Errorf("second tick sent again: %d messages", len(snd.sent))
	}
}

func TestFailedSendStaysPending(t *testing.T) {
	now := t0
	st := &fakeStore{
		conds:  []notify.Condition{disk(1, 1, notify.Opened)},
		events: []notify.Event{},
	}
	snd := &fakeSender{err: errors.New("smtp down")}
	n := newNotifier(st, snd, &now)
	if err := n.Prime(context.Background()); err != nil {
		t.Fatal(err)
	}
	st.events = []notify.Event{diskError(10, 1, now.Add(-time.Minute))}

	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(st.marked) != 0 {
		t.Fatalf("a failed send marked %+v", st.marked)
	}

	snd.err = nil
	now = now.Add(time.Minute)
	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(snd.sent) != 1 {
		t.Fatalf("retry sent %d messages, want 1", len(snd.sent))
	}
	body := snd.sent[0].body
	if !strings.Contains(body, "OPEN critical") || !strings.Contains(body, "EVENT critical: disk_error sda") {
		t.Errorf("retry lost a line: %q", body)
	}
}

func TestPartialFailureCountsAsSent(t *testing.T) {
	now := t0
	st := &fakeStore{conds: []notify.Condition{disk(1, 1, notify.Opened)}}
	snd := &fakeSender{err: &tknotify.SendError{
		Failed: []string{"channel 2 (ntfy)"}, Partial: true, Err: errors.New("ntfy down"),
	}}
	n := newNotifier(st, snd, &now)

	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(st.marked) != 1 {
		t.Errorf("a message one channel delivered was not marked: %+v", st.marked)
	}
	if len(st.records) != 1 || st.records[0].severity != "info" ||
		st.records[0].n.Outcome != notify.Partial ||
		len(st.records[0].n.Failed) != 1 || st.records[0].n.Failed[0] != "channel 2 (ntfy)" {
		t.Errorf("records = %+v, want one partial naming the failed channel", st.records)
	}
}

// fakeChannel is one channel: it counts attempts and keeps, in order, what
// it accepted.
type fakeChannel struct {
	down bool
	// downFor is how many more attempts fail before it is back.
	downFor  int
	attempts int
	got      []string
}

func (c *fakeChannel) Send(title, _ string) error {
	c.attempts++
	if c.downFor > 0 {
		c.downFor--
		return errors.New("down")
	}
	if c.down {
		return errors.New("down")
	}
	c.got = append(c.got, title)
	return nil
}

// fanOut sends to both channels as *tknotify.Channels does. Only for tests
// with one host, whose sends never overlap.
type fanOut struct{ a, b *fakeChannel }

const labelA, labelB = "channel 1 (smtp)", "channel 2 (ntfy)"

func (f fanOut) Send(title, body string) error {
	var failed []string
	if f.a.Send(title, body) != nil {
		failed = append(failed, labelA)
	}
	if f.b.Send(title, body) != nil {
		failed = append(failed, labelB)
	}
	if len(failed) == 0 {
		return nil
	}
	return &tknotify.SendError{Failed: failed, Partial: len(failed) == 1, Err: errors.New("down")}
}

// redelivering builds a notifier over channels A and B; pass runs one Once
// and moves the clock on a minute.
func redelivering(t *testing.T, st *fakeStore) (a, b *fakeChannel, pass func()) {
	t.Helper()
	now := t0
	a, b = &fakeChannel{}, &fakeChannel{}
	n := notify.New(st, fanOut{a, b}, "", 24*time.Hour)
	n.SetClockForTest(func() time.Time { return now })
	n.RedeliverThrough([]notify.Channel{
		{Label: labelA, First: a, Redelivery: a},
		{Label: labelB, First: b, Redelivery: b},
	})
	return a, b, func() {
		t.Helper()
		if err := n.Once(context.Background()); err != nil {
			t.Fatal(err)
		}
		now = now.Add(time.Minute)
	}
}

// The two senders differ in their timeout only, so each must be used for its
// own kind of send.
func TestFirstSendAndRedeliveryUseTheirOwnSender(t *testing.T) {
	st := &fakeStore{conds: []notify.Condition{disk(1, 1, notify.Opened)}}
	a, first, again := &fakeChannel{}, &fakeChannel{down: true}, &fakeChannel{}
	n := notify.New(st, &fakeSender{}, "", 24*time.Hour)
	n.SetClockForTest(func() time.Time { return t0 })
	n.RedeliverThrough([]notify.Channel{
		{Label: labelA, First: a, Redelivery: a},
		{Label: labelB, First: first, Redelivery: again},
	})
	pass := func() {
		t.Helper()
		if err := n.Once(context.Background()); err != nil {
			t.Fatal(err)
		}
	}

	pass()
	if first.attempts != 1 || again.attempts != 0 {
		t.Fatalf("new message: first %d, redelivery %d attempts, want 1 and 0", first.attempts, again.attempts)
	}
	pass()
	if first.attempts != 1 || len(again.got) != 1 {
		t.Errorf("queued message: first %d attempts, redelivery got %q, want 1 and the message", first.attempts, again.got)
	}
}

func TestFailedChannelGetsTheMessageLater(t *testing.T) {
	st := &fakeStore{conds: []notify.Condition{disk(1, 1, notify.Opened)}}
	a, b, pass := redelivering(t, st)

	b.down = true
	pass()
	pass()
	if b.attempts != 2 {
		t.Fatalf("B was tried %d times in two passes, want 2", b.attempts)
	}
	b.down = false
	pass()
	pass()
	if len(a.got) != 1 || len(b.got) != 1 || a.got[0] != b.got[0] {
		t.Errorf("A got %q, B got %q, want the same message once each", a.got, b.got)
	}
	if a.attempts != 1 || b.attempts != 3 {
		t.Errorf("attempts A %d, B %d, want 1 and 3", a.attempts, b.attempts)
	}
}

func TestRedeliveryEndsWithTheWindow(t *testing.T) {
	st := &fakeStore{conds: []notify.Condition{disk(1, 1, notify.Opened)}}
	a, b, pass := redelivering(t, st)

	b.down = true
	// Minutes 0 to 14 are inside the window, minute 15 drops the message.
	const inside = int(notify.Freshness / time.Minute)
	for range inside + 1 {
		pass()
	}
	if b.attempts != inside {
		t.Errorf("B was tried %d times, want %d", b.attempts, inside)
	}
	// Gone, not just held back: a channel that is up again gets nothing.
	b.down = false
	pass()
	if b.attempts != inside || len(b.got) != 0 {
		t.Errorf("after the window B was tried %d times and got %q", b.attempts, b.got)
	}
	if len(a.got) != 1 {
		t.Errorf("A got %q, want one message", a.got)
	}
}

func TestRedeliveryKeepsEveryMessageInOrder(t *testing.T) {
	st := &fakeStore{}
	a, b, pass := redelivering(t, st)

	srv := disk(2, 1, notify.Opened)
	srv.Subject = "/srv"
	b.down = true
	for _, c := range []notify.Condition{disk(1, 1, notify.Opened), srv, disk(1, 1, notify.Cleared)} {
		st.conds = []notify.Condition{c}
		before := b.attempts
		pass()
		// The new message on the first pass, the oldest queued one after it.
		if got := b.attempts - before; got != 1 {
			t.Errorf("a pass tried B %d times, want the queue to stop at its first failure", got)
		}
	}
	if len(b.got) != 0 || len(a.got) != 3 {
		t.Fatalf("A got %q, B got %q, want three and none", a.got, b.got)
	}

	// Something new in the pass B is back in comes after what it missed.
	b.down = false
	st.conds = []notify.Condition{disk(3, 1, notify.Reminder)}
	pass()
	if len(b.got) != 4 || fmt.Sprint(b.got) != fmt.Sprint(a.got) {
		t.Errorf("B got %q, want what A got, in order: %q", b.got, a.got)
	}
}

// B comes back between the redelivery and the new message of one pass: the
// all-clear must still wait behind the problem it clears.
func TestANewMessageDoesNotOvertakeAQueuedOne(t *testing.T) {
	st := &fakeStore{conds: []notify.Condition{disk(1, 1, notify.Opened)}}
	a, b, pass := redelivering(t, st)

	b.down = true
	pass()
	b.downFor = 1
	b.down = false
	st.conds = []notify.Condition{disk(1, 1, notify.Cleared)}
	pass()
	if len(b.got) != 0 || len(a.got) != 2 {
		t.Fatalf("A got %q, B got %q, want both and none", a.got, b.got)
	}
	if len(st.records) != 2 || st.records[1].n.Outcome != notify.Partial ||
		fmt.Sprint(st.records[1].n.Failed) != fmt.Sprint([]string{labelB}) {
		t.Errorf("records = %+v, want the all-clear partial without B", st.records)
	}

	pass()
	if len(b.got) != 2 || !strings.Contains(b.got[0], "OPEN") || !strings.Contains(b.got[1], "CLEARED") {
		t.Errorf("B got %q, want opened then cleared", b.got)
	}
	pass()
	if len(a.got) != 2 || len(b.got) != 2 {
		t.Errorf("A got %q, B got %q, want nothing twice", a.got, b.got)
	}
}

// With every other channel failing, a message B only waits for stays pending
// as a whole. Queued on B as well, B would get it twice.
func TestAMessageNoChannelTookIsNotQueued(t *testing.T) {
	st := &fakeStore{conds: []notify.Condition{disk(1, 1, notify.Opened)}}
	a, b, pass := redelivering(t, st)

	b.down = true
	pass()
	a.down = true
	st.conds = []notify.Condition{disk(1, 1, notify.Cleared)}
	pass()
	if len(st.conds) != 1 {
		t.Fatal("a message no channel took was marked as sent")
	}
	if last := st.records[len(st.records)-1]; last.n.Outcome != notify.Failed ||
		fmt.Sprint(last.n.Failed) != fmt.Sprint([]string{labelA, labelB}) {
		t.Errorf("record = %+v, want failed on both channels", last)
	}

	a.down, b.down = false, false
	pass()
	pass()
	if len(a.got) != 2 || len(b.got) != 2 || fmt.Sprint(a.got) != fmt.Sprint(b.got) {
		t.Errorf("A got %q, B got %q, want opened and cleared once each", a.got, b.got)
	}
}

// stuckSender accepts nothing until released.
type stuckSender struct{ release chan struct{} }

func (s stuckSender) Send(string, string) error {
	<-s.release
	return errors.New("timed out")
}

// countingSender reports each message it accepts.
type countingSender chan string

func (s countingSender) Send(title, _ string) error {
	s <- title
	return nil
}

// A channel that hangs holds up no message on the other, not even once every
// slot it has is taken.
func TestAHangingChannelDoesNotDelayTheOthers(t *testing.T) {
	const hosts = 20
	st := &fakeStore{}
	for i := range int32(hosts) {
		st.conds = append(st.conds, disk(i+1, i+1, notify.Opened))
	}
	stuck := stuckSender{release: make(chan struct{})}
	release := sync.OnceFunc(func() { close(stuck.release) })
	t.Cleanup(release)
	healthy := make(countingSender, hosts)
	n := notify.New(st, &fakeSender{}, "", 24*time.Hour)
	n.SetClockForTest(func() time.Time { return t0 })
	n.RedeliverThrough([]notify.Channel{
		{Label: labelA, First: stuck, Redelivery: stuck},
		{Label: labelB, First: healthy, Redelivery: healthy},
	})

	ended := make(chan error, 1)
	go func() { ended <- n.Once(context.Background()) }()
	for range hosts {
		waittest.Recv(t, "the healthy channel gets every message", healthy)
	}
	release()
	if err := waittest.Recv(t, "the pass ends", ended); err != nil {
		t.Fatal(err)
	}
	if len(st.records) != hosts || st.records[0].n.Outcome != notify.Partial {
		t.Errorf("records = %+v, want one partial per host", st.records)
	}
}

func TestMessagesAreLogged(t *testing.T) {
	now := t0
	st := &fakeStore{conds: []notify.Condition{disk(1, 1, notify.Opened)}}
	snd := &fakeSender{}
	n := newNotifier(st, snd, &now)
	if err := n.Prime(context.Background()); err != nil {
		t.Fatal(err)
	}
	st.events = []notify.Event{
		diskError(10, 1, now.Add(-time.Second)),
		diskError(11, 1, now.Add(-time.Second)),
	}

	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(st.records) != 1 {
		t.Fatalf("records = %+v, want one per message", st.records)
	}
	got := st.records[0]
	want := []notify.Alert{
		{Kind: "disk", Subject: "/var", What: notify.Opened, Severity: "critical"},
		{Kind: "disk_error", Subject: "sda", What: notify.Occurred, Severity: "critical"},
	}
	if got.hostID != 1 || got.severity != "info" || got.n.Outcome != notify.Delivered ||
		len(got.n.Failed) != 0 || fmt.Sprint(got.n.Alerts) != fmt.Sprint(want) {
		t.Errorf("record = %+v, want the condition and the one disk line", got)
	}
}

// A message that reaches no channel is retried every tick; the log says so
// once, and again only after one got through.
func TestFailuresAreLoggedOncePerOutage(t *testing.T) {
	now := t0
	st := &fakeStore{conds: []notify.Condition{disk(1, 1, notify.Opened)}}
	snd := &fakeSender{err: &tknotify.SendError{
		Failed: []string{"channel 1 (smtp)"}, Err: errors.New("smtp down"),
	}}
	n := newNotifier(st, snd, &now)

	for range 3 {
		if err := n.Once(context.Background()); err != nil {
			t.Fatal(err)
		}
		now = now.Add(time.Minute)
	}
	if len(st.records) != 1 || st.records[0].severity != "warning" ||
		st.records[0].n.Outcome != notify.Failed || st.records[0].n.Failed[0] != "channel 1 (smtp)" {
		t.Fatalf("records = %+v, want one failure", st.records)
	}

	snd.err = nil
	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(st.records) != 2 || st.records[1].n.Outcome != notify.Delivered {
		t.Fatalf("records = %+v, want the delivery after the failure", st.records)
	}

	// A new outage is a new record.
	snd.err = errors.New("smtp down")
	st.conds = []notify.Condition{disk(2, 1, notify.Opened)}
	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(st.records) != 3 || st.records[2].n.Outcome != notify.Failed || st.records[2].n.Failed != nil {
		t.Fatalf("records = %+v, want a second failure", st.records)
	}

	// An alert that joins the undelivered message is recorded; the retry
	// after it, with nothing new, is not.
	other := disk(3, 1, notify.Opened)
	other.Subject = "/srv"
	st.conds = append(st.conds, other)
	for range 2 {
		if err := n.Once(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if len(st.records) != 4 || len(st.records[3].n.Alerts) != 2 {
		t.Fatalf("records = %+v, want one more failure carrying both alerts", st.records)
	}

	// The host has nothing left to send (both muted, say): the outage is
	// over for it, and the next failure there is recorded again.
	st.conds = nil
	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	st.conds = []notify.Condition{disk(2, 1, notify.Opened)}
	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(st.records) != 5 || st.records[4].n.Outcome != notify.Failed {
		t.Fatalf("records = %+v, want the failure after the pause recorded", st.records)
	}
}

// Neither a failed prune nor a failed mark stops the message; an unmarked
// condition is sent again, since a duplicate beats a silence.
func TestFailedBookkeepingStillSends(t *testing.T) {
	now := t0
	st := &fakeStore{
		conds:    []notify.Condition{disk(1, 1, notify.Opened)},
		markErr:  errors.New("db gone"),
		pruneErr: errors.New("db gone"),
	}
	snd := &fakeSender{}
	n := newNotifier(st, snd, &now)
	for range 2 {
		if err := n.Once(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if len(snd.sent) != 2 {
		t.Errorf("sent %d, want the unmarked condition sent again", len(snd.sent))
	}
}

// A message whose record cannot be written still counts as sent.
func TestRecordFailureDoesNotResend(t *testing.T) {
	now := t0
	st := &fakeStore{
		conds:     []notify.Condition{disk(1, 1, notify.Opened)},
		recordErr: errors.New("db gone"),
	}
	snd := &fakeSender{}
	n := newNotifier(st, snd, &now)
	for range 2 {
		if err := n.Once(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if len(snd.sent) != 1 || len(st.marked) != 1 {
		t.Errorf("sent %d, marked %d; want the message once", len(snd.sent), len(st.marked))
	}
}

func TestLoggedAlertsAreCapped(t *testing.T) {
	now := t0
	var conds []notify.Condition
	for i := range 60 {
		c := disk(int32(i+1), 1, notify.Opened)
		c.Subject = fmt.Sprintf("/mnt/%d", i)
		conds = append(conds, c)
	}
	st := &fakeStore{conds: conds}
	n := newNotifier(st, &fakeSender{}, &now)
	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(st.records) != 1 || len(st.records[0].n.Alerts) != 50 || st.records[0].n.More != 10 {
		t.Fatalf("logged %d alerts and %d more, want 50 and 10",
			len(st.records[0].n.Alerts), st.records[0].n.More)
	}
}

func TestMutedConditions(t *testing.T) {
	now := t0
	open := disk(1, 1, notify.Opened)
	open.Muted = true
	cleared := disk(2, 1, notify.Cleared)
	cleared.Muted = true
	resolved := t0.Add(-time.Minute)
	cleared.ResolvedTS = &resolved
	st := &fakeStore{conds: []notify.Condition{open, cleared}}
	snd := &fakeSender{}
	n := newNotifier(st, snd, &now)

	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(snd.sent) != 0 {
		t.Fatalf("muted conditions sent %+v", snd.sent)
	}
	// The all-clear is dropped for good; the open one waits for the mute.
	if len(st.marked) != 1 || st.marked[0].ID != 2 {
		t.Errorf("marked = %+v, want only the muted all-clear", st.marked)
	}
	if len(st.records) != 0 {
		t.Errorf("no message went out, yet logged %+v", st.records)
	}
}

func TestOneMessagePerHost(t *testing.T) {
	now := t0
	st := &fakeStore{conds: []notify.Condition{
		disk(1, 1, notify.Opened),
		disk(2, 2, notify.Escalated),
		disk(3, 1, notify.Reminder),
	}}
	snd := &fakeSender{}
	n := newNotifier(st, snd, &now)

	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(snd.sent) != 2 {
		t.Fatalf("sent %d messages, want one per host", len(snd.sent))
	}
	if !strings.Contains(snd.sent[0].title, "web1: 2 notifications") {
		t.Errorf("first title = %q", snd.sent[0].title)
	}
	if !strings.Contains(snd.sent[1].title, "WORSE critical") {
		t.Errorf("second title = %q", snd.sent[1].title)
	}
}

func TestEventsArePrimedThrottledAndMuted(t *testing.T) {
	now := t0
	old := diskError(1, 1, now.Add(-5*time.Minute))
	st := &fakeStore{events: []notify.Event{old}}
	snd := &fakeSender{}
	n := newNotifier(st, snd, &now)

	// What was in the window at start-up is not news.
	if err := n.Prime(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(snd.sent) != 0 {
		t.Fatalf("a primed event was sent: %+v", snd.sent)
	}
	if want := now.Add(-notify.Freshness); !st.sinceSeen.Equal(want) {
		t.Errorf("events read since %v, want %v", st.sinceSeen, want)
	}

	// A new one is.
	now = now.Add(time.Minute)
	st.events = append(st.events, diskError(2, 1, now.Add(-10*time.Second)))
	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(snd.sent) != 1 {
		t.Fatalf("sent %d, want the new event", len(snd.sent))
	}

	// The same disk again inside the cooldown is not.
	now = now.Add(10 * time.Minute)
	st.events = append(st.events, diskError(3, 1, now.Add(-10*time.Second)))
	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(snd.sent) != 1 {
		t.Fatalf("cooldown let through %d messages", len(snd.sent))
	}

	// A muted host's event is not either.
	muted := diskError(4, 2, now.Add(-5*time.Second))
	muted.Muted = true
	st.events = append(st.events, muted)
	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(snd.sent) != 1 {
		t.Fatalf("a muted event was sent")
	}

	// Past the cooldown the disk speaks again.
	now = now.Add(notify.Cooldown)
	st.events = []notify.Event{diskError(5, 1, now.Add(-time.Second)), diskError(6, 1, now.Add(-time.Second))}
	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(snd.sent) != 2 {
		t.Fatalf("sent %d after the cooldown, want 2", len(snd.sent))
	}
	// Two events about one disk in one tick are one line.
	if c := strings.Count(snd.sent[1].body, "disk_error"); c != 1 {
		t.Errorf("one disk took %d lines: %q", c, snd.sent[1].body)
	}
}

func TestReadErrorsAreReturned(t *testing.T) {
	now := t0
	snd := &fakeSender{}

	st := &fakeStore{condErr: errors.New("db gone")}
	if err := newNotifier(st, snd, &now).Once(context.Background()); err == nil {
		t.Error("condition read error was swallowed")
	}
	st = &fakeStore{}
	n := newNotifier(st, snd, &now)
	if err := n.Prime(context.Background()); err != nil {
		t.Fatal(err)
	}
	st.eventErr = errors.New("db gone")
	if err := n.Once(context.Background()); err == nil {
		t.Error("event read error was swallowed")
	}
	if err := newNotifier(st, snd, &now).Prime(context.Background()); err == nil {
		t.Error("prime read error was swallowed")
	}
}

// A prime that failed at start-up is retried by the tick, and until it
// succeeds no event goes out: an unprimed notifier would resend the previous
// process's window. Conditions are not held back by it.
func TestUnprimedNotifierHoldsEventsNotConditions(t *testing.T) {
	now := t0
	st := &fakeStore{
		conds:    []notify.Condition{disk(1, 1, notify.Opened)},
		events:   []notify.Event{diskError(1, 1, now.Add(-time.Minute))},
		eventErr: errors.New("db gone"),
	}
	snd := &fakeSender{}
	n := newNotifier(st, snd, &now)
	if err := n.Prime(context.Background()); err == nil {
		t.Fatal("prime should fail")
	}

	if err := n.Once(context.Background()); err == nil {
		t.Fatal("the failed prime was not reported")
	}
	if len(snd.sent) != 1 || strings.Contains(snd.sent[0].body, "EVENT") {
		t.Fatalf("unprimed tick sent %+v, want the condition alone", snd.sent)
	}

	// An event lands after this process started, before the database is back.
	st.events = append(st.events, diskError(2, 2, t0.Add(30*time.Second)))

	// The database is back: this tick primes. The event from before the
	// start stays quiet; the one after it is news.
	st.eventErr = nil
	now = now.Add(time.Minute)
	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Minute)
	if err := n.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(snd.sent) != 2 || !strings.Contains(snd.sent[1].title, "web2: EVENT") {
		t.Fatalf("after priming sent %+v, want only the post-start event", snd.sent)
	}
}

// A failing condition read does not hold back events, nor the other way
// round; the failure is still reported.
func TestReadsAreIndependent(t *testing.T) {
	now := t0
	st := &fakeStore{}
	snd := &fakeSender{}
	n := newNotifier(st, snd, &now)
	if err := n.Prime(context.Background()); err != nil {
		t.Fatal(err)
	}

	st.condErr = errors.New("conditions gone")
	st.events = []notify.Event{diskError(1, 1, now.Add(time.Second))}
	now = now.Add(time.Minute)
	if err := n.Once(context.Background()); err == nil {
		t.Error("the condition read error was swallowed")
	}
	if len(snd.sent) != 1 {
		t.Fatalf("the event waited for the conditions: %+v", snd.sent)
	}

	st.condErr = nil
	st.eventErr = errors.New("events gone")
	st.conds = []notify.Condition{disk(1, 2, notify.Opened)}
	if err := n.Once(context.Background()); err == nil {
		t.Error("the event read error was swallowed")
	}
	if len(snd.sent) != 2 {
		t.Fatalf("the condition waited for the events: %+v", snd.sent)
	}
}

// hangingStore never answers the call named in hang; only the context ends it.
type hangingStore struct {
	fakeStore
	hang string
	// ended gets the context error of each hanging call; full, it drops the
	// rest.
	ended chan error
	// deadlines is the deadline each call was last given.
	deadlines map[string]time.Time
}

func newHangingStore(hang string) *hangingStore {
	return &hangingStore{hang: hang, ended: make(chan error, 2), deadlines: map[string]time.Time{}}
}

func (h *hangingStore) call(ctx context.Context, name string) error {
	h.deadlines[name], _ = ctx.Deadline()
	if name != h.hang {
		return nil
	}
	<-ctx.Done()
	select {
	case h.ended <- ctx.Err():
	default:
	}
	return ctx.Err()
}

func (h *hangingStore) PruneMutes(ctx context.Context, now time.Time) error {
	if err := h.call(ctx, "prune"); err != nil {
		return err
	}
	return h.fakeStore.PruneMutes(ctx, now)
}

func (h *hangingStore) PendingConditions(ctx context.Context, now time.Time, repeat time.Duration) ([]notify.Condition, error) {
	if err := h.call(ctx, "conditions"); err != nil {
		return nil, err
	}
	return h.fakeStore.PendingConditions(ctx, now, repeat)
}

func (h *hangingStore) CriticalEventsSince(ctx context.Context, now, since time.Time) ([]notify.Event, error) {
	if err := h.call(ctx, "events"); err != nil {
		return nil, err
	}
	return h.fakeStore.CriticalEventsSince(ctx, now, since)
}

func (h *hangingStore) MarkNotified(ctx context.Context, items []notify.Condition, now time.Time) error {
	if err := h.call(ctx, "mark"); err != nil {
		return err
	}
	return h.fakeStore.MarkNotified(ctx, items, now)
}

func (h *hangingStore) RecordNotification(ctx context.Context, hostID int32, ts time.Time, severity string, n notify.Notification) error {
	if err := h.call(ctx, "record"); err != nil {
		return err
	}
	return h.fakeStore.RecordNotification(ctx, hostID, ts, severity, n)
}

// Whichever store call hangs, the pass ends, and the calls after it get a
// fresh deadline: one shared by the pass would leave a sent message unmarked.
func TestAHangingStoreCallEndsAlone(t *testing.T) {
	// In the order a pass makes them.
	calls := []string{"prune", "conditions", "events", "record", "mark"}
	for i, hang := range calls {
		for _, primed := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s primed=%t", hang, primed), func(t *testing.T) {
				now := t0
				st := newHangingStore("")
				st.conds = []notify.Condition{disk(1, 1, notify.Opened)}
				snd := &fakeSender{}
				n := notify.New(st, snd, "", 24*time.Hour)
				n.SetClockForTest(func() time.Time { return now })
				if primed {
					if err := n.Prime(context.Background()); err != nil {
						t.Fatal(err)
					}
				}
				st.hang = hang
				n.SetStoreTimeoutForTest(time.Millisecond)

				ctx, cancel := context.WithCancel(context.Background())
				t.Cleanup(cancel)
				ended := make(chan error, 1)
				go func() { ended <- n.Once(ctx) }()
				err := waittest.Recv(t, "the pass ends", ended)

				// Only a failed read fails the pass; a failed write is logged.
				isRead := hang == "conditions" || hang == "events"
				if got := errors.Is(err, context.DeadlineExceeded); got != isRead {
					t.Errorf("Once = %v, want deadline exceeded: %t", err, isRead)
				}
				if err := waittest.Recv(t, "the call timed out", st.ended); !errors.Is(err, context.DeadlineExceeded) {
					t.Errorf("the hanging call ended with %v, want deadline exceeded", err)
				}

				if hang == "conditions" {
					// Nothing known to be pending, so nothing sent or written.
					return
				}
				if len(snd.sent) != 1 {
					t.Errorf("sent %d messages, want 1", len(snd.sent))
				}
				for _, later := range calls[i+1:] {
					if !st.deadlines[later].After(st.deadlines[hang]) {
						t.Errorf("%s shares the deadline of the hanging %s", later, hang)
					}
				}
			})
		}
	}
}

// A query stuck on a lock costs one pass, not the loop, and leaves a log line.
func TestRunKeepsTickingAfterAHangingPass(t *testing.T) {
	var logged bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	st := newHangingStore("conditions")
	n := notify.New(st, &fakeSender{}, "", 24*time.Hour)
	n.SetIntervalForTest(time.Millisecond)
	n.SetStoreTimeoutForTest(time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	done := make(chan struct{})
	go func() { n.Run(ctx); close(done) }()

	for _, what := range []string{"the first pass times out", "a later tick asks again"} {
		if err := waittest.Recv(t, what, st.ended); !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("%s: err = %v, want deadline exceeded", what, err)
		}
	}

	cancel()
	// Run has returned, so nothing writes the buffer any more.
	waittest.Done(t, "Run returns after cancel", done)
	if !strings.Contains(logged.String(), context.DeadlineExceeded.Error()) {
		t.Errorf("log = %q, want the timed-out pass", logged.String())
	}
}

func TestRunStopsWithContext(t *testing.T) {
	now := t0
	st := &fakeStore{}
	n := newNotifier(st, &fakeSender{}, &now)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	done := make(chan struct{})
	go func() { n.Run(ctx); close(done) }()
	waittest.Done(t, "Run returns after cancel", done)
}
