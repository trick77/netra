// Package notify tells people about what the conditions evaluator and the
// agents' critical events found: one message per host per tick, through
// whatever channels BACKEND_NOTIFY_URLS names.
//
// Conditions are driven by state in host_conditions (notified_ts and
// friends, 0027), not by a hook on the evaluator: a send that fails stays
// pending and is retried on the next tick, and a restart neither repeats nor
// forgets a message. Critical events are occurrences with no state to hang
// that on, so they are read from a short freshness window instead and
// de-duplicated in memory.
//
// Every message is also written to the events log (EventType), listing the
// alerts it carried: the record of what went out, readable in the UI.
//
// No flap damping beyond the evaluator's own: a condition opens on the first
// bad observation and clears after two good ones (conditions.clearAfter), the
// deviation kinds need three minutes out of band, and disk has free-bytes
// floors. A predicate that still flaps sends an OPEN/CLEARED pair per cycle;
// muting the kind is the answer the UI offers.
package notify

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/trick77/ship/kit/logging"
	tknotify "github.com/trick77/toolkit/notify"
)

// Interval is how often the notifier looks. The evaluator's own tick: nothing
// it reads changes faster.
const Interval = 60 * time.Second

// Freshness is how old a critical event may be and still notify.
//
// An agent that lost the hub buffers up to an hour of scrapes and replays
// them on reconnect. Without this window every disk error from that hour
// would arrive as news. The price is that an event delivered later than this
// never notifies; it is still in the events log.
//
// Measured on the event's own ts, the agent's clock: events carry no receipt
// time, and correcting by host_current's received_at - last_seen does not
// work either, because during a replay last_seen is the replayed (old) sample
// and the "offset" would make the whole buffered hour look fresh. A host
// whose clock runs more than this slow never notifies events; NTP is assumed.
const Freshness = 15 * time.Minute

// Cooldown is the minimum gap between two messages about the same
// (host, type, subject) event. A dying disk logs errors for hours; one
// message an hour says so without burying everything else.
const Cooldown = time.Hour

// parallelSends bounds how many hosts' messages are in flight at once, on each
// channel where they are sent per channel. A channel that hangs costs its
// timeout per message; one after another, a fleet-wide outage (every host
// silent) would stretch a pass far past its minute and age events out of
// Freshness before they were sent.
const parallelSends = 8

// storeTimeout ends a store call that never returns, on a lock say, which
// would otherwise block the loop for good without a log line.
//
// Per call, never over the whole pass: a pass cut off between a send and its
// MarkNotified would send the same message again.
const storeTimeout = time.Minute

// What is the reason a condition is in a message.
type What string

// The reasons a condition is notified about.
const (
	Opened    What = "opened"
	Escalated What = "escalated"
	Reminder  What = "reminder"
	Cleared   What = "cleared"
)

// Store is what the notifier needs from the database.
type Store interface {
	// PendingConditions returns every condition with something owed:
	// unannounced or escalated open ones, open ones due a reminder (repeat
	// zero means never), and announced ones that have since resolved.
	PendingConditions(ctx context.Context, now time.Time, repeat time.Duration) ([]Condition, error)
	// MarkNotified records that these conditions have been dealt with.
	MarkNotified(ctx context.Context, items []Condition, now time.Time) error
	// CriticalEventsSince returns the critical events newer than since,
	// condition transitions excluded (those are announced from the condition
	// itself).
	CriticalEventsSince(ctx context.Context, now, since time.Time) ([]Event, error)
	// PruneMutes deletes mutes that have expired.
	PruneMutes(ctx context.Context, now time.Time) error
	// RecordNotification writes one message's EventType row.
	RecordNotification(ctx context.Context, hostID int32, ts time.Time, severity string, n Notification) error
}

// Sender delivers one message to every channel it holds: a
// *tknotify.Channels. A *tknotify.SendError with Partial set counts as sent.
type Sender interface {
	Send(title, body string) error
}

// Channel is one channel on its own: its label in the full set, "channel 2
// (smtp)", and two senders for it alone.
type Channel struct {
	Label string
	// First sends a new message. Channels do not wait for each other there,
	// so its timeout can suit a slow server.
	First Sender
	// Redelivery sends what the channel missed. The whole pass waits for it:
	// give it a short timeout.
	Redelivery Sender
}

// message is one rendered message, kept as it first went out.
type message struct {
	hostID      int32
	title, body string
	// sentAt is when it was first sent; redelivery ends Freshness later.
	sentAt time.Time
}

// channelQueue holds what one channel missed while another took it, oldest
// first. Per channel and not per host: a host's later message (a second
// condition, the all-clear) must not displace an earlier one.
//
// In memory only, so a restart forgets open redeliveries. The conditions
// table knows one state per condition, not per channel, and keeping that in
// the database is not worth it for fifteen minutes. The expiry bounds it.
type channelQueue struct {
	Channel
	entries []message
}

type eventKey struct {
	hostID  int32
	typ     string
	subject string
}

// Notifier turns pending conditions and fresh critical events into messages.
type Notifier struct {
	store  Store
	sender Sender
	hubURL string
	repeat time.Duration

	now      func() time.Time
	interval time.Duration
	// storeTimeout is always the constant in production; a field only so a
	// test need not wait it out.
	storeTimeout time.Duration

	// seen holds the events already dealt with, by id, until they leave the
	// freshness window. In memory only: after a restart the window is primed
	// (see Prime), not replayed.
	seen map[int32]time.Time
	// primed is false until Prime has succeeded. Events are not handled
	// before that: an empty seen map would resend the previous process's
	// last fifteen minutes.
	primed bool
	// startedAt is when Prime was first attempted: the moment this process
	// took over. A prime that only succeeds later marks no event after it.
	startedAt time.Time
	// lastSent is when each (host, type, subject) last went out, for Cooldown.
	lastSent map[eventKey]time.Time
	// failing holds, per host whose last message reached no channel, the
	// alerts already recorded as not delivered. A retry carrying nothing new
	// is not recorded again: one row per outage, not one a minute, plus one
	// for each alert that joins the message while it lasts.
	failing map[int32]map[Alert]bool
	// queues are the redeliveries owed, one queue per channel in configuration
	// order. None unless RedeliverThrough was called: messages then go through
	// sender, and a partial failure is final.
	queues []*channelQueue
}

// New builds a Notifier. hubURL may be empty; messages then carry no link.
func New(store Store, sender Sender, hubURL string, repeat time.Duration) *Notifier {
	return &Notifier{
		store:        store,
		sender:       sender,
		hubURL:       hubURL,
		repeat:       repeat,
		now:          time.Now,
		interval:     Interval,
		storeTimeout: storeTimeout,
		seen:         map[int32]time.Time{},
		lastSent:     map[eventKey]time.Time{},
		failing:      map[int32]map[Alert]bool{},
	}
}

// RedeliverThrough sets every channel on its own, in configuration order.
// Messages then go out per channel, and one a channel missed is redelivered to
// it. Call it before Run.
func (n *Notifier) RedeliverThrough(channels []Channel) {
	n.queues = make([]*channelQueue, 0, len(channels))
	for _, c := range channels {
		n.queues = append(n.queues, &channelQueue{Channel: c})
	}
}

// storeCtx bounds one store call. Cancel right after the call.
func (n *Notifier) storeCtx(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, n.storeTimeout)
}

// SetClockForTest drives the notifier's sense of time.
func (n *Notifier) SetClockForTest(now func() time.Time) { n.now = now }

// SetIntervalForTest drives the loop faster than a minute.
func (n *Notifier) SetIntervalForTest(d time.Duration) { n.interval = d }

// SetStoreTimeoutForTest ends a hanging store call sooner than a minute.
func (n *Notifier) SetStoreTimeoutForTest(d time.Duration) { n.storeTimeout = d }

// Run notifies on a ticker until the context ends. Call Prime first, before
// the hub accepts ingest; Once retries it while it has not succeeded.
func (n *Notifier) Run(ctx context.Context) {
	ticker := time.NewTicker(n.interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := n.Once(ctx); err != nil {
				// Logged and continued, as the evaluator does: the next tick
				// is a minute away and retries whatever is still pending.
				slog.Error("notification pass failed", "area", "notify", logging.Err(err))
			}
		}
	}
}

// Prime marks the events already inside the freshness window as seen.
//
// The events in the window at start-up were either announced by the process
// before this one or arrived while it was going down, and a restart must not
// send them again. main calls it before the listener starts, so an agent
// replaying after the restart lands after it and still counts.
//
// Only events up to the first attempt count: when the database was down at
// start-up and this succeeds a few ticks later, an event that arrived in
// between is news, not a leftover.
func (n *Notifier) Prime(ctx context.Context) error {
	now := n.now()
	if n.startedAt.IsZero() {
		n.startedAt = now
	}
	events, err := n.freshEvents(ctx, now)
	if err != nil {
		return err
	}
	for _, e := range events {
		if !e.TS.After(n.startedAt) {
			n.seen[e.ID] = e.TS
		}
	}
	n.primed = true
	return nil
}

// freshEvents reads the critical events inside the freshness window.
func (n *Notifier) freshEvents(ctx context.Context, now time.Time) ([]Event, error) {
	ctx, cancel := n.storeCtx(ctx)
	defer cancel()
	return n.store.CriticalEventsSince(ctx, now, now.Add(-Freshness))
}

// hostBatch is everything one message about one host will say.
type hostBatch struct {
	hostID     int32
	hostname   string
	conditions []Condition
	events     []Event
	// done are the muted conditions that need marking without a message.
	done []Condition
	// sent is set once the message went out (or there was none to send).
	sent bool
	// msg is the message as it went out, for the channels that missed it.
	msg message
	// outcome is the message's Delivered, Partial or Failed; empty when
	// there was no message. failed names the channels that do not have it.
	outcome string
	failed  []string
	// lines are the events the message carried: one per (type, subject).
	lines []Event
}

// Once runs a single pass.
//
// The two reads are independent: a failing events query must not hold back
// a host going silent, nor a failing conditions query a disk error. Each
// failure is returned, joined, after whatever the other half could send.
func (n *Notifier) Once(ctx context.Context) error {
	// Before anything new, so a channel that is back gets a message ahead of
	// its all-clear.
	n.redeliver(ctx)

	now := n.now()

	storeCtx, cancel := n.storeCtx(ctx)
	err := n.store.PruneMutes(storeCtx, now)
	cancel()
	if err != nil {
		slog.Error("prune mutes failed", "area", "notify", logging.Err(err))
	}

	var errs []error
	storeCtx, cancel = n.storeCtx(ctx)
	conds, err := n.store.PendingConditions(storeCtx, now, n.repeat)
	cancel()
	if err != nil {
		errs = append(errs, err)
	}
	// Not primed (the database was down at start-up): prime now and leave
	// events for the next tick.
	var events []Event
	if !n.primed {
		if err := n.Prime(ctx); err != nil {
			errs = append(errs, err)
		}
	} else if events, err = n.freshEvents(ctx, now); err != nil {
		errs = append(errs, err)
	}

	batches := n.batch(conds, events, now)
	n.send(batches, now)
	n.enqueue(batches)
	n.endOutages(batches)
	for _, b := range batches {
		n.record(ctx, b, now)
	}

	n.forget(now)
	return errors.Join(errs...)
}

// batch sorts what is owed into one batch per host, in host order.
func (n *Notifier) batch(conds []Condition, events []Event, now time.Time) []*hostBatch {
	byHost := map[int32]*hostBatch{}
	batchOf := func(hostID int32, hostname string) *hostBatch {
		b := byHost[hostID]
		if b == nil {
			b = &hostBatch{hostID: hostID, hostname: hostname}
			byHost[hostID] = b
		}
		return b
	}

	for _, c := range conds {
		switch {
		case !c.Muted:
			b := batchOf(c.HostID, c.Hostname)
			b.conditions = append(b.conditions, c)
		case c.What == Cleared:
			// A muted all-clear is dropped rather than held: the problem
			// it reports on is gone, and announcing it once the mute ends
			// would be news about nothing.
			b := batchOf(c.HostID, c.Hostname)
			b.done = append(b.done, c)
		}
		// Muted and still open: left pending, announced when the mute ends.
	}

	for _, e := range events {
		if _, ok := n.seen[e.ID]; ok {
			continue
		}
		key := eventKey{e.HostID, e.Type, e.Subject}
		if e.Muted || now.Sub(n.lastSent[key]) < Cooldown {
			n.seen[e.ID] = e.TS
			continue
		}
		b := batchOf(e.HostID, e.Hostname)
		b.events = append(b.events, e)
	}

	out := make([]*hostBatch, 0, len(byHost))
	for _, b := range byHost {
		out = append(out, b)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].hostID < out[j].hostID })
	return out
}

// send renders and delivers every batch's message.
func (n *Notifier) send(batches []*hostBatch, now time.Time) {
	var out []*hostBatch
	for _, b := range batches {
		b.lines = distinctEvents(b.events)
		if len(b.conditions) == 0 && len(b.lines) == 0 {
			b.sent = true
			continue
		}
		title, body := Render(b.hostname, b.hostID, b.conditions, b.lines, n.hubURL, now)
		b.msg = message{hostID: b.hostID, title: title, body: body, sentAt: n.now()}
		out = append(out, b)
	}
	if len(n.queues) > 0 {
		n.sendPerChannel(out)
	} else {
		n.sendToAll(out)
	}
}

// sendToAll hands each message to the sender for all channels at once.
func (n *Notifier) sendToAll(batches []*hostBatch) {
	var wg sync.WaitGroup
	slots := make(chan struct{}, parallelSends)
	for _, b := range batches {
		slots <- struct{}{}
		wg.Go(func() {
			defer func() { <-slots }()
			err := n.sender.Send(b.msg.title, b.msg.body)
			var sendErr *tknotify.SendError
			if errors.As(err, &sendErr) {
				b.failed = sendErr.Failed
			}
			b.settle(err, sendErr != nil && sendErr.Partial)
		})
	}
	wg.Wait()
}

// sendPerChannel sends each message on every channel by itself, all channels
// at once and each with its own slots, so a channel that hangs delays no send
// on another.
//
// A channel still owed older messages is not tried: the new one would overtake
// them, a problem's all-clear ahead of the problem. For that message it counts
// as failed. What happens then depends on the other channels alone:
//   - one of them took it: Partial. It counts as sent, and every channel
//     without it gets it from its queue, behind what is already there.
//   - none did: Failed. It stays pending in the store and is queued nowhere,
//     or a channel would get it twice, from its queue and from the next pass.
func (n *Notifier) sendPerChannel(batches []*hostBatch) {
	errs := make([][]error, len(batches))
	for i := range errs {
		errs[i] = make([]error, len(n.queues))
	}
	var wg sync.WaitGroup
	for c, q := range n.queues {
		slots := make(chan struct{}, parallelSends)
		for i, b := range batches {
			if len(q.entries) > 0 {
				errs[i][c] = errBehindQueue
				continue
			}
			wg.Go(func() {
				slots <- struct{}{}
				defer func() { <-slots }()
				errs[i][c] = q.First.Send(b.msg.title, b.msg.body)
			})
		}
	}
	wg.Wait()

	for i, b := range batches {
		var reasons []string
		for c, q := range n.queues {
			if err := errs[i][c]; err != nil {
				b.failed = append(b.failed, q.Label)
				reasons = append(reasons, q.Label+": "+withoutLabel(err).Error())
			}
		}
		var err error
		if len(reasons) > 0 {
			// Not errors.Join: a newline in a log line starts a forged one.
			err = errors.New(strings.Join(reasons, "; "))
		}
		b.settle(err, len(reasons) < len(n.queues))
	}
}

// errBehindQueue is why a channel with redeliveries open was not tried.
var errBehindQueue = errors.New("waits behind earlier messages")

// settle records what became of the message: err is nil when every channel
// took it, partial is whether any did.
func (b *hostBatch) settle(err error, partial bool) {
	switch {
	case err == nil:
		b.sent, b.outcome = true, Delivered
	case partial:
		slog.Warn("send failed on some channels", "area", "notify", "host", b.hostname, logging.Err(err))
		b.sent, b.outcome = true, Partial
	default:
		// Everything stays pending for the next tick.
		slog.Error("send failed", "area", "notify", "host", b.hostname, logging.Err(err))
		b.outcome = Failed
	}
}

// enqueue owes each partly delivered message to the channels that missed it.
// See sendPerChannel for why only those.
func (n *Notifier) enqueue(batches []*hostBatch) {
	for _, b := range batches {
		if b.outcome != Partial {
			continue
		}
		for _, q := range n.queues {
			if slices.Contains(b.failed, q.Label) {
				q.entries = append(q.entries, b.msg)
			}
		}
	}
}

// redeliver works off every channel's queue, several channels at a time. Each
// send is bounded by the Redelivery sender's timeout, which holds up the pass
// once per channel that is down: keep it short.
func (n *Notifier) redeliver(ctx context.Context) {
	var wg sync.WaitGroup
	slots := make(chan struct{}, parallelSends)
	for _, q := range n.queues {
		if len(q.entries) == 0 {
			continue
		}
		slots <- struct{}{}
		wg.Go(func() {
			defer func() { <-slots }()
			n.drain(ctx, q)
		})
	}
	wg.Wait()
}

// drain sends one channel's queue in order. It stops at the first failure:
// trying the later ones would let them overtake, and cost a timeout each.
func (n *Notifier) drain(ctx context.Context, q *channelQueue) {
	for len(q.entries) > 0 && ctx.Err() == nil {
		m := q.entries[0]
		if n.now().Sub(m.sentAt) >= Freshness {
			slog.Error("redelivery given up", "area", "notify", "channel", q.Label, "host_id", m.hostID, "title", m.title)
		} else if err := q.Redelivery.Send(m.title, m.body); err != nil {
			slog.Warn("redelivery failed", "area", "notify", "channel", q.Label, "host_id", m.hostID,
				logging.Err(withoutLabel(err)))
			return
		}
		q.entries = slices.Delete(q.entries, 0, 1)
	}
}

// withoutLabel drops the channel name from a single-channel sender's error.
// Alone in its set every channel is "channel 1", which in a log line would
// blame the wrong one.
func withoutLabel(err error) error {
	var sendErr *tknotify.SendError
	if !errors.As(err, &sendErr) || len(sendErr.Failed) != 1 {
		return err
	}
	return errors.New(strings.TrimPrefix(sendErr.Error(), sendErr.Failed[0]+": "))
}

// record writes down what a sent batch covered, and logs the message.
func (n *Notifier) record(ctx context.Context, b *hostBatch, now time.Time) {
	n.logMessage(ctx, b, now)
	if !b.sent {
		return
	}
	marked := append(append([]Condition{}, b.conditions...), b.done...)
	if len(marked) > 0 {
		storeCtx, cancel := n.storeCtx(ctx)
		err := n.store.MarkNotified(storeCtx, marked, now)
		cancel()
		if err != nil {
			// The message went out and the mark did not stick, so the next
			// tick repeats it. Rare, and a duplicate beats a silence.
			slog.Error("mark notified failed", "area", "notify", "host", b.hostname, logging.Err(err))
		}
	}
	for _, e := range b.events {
		n.seen[e.ID] = e.TS
		n.lastSent[eventKey{e.HostID, e.Type, e.Subject}] = now
	}
}

// logMessage writes the batch's message to the events log: every delivered
// one, and the first of a run of failures.
//
// Independent of MarkNotified, and its own failure only logged: a message
// that went out is not sent again because its record could not be written.
//
// Info when the message reached anyone, even with a channel down: a channel
// problem is not a problem with the host the record sits on. Warning only
// when nobody was told, which is.
func (n *Notifier) logMessage(ctx context.Context, b *hostBatch, now time.Time) {
	if b.outcome == "" {
		return
	}
	alerts := alertsOf(b.conditions, b.lines)
	severity := "info"
	if b.outcome == Failed {
		if !n.newlyUndelivered(b.hostID, alerts) {
			return
		}
		severity = "warning"
	}
	rec := notification(alerts, b.outcome, b.failed)
	storeCtx, cancel := n.storeCtx(ctx)
	defer cancel()
	if err := n.store.RecordNotification(storeCtx, b.hostID, now, severity, rec); err != nil {
		slog.Error("record message failed", "area", "notify", "host", b.hostname, logging.Err(err))
	}
}

// newlyUndelivered reports whether a failed message carries an alert not yet
// recorded as undelivered, and remembers every alert it carries.
func (n *Notifier) newlyUndelivered(hostID int32, alerts []Alert) bool {
	seen := n.failing[hostID]
	if seen == nil {
		seen = map[Alert]bool{}
		n.failing[hostID] = seen
	}
	fresh := false
	for _, a := range alerts {
		if !seen[a] {
			seen[a] = true
			fresh = true
		}
	}
	return fresh
}

// endOutages forgets the failures of every host whose message did not fail
// this pass: it got through, or there was nothing left to send (the event
// aged out, the condition was muted). Either way the next failure there is a
// new outage and is recorded.
func (n *Notifier) endOutages(batches []*hostBatch) {
	failed := map[int32]bool{}
	for _, b := range batches {
		if b.outcome == Failed {
			failed[b.hostID] = true
		}
	}
	for id := range n.failing {
		if !failed[id] {
			delete(n.failing, id)
		}
	}
}

// distinctEvents keeps the first event per key: several events about one
// disk in one tick are one line.
func distinctEvents(events []Event) []Event {
	out := events[:0:0]
	seen := map[eventKey]bool{}
	for _, e := range events {
		key := eventKey{e.HostID, e.Type, e.Subject}
		if !seen[key] {
			seen[key] = true
			out = append(out, e)
		}
	}
	return out
}

// forget drops the in-memory state nothing can match any more.
func (n *Notifier) forget(now time.Time) {
	for id, ts := range n.seen {
		if now.Sub(ts) > Freshness {
			delete(n.seen, id)
		}
	}
	for key, at := range n.lastSent {
		if now.Sub(at) >= Cooldown {
			delete(n.lastSent, key)
		}
	}
}
