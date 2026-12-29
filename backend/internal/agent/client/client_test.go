package client_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/trick77/ship/kit/waittest"
	"google.golang.org/protobuf/proto"

	"github.com/trick77/netra/internal/agent/client"
	"github.com/trick77/netra/internal/agent/collector"
	"github.com/trick77/netra/internal/agent/config"
	netrav1 "github.com/trick77/netra/internal/shared/gen/netra/v1"
)

type recorder struct {
	mu       sync.Mutex
	requests []*netrav1.IngestRequest
	respond  func(*netrav1.IngestRequest) *netrav1.IngestResponse
}

func (rec *recorder) handler(t *testing.T) http.Handler {
	t.Helper()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("read body: %v", err)
			return
		}
		var req netrav1.IngestRequest
		if err := proto.Unmarshal(raw, &req); err != nil {
			t.Errorf("unmarshal: %v", err)
			return
		}

		rec.mu.Lock()
		rec.requests = append(rec.requests, &req)
		rec.mu.Unlock()

		resp := &netrav1.IngestResponse{AckSeq: req.GetSeq()}
		if rec.respond != nil {
			resp = rec.respond(&req)
		}
		out, _ := proto.Marshal(resp)
		w.Header().Set("Content-Type", "application/x-protobuf")
		_, _ = w.Write(out)
	})
}

// all returns a copy of every recorded request, oldest first.
func (rec *recorder) all() []*netrav1.IngestRequest {
	rec.mu.Lock()
	defer rec.mu.Unlock()
	out := make([]*netrav1.IngestRequest, len(rec.requests))
	copy(out, rec.requests)
	return out
}

func (rec *recorder) count() int {
	rec.mu.Lock()
	defer rec.mu.Unlock()
	return len(rec.requests)
}

func (rec *recorder) last() *netrav1.IngestRequest {
	rec.mu.Lock()
	defer rec.mu.Unlock()
	if len(rec.requests) == 0 {
		return nil
	}
	return rec.requests[len(rec.requests)-1]
}

// failingCollector always errors, simulating an unreadable sensor.
type failingCollector struct{}

func (failingCollector) Name() string { return "failing" }
func (failingCollector) Collect(context.Context) (*collector.Result, error) {
	return nil, errors.New("sensor unreadable")
}

func newClient(t *testing.T, url string) *client.Client {
	t.Helper()
	cfg := config.Config{
		HubURL:       url,
		Token:        "nta_test",
		BufferWindow: time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}
	collectors := []collector.Collector{
		collector.NewMemory(cfg.ProcRoot),
		collector.NewLoad(cfg.ProcRoot),
	}
	return client.New(cfg, collectors)
}

func TestFlushSendsBufferedSamplesAndClearsOnAck(t *testing.T) {
	rec := &recorder{}
	srv := httptest.NewServer(rec.handler(t))
	t.Cleanup(srv.Close)

	c := newClient(t, srv.URL)
	ctx := context.Background()

	c.ScrapeOnce(ctx)
	if err := c.Flush(ctx); err != nil {
		t.Fatalf("Flush: %v", err)
	}

	if rec.count() != 1 {
		t.Fatalf("requests = %d, want 1", rec.count())
	}
	if got := len(rec.last().GetHostSamples()); got != 1 {
		t.Fatalf("host samples in request = %d, want 1", got)
	}
	if c.BufferDepth() != 0 {
		t.Fatalf("BufferDepth() = %d, want 0 after an ack", c.BufferDepth())
	}
}

// An unreachable hub must not lose samples: they stay buffered and go out on
// the next successful flush, flagged as backfill.
func TestFlushBuffersWhileHubIsDown(t *testing.T) {
	var down atomic.Bool
	rec := &recorder{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if down.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		rec.handler(t).ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)

	c := newClient(t, srv.URL)
	ctx := context.Background()

	down.Store(true)
	c.ScrapeOnce(ctx)
	c.ScrapeOnce(ctx)
	if err := c.Flush(ctx); err == nil {
		t.Fatal("Flush() succeeded against a 503, want an error")
	}
	if c.BufferDepth() != 2 {
		t.Fatalf("BufferDepth() = %d, want 2 while the hub is down", c.BufferDepth())
	}

	down.Store(false)
	if err := c.Flush(ctx); err != nil {
		t.Fatalf("Flush after recovery: %v", err)
	}
	if c.BufferDepth() != 0 {
		t.Fatalf("BufferDepth() = %d, want 0 after recovery", c.BufferDepth())
	}
	if !rec.last().GetBackfill() {
		t.Fatal("Backfill = false, want true for replayed samples")
	}
}

func TestFlushSendsMetadataWhenRequested(t *testing.T) {
	rec := &recorder{
		respond: func(req *netrav1.IngestRequest) *netrav1.IngestResponse {
			// Ask for metadata on the first request only.
			return &netrav1.IngestResponse{
				AckSeq:          req.GetSeq(),
				RequestMetadata: req.GetMetadata() == nil,
			}
		},
	}
	srv := httptest.NewServer(rec.handler(t))
	t.Cleanup(srv.Close)

	c := newClient(t, srv.URL)
	ctx := context.Background()

	c.ScrapeOnce(ctx)
	if err := c.Flush(ctx); err != nil {
		t.Fatalf("first Flush: %v", err)
	}
	if rec.last().GetMetadata() != nil {
		t.Fatal("first request carried metadata, want none until asked")
	}

	c.ScrapeOnce(ctx)
	if err := c.Flush(ctx); err != nil {
		t.Fatalf("second Flush: %v", err)
	}
	if rec.last().GetMetadata() == nil {
		t.Fatal("second request carried no metadata, want it after RequestMetadata")
	}
	if rec.last().GetMetadata().GetHostname() == "" {
		t.Fatal("metadata hostname is empty")
	}
}

func TestFlushSendsMetadataHashOnEveryRequest(t *testing.T) {
	rec := &recorder{}
	srv := httptest.NewServer(rec.handler(t))
	t.Cleanup(srv.Close)

	c := newClient(t, srv.URL)
	ctx := context.Background()

	c.ScrapeOnce(ctx)
	if err := c.Flush(ctx); err != nil {
		t.Fatalf("Flush: %v", err)
	}
	if len(rec.last().GetMetadataHash()) != 8 {
		t.Fatalf("len(MetadataHash) = %d, want 8", len(rec.last().GetMetadataHash()))
	}
}

func TestFlushRejectsUnauthorized(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	t.Cleanup(srv.Close)

	c := newClient(t, srv.URL)
	ctx := context.Background()

	c.ScrapeOnce(ctx)
	err := c.Flush(ctx)
	if err == nil {
		t.Fatal("Flush() succeeded against a 401, want an error")
	}
	if !errors.Is(err, client.ErrUnauthorized) {
		t.Fatalf("Flush() = %v, want ErrUnauthorized: Run's slow retry hangs on it", err)
	}
	// The token may be fixed on the hub, so the buffer waits for that.
	if c.BufferDepth() != 1 {
		t.Fatalf("BufferDepth() = %d, want 1 after a 401", c.BufferDepth())
	}
}

// wideCollector emits a fixed number of per-core rows per scrape, standing in
// for a many-core host. It is how a test reaches a multi-batch drain without
// buffering tens of thousands of scrapes: the batch bound counts rows, and a
// 64-core host carries 65 of them per scrape.
type wideCollector struct{ cores int }

func (wideCollector) Name() string { return "wide" }
func (w wideCollector) Collect(context.Context) (*collector.Result, error) {
	rows := make([]*netrav1.CpuCoreSample, 0, w.cores)
	ts := time.Now().UnixMilli()
	for i := 0; i < w.cores; i++ {
		busy := float64(i)
		rows = append(rows, &netrav1.CpuCoreSample{TsMs: ts, Core: uint32(i), Busy: &busy})
	}
	return &collector.Result{Cores: rows}, nil
}

// countingWideCollector is a wideCollector that counts its scrapes, so a test
// can tell which tick something happened in without reading a clock.
type countingWideCollector struct {
	wideCollector
	scrapes *atomic.Int64
}

func (w countingWideCollector) Collect(ctx context.Context) (*collector.Result, error) {
	w.scrapes.Add(1)
	return w.wideCollector.Collect(ctx)
}

// newDeepBufferClient builds a client whose ring holds more than one
// maxBatchRows batch.
//
// At the production cadence it cannot: capacityFor caps the ring at
// window/interval, and the 6h maximum window over a fixed 60s interval is 360
// entries. On a 64-core host that is ~23,000 rows, just past one batch — so
// the multi-batch behaviours below (first-batch backfill vs whole-replay
// backfill) are reachable in principle but awkward to provoke. A millisecond
// interval takes the ring to maxBufferSlots, and the wide collector makes each
// entry carry 641 rows, so the guards themselves can be tested without
// buffering 20,000 scrapes. Few wide scrapes rather than many narrow ones: each
// one's hub probe opens three connections, and thousands in TIME_WAIT exhaust
// the machine's local ports.
func newDeepBufferClient(t *testing.T, url string) *client.Client {
	t.Helper()
	cfg := config.Config{
		HubURL:       url,
		Token:        "nta_test",
		BufferWindow: 6 * time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}
	collectors := []collector.Collector{
		collector.NewMemory(cfg.ProcRoot),
		collector.NewLoad(cfg.ProcRoot),
		wideCollector{cores: 640},
	}
	return client.NewWithInterval(cfg, collectors, time.Millisecond)
}

// bulkyCollector emits one event of a given size per scrape, numbered so a test
// can tell WHICH scrapes arrived. One huge row keeps maxBatchRows out of the
// picture: only the byte bound can split these.
type bulkyCollector struct {
	bytes   int
	scrapes int
	resends int
}

const bulkyEvent = "bulky"

func (*bulkyCollector) Name() string { return "bulky" }
func (b *bulkyCollector) Collect(context.Context) (*collector.Result, error) {
	b.scrapes++
	return &collector.Result{Events: []*netrav1.Event{{
		TsMs:       time.Now().UnixMilli(),
		Type:       bulkyEvent,
		Subject:    strconv.Itoa(b.scrapes),
		DetailJson: strings.Repeat("x", b.bytes),
	}}}, nil
}
func (b *bulkyCollector) ResendInventory() { b.resends++ }

// wantBulkyScrapes fails unless exactly the scrapes from..to arrived, each once
// and in order.
func wantBulkyScrapes(t *testing.T, reqs []*netrav1.IngestRequest, from, to int) {
	t.Helper()
	var got, want []string
	for _, req := range reqs {
		for _, ev := range req.GetEvents() {
			if ev.GetType() == bulkyEvent {
				got = append(got, ev.GetSubject())
			}
		}
	}
	for i := from; i <= to; i++ {
		want = append(want, strconv.Itoa(i))
	}
	if !slices.Equal(got, want) {
		t.Errorf("scrapes delivered = %v, want %v", got, want)
	}
}

// limitedHub records what it accepts and answers 413 to any larger body.
type limitedHub struct {
	recorder
	limit    int
	rejected atomic.Int64
}

func (h *limitedHub) start(t *testing.T) *httptest.Server {
	t.Helper()
	record := h.handler(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Read whole before refusing: closing on an unread upload can reach
		// the client as a connection reset instead of the 413.
		raw, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("read body: %v", err)
			return
		}
		if len(raw) > h.limit {
			h.rejected.Add(1)
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(raw))
		record.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)
	return srv
}

// A backlog can pass maxBatchRows and still encode to more than the hub takes.
func TestFlushSplitsABacklogLargerThanTheBodyLimit(t *testing.T) {
	// Given: a hub with the production cap that asks for metadata once.
	hub := &limitedHub{limit: 4 << 20}
	hub.respond = func(req *netrav1.IngestRequest) *netrav1.IngestResponse {
		return &netrav1.IngestResponse{AckSeq: req.GetSeq(), RequestMetadata: req.GetSeq() == 1}
	}
	srv := hub.start(t)
	c := client.New(testConfig(srv.URL), []collector.Collector{&bulkyCollector{bytes: 200 << 10}})
	ctx := context.Background()
	c.ScrapeOnce(ctx)
	if err := c.Flush(ctx); err != nil {
		t.Fatalf("Flush: %v", err)
	}

	// And: ~8 MiB of backlog, so the first build is thrown away.
	const backlog = 40
	for range backlog {
		c.ScrapeOnce(ctx)
	}

	// When: it drains. Every flush delivers at least one scrape.
	for i := 0; i < backlog && c.BufferDepth() > 0; i++ {
		if err := c.Flush(ctx); err != nil {
			t.Fatalf("Flush: %v", err)
		}
	}

	// Then: everything arrived and nothing was ever refused.
	if got := c.BufferDepth(); got != 0 {
		t.Fatalf("BufferDepth() = %d, want 0", got)
	}
	if got := hub.rejected.Load(); got != 0 {
		t.Errorf("hub rejected %d bodies as too large, want 0", got)
	}
	reqs := hub.all()
	if len(reqs) < 3 {
		t.Errorf("backlog took %d POSTs, want several", len(reqs)-1)
	}
	wantBulkyScrapes(t, reqs, 1, backlog+1)

	// And: the discarded build did not use up the metadata the hub asked for.
	if reqs[1].GetMetadata() == nil {
		t.Error("the first POST of the backlog carried no metadata")
	}
}

// A proxy with a smaller body limit than the hub's is only discovered by its
// 413, which must cost a retry and not the batch.
func TestRejectedBatchIsResentInSmallerParts(t *testing.T) {
	// Given: something on the way that takes 1 MiB, and ~6 MiB of backlog.
	hub := &limitedHub{limit: 1 << 20}
	srv := hub.start(t)
	col := &bulkyCollector{bytes: 100 << 10}
	c := client.New(testConfig(srv.URL), []collector.Collector{col})
	ctx := context.Background()
	const backlog = 60
	for range backlog {
		c.ScrapeOnce(ctx)
	}

	// When: the first flush is refused.
	var permErr *client.PermanentError
	if err := c.Flush(ctx); !errors.As(err, &permErr) {
		t.Fatalf("Flush() = %v, want a PermanentError", err)
	}

	// Then: nothing was dropped.
	if got := c.BufferDepth(); got != backlog {
		t.Fatalf("BufferDepth() = %d after a 413 on a batch, want %d", got, backlog)
	}

	// When: the agent keeps flushing.
	for i := 0; i < 2*backlog && c.BufferDepth() > 0; i++ {
		if err := c.Flush(ctx); err != nil && !errors.As(err, &permErr) {
			t.Fatalf("Flush: %v", err)
		}
	}

	// Then: every scrape arrived, as replayed history.
	if got := c.BufferDepth(); got != 0 {
		t.Fatalf("BufferDepth() = %d, want 0", got)
	}
	wantBulkyScrapes(t, hub.all(), 1, backlog)
	for i, req := range hub.all() {
		if !req.GetBackfill() {
			t.Errorf("request %d had backfill=false during the replay", i+1)
		}
	}

	// And: the limit is remembered, so a second backlog is not refused again.
	rejected := hub.rejected.Load()
	for range backlog {
		c.ScrapeOnce(ctx)
	}
	for i := 0; i < backlog && c.BufferDepth() > 0; i++ {
		if err := c.Flush(ctx); err != nil {
			t.Fatalf("Flush of the second backlog: %v", err)
		}
	}
	if got := hub.rejected.Load(); got != rejected {
		t.Errorf("hub rejected %d more bodies, want 0 once the limit is known", got-rejected)
	}
	wantBulkyScrapes(t, hub.all(), 1, 2*backlog)

	// And: no loss is reported, and no inventory has to be sent again. More
	// than one event is fine: a small batch may pass before the limit is found.
	events := hubEvents(hub.all())
	if len(events) == 0 {
		t.Fatal("got no hub event, want the refused batch reported")
	}
	for _, ev := range events {
		detail := hubDetail(t, ev)
		if detail["reason"] != "rejected" {
			t.Errorf("reason = %v, want rejected", detail["reason"])
		}
		if lost, ok := detail["lost"]; ok {
			t.Errorf("lost = %v, want none reported", lost)
		}
	}
	if col.resends != 0 {
		t.Errorf("inventory re-armed %d times, want 0: nothing was lost", col.resends)
	}
}

// A rejected token costs only what the ring evicts while it lasts.
func TestBufferSurvivesARejectedToken(t *testing.T) {
	tests := []struct {
		name        string
		slots       int
		firstKept   int
		wantLost    float64
		wantResends int
	}{
		{name: "backlog fits the ring", slots: 60, firstKept: 1},
		{name: "ring overflows", slots: 3, firstKept: 3, wantLost: 2, wantResends: 1},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			// Given: a hub that rejects the token.
			var revoked atomic.Bool
			revoked.Store(true)
			rec := &recorder{}
			record := rec.handler(t)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if revoked.Load() {
					w.WriteHeader(http.StatusUnauthorized)
					return
				}
				record.ServeHTTP(w, r)
			}))
			t.Cleanup(srv.Close)

			cfg := testConfig(srv.URL)
			cfg.BufferWindow = time.Duration(tt.slots) * config.ScrapeInterval
			col := &bulkyCollector{bytes: 1}
			c := client.New(cfg, []collector.Collector{col})
			ctx := context.Background()

			// When: five scrapes are taken, with a 401 after the first and last.
			c.ScrapeOnce(ctx)
			if err := c.Flush(ctx); !errors.Is(err, client.ErrUnauthorized) {
				t.Fatalf("Flush() = %v, want ErrUnauthorized", err)
			}
			for range 4 {
				c.ScrapeOnce(ctx)
			}
			if err := c.Flush(ctx); !errors.Is(err, client.ErrUnauthorized) {
				t.Fatalf("Flush() = %v, want ErrUnauthorized", err)
			}

			// And: the token is accepted again.
			revoked.Store(false)
			if err := c.Flush(ctx); err != nil {
				t.Fatalf("Flush after the token was fixed: %v", err)
			}

			// Then: what the ring still held arrived, as replayed history.
			wantBulkyScrapes(t, rec.all(), tt.firstKept, 5)
			if !rec.last().GetBackfill() {
				t.Error("backfill = false on the scrapes buffered during the 401s")
			}
			if col.resends != tt.wantResends {
				t.Errorf("inventory re-armed %d times, want %d", col.resends, tt.wantResends)
			}

			// And: the event riding the next scrape counts evictions, once.
			c.ScrapeOnce(ctx)
			if err := c.Flush(ctx); err != nil {
				t.Fatalf("Flush carrying the event: %v", err)
			}
			events := hubEvents(rec.all())
			if len(events) != 1 {
				t.Fatalf("got %d hub events, want 1", len(events))
			}
			detail := hubDetail(t, events[0])
			if detail["reason"] != "token-rejected" {
				t.Errorf("reason = %v, want token-rejected", detail["reason"])
			}
			lost, _ := detail["lost"].(float64)
			if lost != tt.wantLost {
				t.Errorf("lost = %v, want %v", lost, tt.wantLost)
			}
		})
	}
}

// Backfill must stay set for every batch of a replay, not just the first.
//
// It was derived from "the last flush failed", which the first successful
// partial drain cleared — so recovering a buffer larger than one batch flagged
// batch 1 as backfill and everything after it as live, even though all of it
// was replayed history the hub needs to invalidate aggregate ranges for.
func TestFlushKeepsBackfillSetForEveryBatchOfAReplay(t *testing.T) {
	var rec recorder
	var mu sync.Mutex
	down := true
	inner := rec.handler(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		isDown := down
		mu.Unlock()
		if isDown {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		inner.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)

	c := newDeepBufferClient(t, srv.URL)
	ctx := context.Background()

	// Build up more than two batches of history while the hub is down: 70
	// scrapes from the wide collector is ~45,000 rows, over two batches.
	const buffered = 70
	for i := 0; i < buffered; i++ {
		c.ScrapeOnce(ctx)
	}
	if err := c.Flush(ctx); err == nil {
		t.Fatal("Flush() succeeded while the hub was down, want an error")
	}

	mu.Lock()
	down = false
	mu.Unlock()

	var flushes int
	for c.BufferDepth() > 0 {
		if err := c.Flush(ctx); err != nil {
			t.Fatalf("Flush() during replay: %v", err)
		}
		flushes++
		if flushes > 10 {
			t.Fatal("replay did not drain in a reasonable number of flushes")
		}
	}
	if flushes < 2 {
		t.Fatalf("replay took %d flushes, want at least 2 — the test needs a multi-batch drain", flushes)
	}

	reqs := rec.all()
	if len(reqs) < 2 {
		t.Fatalf("recorded %d requests, want at least 2", len(reqs))
	}
	// Every batch EXCEPT the last one is drained while history remains, so
	// every one of them is backfill. The final batch empties the ring.
	for i, req := range reqs {
		if !req.GetBackfill() {
			t.Errorf("request %d of %d had backfill=false; every batch of a replay is backfill", i+1, len(reqs))
		}
	}

	// And once drained, the next flush is live traffic again.
	c.ScrapeOnce(ctx)
	if err := c.Flush(ctx); err != nil {
		t.Fatalf("Flush() after the replay drained: %v", err)
	}
	if last := rec.last(); last.GetBackfill() {
		t.Error("backfill stayed set after the buffer drained; it must clear on an empty ring")
	}
}

// A zero-value or malformed response must not be mistaken for success:
// sequence numbers start at 1, so ack_seq == 0 can never be a genuine ack.
// Treating it as one would drain nothing from the buffer while the agent
// believes the flush succeeded — no error, no backoff, no backfill flag on
// the next attempt.
func TestFlushTreatsZeroAckSeqAsFailure(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		out, _ := proto.Marshal(&netrav1.IngestResponse{})
		w.Header().Set("Content-Type", "application/x-protobuf")
		_, _ = w.Write(out)
	}))
	t.Cleanup(srv.Close)

	c := newClient(t, srv.URL)
	ctx := context.Background()

	c.ScrapeOnce(ctx)
	if err := c.Flush(ctx); err == nil {
		t.Fatal("Flush() succeeded with ack_seq=0, want an error")
	}
	if c.BufferDepth() != 1 {
		t.Fatalf("BufferDepth() = %d, want 1 — a zero ack must not drain the buffer", c.BufferDepth())
	}

	// And it counts. A hub bug or a proxy returning an empty 200 is "the agent
	// could not deliver", exactly like a network error or a 401, so it belongs
	// in the same number. Without this the agent buffers and backs off while
	// post_failures_total sits at zero — the one metric that would show the
	// outage insisting nothing is wrong.
	if got := c.ScrapeOnce(ctx).GetAgent().GetPostFailuresTotal(); got != 1 {
		t.Errorf("post_failures_total = %d, want 1 after a zero ack_seq", got)
	}
}

// Run must scrape and flush on every tick, and stop promptly once its context
// is cancelled — nothing in the ticker loop should outlive the caller.
func TestRunFlushesOnEveryTickAndStopsOnCancel(t *testing.T) {
	rec := &recorder{}
	srv := httptest.NewServer(rec.handler(t))
	t.Cleanup(srv.Close)

	cfg := config.Config{
		HubURL:       srv.URL,
		Token:        "nta_test",
		BufferWindow: time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}
	collectors := []collector.Collector{collector.NewMemory(cfg.ProcRoot)}
	c := client.NewWithInterval(cfg, collectors, 5*time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	errCh := make(chan error, 1)
	go func() { errCh <- c.Run(ctx) }()

	// Give the ticker a few chances to fire and successfully flush before
	// tearing the loop down.
	waittest.For(t, "2 requests before cancel", func() bool { return rec.count() >= 2 })

	cancel()

	if err := waittest.Recv(t, "Run returns after cancel", errCh); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run() returned %v, want context.Canceled", err)
	}
}

// Shutdown must not throw away what is buffered.
//
// Run used to return on ctx.Done and let the process exit, taking the ring
// with it -- including the scrape taken seconds earlier. A rolling image
// update across a fleet silently dropped the last minute of history from every
// host, which is exactly the gap the ring exists to prevent.
func TestRunFlushesTheBufferOnShutdown(t *testing.T) {
	// Given: a hub that is unreachable, so a backlog accumulates...
	var reachable bool
	rec := &recorder{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !reachable {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		rec.handler(t).ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)

	cfg := config.Config{
		HubURL:       srv.URL,
		Token:        "nta_test",
		BufferWindow: time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}
	collectors := []collector.Collector{collector.NewMemory(cfg.ProcRoot)}
	c := client.NewWithInterval(cfg, collectors, 5*time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	errCh := make(chan error, 1)
	go func() { errCh <- c.Run(ctx) }()

	waittest.For(t, "a backlog before shutdown", func() bool { return c.BufferDepth() >= 2 })

	// When: the hub comes back an instant before SIGTERM arrives.
	reachable = true
	cancel()

	if err := waittest.Recv(t, "Run returns after cancel", errCh); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run() returned %v, want context.Canceled", err)
	}

	// Then: the backlog was delivered on the way out, not discarded.
	if rec.count() == 0 {
		t.Fatal("no request reached the hub; the buffer was discarded on shutdown")
	}
	if c.BufferDepth() != 0 {
		t.Errorf("BufferDepth() = %d after shutdown, want 0", c.BufferDepth())
	}
}

// A revoked agent must not spend its shutdown grace period on a request the
// hub has already said it will refuse. One 401 costs up to
// shutdownFlushTimeout of latency per restart, and one per host on a fleet
// redeploy.
func TestShutdownSkipsTheFinalFlushAfterA401(t *testing.T) {
	// Given: a hub that rejects the token, and an agent that has heard it.
	var requests atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	t.Cleanup(srv.Close)

	c := newClient(t, srv.URL)
	ctx := context.Background()

	c.ScrapeOnce(ctx)
	if err := c.Flush(ctx); err == nil {
		t.Fatal("Flush succeeded against a 401, want an error")
	}
	c.ScrapeOnce(ctx)
	before := requests.Load()

	// When: the agent shuts down with that scrape still buffered.
	runCtx, cancel := context.WithCancel(ctx)
	cancel()
	if err := c.Run(runCtx); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run() returned %v, want context.Canceled", err)
	}

	// Then: it did not post again.
	if got := requests.Load() - before; got != 0 {
		t.Errorf("requests during shutdown = %d, want 0 after a 401", got)
	}
}

// The skip is armed by the LAST attempt, not by any 401 ever seen. An operator
// who fixes a revoked token into a hub that is briefly down must not then lose
// the buffer on shutdown: a 503 says nothing about the token, and attempting
// costs at most the shutdown timeout where a wrong skip costs the samples.
func TestShutdownStillFlushesWhenA401WasFollowedByATransientFailure(t *testing.T) {
	// Given: an agent that saw a 401, then a 503, and now a healthy hub.
	var status atomic.Int64
	status.Store(http.StatusUnauthorized)
	rec := &recorder{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if code := int(status.Load()); code != http.StatusOK {
			w.WriteHeader(code)
			return
		}
		rec.handler(t).ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)

	c := newClient(t, srv.URL)
	ctx := context.Background()

	c.ScrapeOnce(ctx)
	if err := c.Flush(ctx); err == nil {
		t.Fatal("Flush succeeded against a 401, want an error")
	}

	status.Store(http.StatusServiceUnavailable)
	c.ScrapeOnce(ctx)
	if err := c.Flush(ctx); err == nil {
		t.Fatal("Flush succeeded against a 503, want an error")
	}

	// When: the hub recovers and the agent shuts down.
	status.Store(http.StatusOK)
	runCtx, cancel := context.WithCancel(ctx)
	cancel()
	if err := c.Run(runCtx); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run() returned %v, want context.Canceled", err)
	}

	// Then: the buffer was delivered, not skipped.
	if rec.count() == 0 {
		t.Fatal("no request on shutdown; a 503 after a 401 must not arm the skip")
	}
	if c.BufferDepth() != 0 {
		t.Errorf("BufferDepth() = %d after shutdown, want 0", c.BufferDepth())
	}
}

// A backlog needs more than one POST, because Flush drains at most
// maxBatchRows per request. Waiting a whole scrape interval between batches
// stretched recovery out and made the hub invalidate its aggregates once per
// batch rather than once per recovery -- for no reason, since the hub has
// just demonstrated it is up by accepting one.
func TestRunDrainsABacklogWithinOneTick(t *testing.T) {
	var scrapes, posts, scrapesAtThirdPost atomic.Int64
	rec := &recorder{}
	record := rec.handler(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if posts.Add(1) == 3 {
			scrapesAtThirdPost.Store(scrapes.Load())
		}
		record.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)

	// Given: a collector emitting just over half maxBatchRows per scrape, so no
	// two scrapes can share a batch and each needs a POST of its own -- half
	// the marshalling of a full-size scrape, which matters because CI runs this
	// under the race detector.
	const tick = time.Second
	cfg := config.Config{
		HubURL:       srv.URL,
		Token:        "nta_test",
		BufferWindow: 6 * time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}
	c := client.NewWithInterval(cfg, []collector.Collector{countingWideCollector{
		wideCollector{cores: client.MaxBatchRowsForTest / 2}, &scrapes}}, tick)
	ctx := context.Background()

	// And: two scrapes waiting when the loop starts. The tick adds a third, so
	// the drain needs three POSTs -- more than one, and inside
	// maxDrainBatches with room to spare.
	for range 2 {
		c.ScrapeOnce(ctx)
	}
	if c.BufferDepth() != 2 {
		t.Fatalf("BufferDepth() = %d, want 2", c.BufferDepth())
	}

	// When: Run drains it.
	runCtx, cancel := context.WithCancel(ctx)
	t.Cleanup(cancel)
	errCh := make(chan error, 1)
	go func() { errCh <- c.Run(runCtx) }()

	waittest.For(t, "3 posts and an empty buffer", func() bool {
		return rec.count() >= 3 && c.BufferDepth() == 0
	})
	cancel()
	waittest.Recv(t, "Run returns after cancel", errCh)

	// Then: the third POST went out before the loop scraped again. Every tick
	// scrapes first, so more than three scrapes by then means the drain went
	// round the loop.
	if got := scrapesAtThirdPost.Load(); got != 3 {
		t.Errorf("scrapes before the third POST = %d, want 3 -- a partial drain must not wait for the next tick", got)
	}
}

// A transient flush failure must not stop the loop: Run backs off with
// jitter and keeps retrying, and still exits promptly once the context is
// cancelled mid-backoff rather than waiting out the full sleep.
func TestRunBacksOffOnTransientFailureAndStopsOnCancel(t *testing.T) {
	logs := captureLogs(t)
	// A ten-minute retry_after, so a Run that sleeps the hold-off out outlasts
	// waittest.HangGuard; its own first backoff of 1-2s would not.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		out, err := proto.Marshal(&netrav1.IngestResponse{RetryAfterS: 600})
		if err != nil {
			t.Errorf("Marshal: %v", err)
			return
		}
		w.Header().Set("Content-Type", "application/x-protobuf")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write(out)
	}))
	t.Cleanup(srv.Close)

	cfg := config.Config{
		HubURL:       srv.URL,
		Token:        "nta_test",
		BufferWindow: time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}
	collectors := []collector.Collector{collector.NewMemory(cfg.ProcRoot)}
	c := client.NewWithInterval(cfg, collectors, 5*time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	errCh := make(chan error, 1)
	go func() { errCh <- c.Run(ctx) }()

	// Let a tick fail and arm the flush hold-off before cancelling. Run keeps
	// ticking through it rather than sleeping the loop, so what this proves is
	// that cancellation is observed promptly in that state. The line is logged
	// inside the failure branch, so a cancel after it cannot skip the branch.
	waittest.For(t, "the flush-failure warning", func() bool {
		return strings.Contains(logs.String(), "flush failed")
	})
	cancel()

	if err := waittest.Recv(t, "Run returns after cancel during backoff", errCh); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run() returned %v, want context.Canceled", err)
	}
}

// A 401 must switch Run into its slow-retry path rather than the normal
// exponential backoff, and still honor context cancellation while sleeping.
func TestRunRetriesSlowlyOnUnauthorizedAndStopsOnCancel(t *testing.T) {
	logs := captureLogs(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	t.Cleanup(srv.Close)

	cfg := config.Config{
		HubURL:       srv.URL,
		Token:        "nta_test",
		BufferWindow: time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}
	collectors := []collector.Collector{collector.NewMemory(cfg.ProcRoot)}
	c := client.NewWithInterval(cfg, collectors, 5*time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	errCh := make(chan error, 1)
	go func() { errCh <- c.Run(ctx) }()

	// The unauthorized path holds the next flush off for 5 minutes, far
	// longer than this test can wait, so cancelling once that branch has
	// logged is the only way to prove Run still returns promptly in it rather
	// than waiting the hold-off out.
	waittest.For(t, "the slow-retry error", func() bool {
		return strings.Contains(logs.String(), "retrying slowly")
	})
	cancel()

	if err := waittest.Recv(t, "Run returns after cancel during the slow retry", errCh); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run() returned %v, want context.Canceled", err)
	}
}

// A malformed response body (not a valid IngestResponse) must surface as an
// error rather than a zero-value success.
func TestFlushFailsOnMalformedResponseBody(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/x-protobuf")
		_, _ = w.Write([]byte{0xFF, 0xFF, 0xFF}) // not a valid protobuf message
	}))
	t.Cleanup(srv.Close)

	c := newClient(t, srv.URL)
	ctx := context.Background()

	c.ScrapeOnce(ctx)
	if err := c.Flush(ctx); err == nil {
		t.Fatal("Flush() succeeded against a malformed response body, want an error")
	}
}

// An invalid hub URL must fail request construction with a clear error
// rather than panicking or silently posting nowhere.
func TestFlushFailsOnInvalidHubURL(t *testing.T) {
	cfg := config.Config{
		HubURL:       "http://\x7f",
		Token:        "nta_test",
		BufferWindow: time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}
	collectors := []collector.Collector{collector.NewMemory(cfg.ProcRoot)}
	c := client.New(cfg, collectors)
	ctx := context.Background()

	c.ScrapeOnce(ctx)
	if err := c.Flush(ctx); err == nil {
		t.Fatal("Flush() succeeded with an invalid hub URL, want an error")
	}
}

// A collector that fails must not stop the scrape: it is logged and skipped,
// but the rest of the sample is still worth sending. An agent that dies
// because one sensor is unreadable is worse than one reporting partial data.
func TestScrapeOnceSkipsFailingCollector(t *testing.T) {
	cfg := config.Config{
		HubURL:       "http://unused.invalid",
		Token:        "nta_test",
		BufferWindow: time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}
	collectors := []collector.Collector{
		failingCollector{},
		collector.NewMemory(cfg.ProcRoot),
	}
	c := client.New(cfg, collectors)

	sample := c.ScrapeOnce(context.Background())

	if sample == nil {
		t.Fatal("ScrapeOnce() returned nil, want a sample despite the failing collector")
	}
	if sample.MemTotal == nil {
		t.Fatal("MemTotal is unset — the working collector's fields were lost alongside the failing one's")
	}
	if c.BufferDepth() != 1 {
		t.Fatalf("BufferDepth() = %d, want 1 — the partial sample must still be buffered", c.BufferDepth())
	}
}

// A 503 that carries retry_after_s must surface as a *client.RetryAfterError
// with that duration, so Run can honour it instead of its own backoff.
func TestFlushReturnsRetryAfterFromHub503(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		resp := &netrav1.IngestResponse{RetryAfterS: 42}
		out, err := proto.Marshal(resp)
		if err != nil {
			t.Fatalf("Marshal: %v", err)
		}
		w.Header().Set("Content-Type", "application/x-protobuf")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write(out)
	}))
	t.Cleanup(srv.Close)

	c := newClient(t, srv.URL)
	ctx := context.Background()

	c.ScrapeOnce(ctx)
	err := c.Flush(ctx)
	if err == nil {
		t.Fatal("Flush() succeeded against a 503, want an error")
	}

	var raErr *client.RetryAfterError
	if !errors.As(err, &raErr) {
		t.Fatalf("Flush() error = %v, want a *client.RetryAfterError", err)
	}
	if raErr.After != 42*time.Second {
		t.Fatalf("RetryAfterError.After = %v, want 42s", raErr.After)
	}
}

// A 503 body not declared as protobuf (e.g. an intermediary's HTML error
// page) must not be trusted for retry_after_s — arbitrary bytes can still
// "unmarshal" as a zero-value message, and treating that as a real
// instruction would risk sleeping on garbage.
func TestFlushIgnoresRetryAfterWithoutProtobufContentType(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte("<html>service unavailable</html>"))
	}))
	t.Cleanup(srv.Close)

	c := newClient(t, srv.URL)
	ctx := context.Background()

	c.ScrapeOnce(ctx)
	err := c.Flush(ctx)
	if err == nil {
		t.Fatal("Flush() succeeded against a 503, want an error")
	}

	var raErr *client.RetryAfterError
	if !errors.As(err, &raErr) {
		t.Fatalf("Flush() error = %v, want a *client.RetryAfterError", err)
	}
	if raErr.After != 0 {
		t.Fatalf("RetryAfterError.After = %v, want 0 for a non-protobuf body", raErr.After)
	}
}

// Run must wait at least the hub's retry_after before retrying a failed
// flush, in place of its own exponential backoff. The hub's retry_after (4s)
// is set well outside the 1-2s range the agent's own initial jittered
// backoff could produce, so the gap between retries proves which one ran.
func TestRunHonoursHubRetryAfterInsteadOfOwnBackoff(t *testing.T) {
	var mu sync.Mutex
	var times []time.Time

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		times = append(times, time.Now())
		mu.Unlock()

		resp := &netrav1.IngestResponse{RetryAfterS: 4}
		out, err := proto.Marshal(resp)
		if err != nil {
			t.Fatalf("Marshal: %v", err)
		}
		w.Header().Set("Content-Type", "application/x-protobuf")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write(out)
	}))
	t.Cleanup(srv.Close)

	cfg := config.Config{
		HubURL:       srv.URL,
		Token:        "nta_test",
		BufferWindow: time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}
	collectors := []collector.Collector{collector.NewMemory(cfg.ProcRoot)}
	c := client.NewWithInterval(cfg, collectors, 50*time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	errCh := make(chan error, 1)
	go func() { errCh <- c.Run(ctx) }()

	waittest.For(t, "a retry", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(times) >= 2
	})

	cancel()
	if err := waittest.Recv(t, "Run returns after cancel", errCh); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run() returned %v, want context.Canceled", err)
	}

	mu.Lock()
	defer mu.Unlock()
	gap := times[1].Sub(times[0])
	if gap < 3*time.Second {
		t.Fatalf("gap between retries = %v, want at least ~4s (the hub's retry_after); "+
			"a gap this short means Run used its own 1-2s jittered backoff instead", gap)
	}
}

// Prime must run the collectors without buffering anything, unlike
// ScrapeOnce. It exists so a CPU-collector baseline scrape at startup does
// not store a row whose values are NULL for a reason indistinguishable from
// an absent subsystem.
func TestPrimeDoesNotEnqueueASample(t *testing.T) {
	c := newClient(t, "http://unused.invalid")
	ctx := context.Background()

	c.Prime(ctx)

	if c.BufferDepth() != 0 {
		t.Fatalf("BufferDepth() = %d, want 0 after Prime", c.BufferDepth())
	}

	// The sequence counter must also be untouched: the first real scrape
	// after priming must be seq 1, proving priming consumed no sequence
	// number (and, as a consequence, buffered nothing).
	rec := &recorder{}
	srv := httptest.NewServer(rec.handler(t))
	t.Cleanup(srv.Close)

	c2 := newClient(t, srv.URL)
	c2.Prime(ctx)
	c2.ScrapeOnce(ctx)
	if err := c2.Flush(ctx); err != nil {
		t.Fatalf("Flush: %v", err)
	}
	if got := rec.last().GetSeq(); got != 1 {
		t.Fatalf("first flush after Prime carried seq = %d, want 1", got)
	}
}

// The ring buffer exists so that a hub outage produces a replayable history
// rather than a hole in it. That only holds if Run keeps SCRAPING while it is
// backing off its FLUSH. Run used to sleep the whole loop through the backoff,
// and because time.Ticker drops ticks nobody is receiving, the samples for
// that window were simply never taken — a gap no replay can fill.
//
// This pins the invariant directly: against a hub that always 503s with a
// ten-minute retry_after, the buffer must keep growing between flush
// attempts. The assertion is "many samples, few requests", which is the whole
// claim and is robust to how slow the runner is.
func TestRunKeepsScrapingWhileBackingOffFlush(t *testing.T) {
	var mu sync.Mutex
	requests := 0

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		requests++
		mu.Unlock()

		out, err := proto.Marshal(&netrav1.IngestResponse{RetryAfterS: 600})
		if err != nil {
			t.Errorf("Marshal: %v", err)
			return
		}
		w.Header().Set("Content-Type", "application/x-protobuf")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write(out)
	}))
	t.Cleanup(srv.Close)

	cfg := config.Config{
		HubURL:       srv.URL,
		Token:        "nta_test",
		BufferWindow: time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}
	collectors := []collector.Collector{collector.NewMemory(cfg.ProcRoot)}
	c := client.NewWithInterval(cfg, collectors, 10*time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	errCh := make(chan error, 1)
	go func() { errCh <- c.Run(ctx) }()

	// The retry_after outlasts the test, so the flush stays held off while the
	// backlog grows. A loop that sleeps through the backoff stays at depth 1:
	// the single tick that failed is the only one serviced.
	waittest.For(t, "a 503 and a backlog of 10", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return requests >= 1 && c.BufferDepth() >= 10
	})
	mu.Lock()
	n := requests
	mu.Unlock()

	cancel()
	if err := waittest.Recv(t, "Run returns after cancel", errCh); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run() returned %v, want context.Canceled", err)
	}

	// One request, because the hub asked for a ten-minute wait.
	if n != 1 {
		t.Fatalf("requests = %d, want exactly 1 while the retry_after is still pending", n)
	}
}

// Per-entity rows must reach the request, and a collector that fails must
// contribute nothing to it -- not even the part it managed to produce before
// the failure.
func TestFlushCarriesPerCoreRowsAndDropsFailedCollectors(t *testing.T) {
	// Given: one collector producing core rows, and one that always fails.
	rec := &recorder{}
	srv := httptest.NewServer(rec.handler(t))
	t.Cleanup(srv.Close)

	cfg := config.Config{
		HubURL:       srv.URL,
		Token:        "nta_test",
		BufferWindow: time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}
	c := client.NewWithInterval(cfg,
		[]collector.Collector{wideCollector{cores: 4}, failingCollector{}},
		time.Millisecond)

	// When: one scrape is taken and flushed.
	ctx := context.Background()
	c.ScrapeOnce(ctx)
	if err := c.Flush(ctx); err != nil {
		t.Fatalf("Flush: %v", err)
	}

	// Then: the core rows arrived, keyed by core, each with its own ts.
	req := rec.last()
	if got := len(req.GetCpuCores()); got != 4 {
		t.Fatalf("cpu_cores in request = %d, want 4", got)
	}
	for i, row := range req.GetCpuCores() {
		if row.GetCore() != uint32(i) {
			t.Errorf("row %d has core %d, want %d", i, row.GetCore(), i)
		}
		if row.GetTsMs() == 0 {
			t.Errorf("row %d carries no ts_ms; a per-entity row must timestamp itself", i)
		}
	}
	// And the host row still went, because one collector failing does not
	// cost the scrape the rest of its contributors.
	if got := len(req.GetHostSamples()); got != 1 {
		t.Errorf("host samples = %d, want 1", got)
	}
}

// The row bound keeps Flush from building a deep ring whole only to halve it.
// Counting scrapes says nothing about size: 2000 scrapes from a 64-core host is
// 130,000 rows.
func TestFlushBoundsBatchByTotalRowsNotScrapeCount(t *testing.T) {
	// Given: a deep ring of wide scrapes, well past one batch of rows.
	rec := &recorder{}
	srv := httptest.NewServer(rec.handler(t))
	t.Cleanup(srv.Close)

	c := newDeepBufferClient(t, srv.URL)
	ctx := context.Background()
	for i := 0; i < 60; i++ {
		c.ScrapeOnce(ctx)
	}

	// When: it flushes once.
	if err := c.Flush(ctx); err != nil {
		t.Fatalf("Flush: %v", err)
	}

	// Then: the request stayed inside the row cap...
	req := rec.last()
	rows := len(req.GetHostSamples()) + len(req.GetCpuCores())
	if rows > client.MaxBatchRowsForTest {
		t.Fatalf("flushed %d rows in one request, cap is %d", rows, client.MaxBatchRowsForTest)
	}
	// ...and still carried something, rather than stalling on a cap it could
	// never satisfy.
	if len(req.GetHostSamples()) == 0 {
		t.Fatal("flushed 0 host samples; the bound must still let a batch through")
	}
	// ...leaving the remainder buffered for the next flush rather than losing it.
	if c.BufferDepth() == 0 {
		t.Fatal("BufferDepth() = 0; a partial drain must leave the rest buffered")
	}
}

// A baseline-emitting collector must NOT be primed, or its baseline is lost.
//
// This is the production path, and it is the one a collector-level test cannot
// see: main.go calls Prime before Run, Prime discards the Result it collects,
// and a collector that reports its whole state on the first Collect has by
// then also recorded that state as "previous". The first buffered scrape then
// compares identical states and emits nothing -- so a unit that was already
// failed when the agent started produces no event at all, which is precisely
// the case the baseline exists for.
//
// Asserted through Prime + ScrapeOnce + Flush rather than by calling Collect
// directly, because calling Collect directly is exactly what hid this.
func TestPrimeDoesNotConsumeABaselineCollectorsFirstScrape(t *testing.T) {
	rec := &recorder{}
	srv := httptest.NewServer(rec.handler(t))
	t.Cleanup(srv.Close)

	ctx := context.Background()
	cfg := config.Config{
		HubURL:       srv.URL,
		Token:        "nta_test",
		BufferWindow: time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}
	// A unit that is already failed before the agent ever starts.
	systemd := collector.NewSystemd(func(context.Context) ([]collector.Unit, error) {
		return []collector.Unit{
			{Name: "broken.service", Active: "failed", SubState: "failed"},
		}, nil
	})
	c := client.New(cfg, []collector.Collector{systemd})

	// The agent's real startup order, from main.go.
	c.Prime(ctx)
	c.ScrapeOnce(ctx)
	if err := c.Flush(ctx); err != nil {
		t.Fatalf("Flush: %v", err)
	}

	events := rec.last().GetSystemdEvents()
	if len(events) != 1 {
		t.Fatalf("first scrape after Prime carried %d systemd events, want 1 -- priming consumed the baseline",
			len(events))
	}
	if got := events[0].GetUnitName(); got != "broken.service" {
		t.Errorf("unit_name = %q, want broken.service", got)
	}
	if got := events[0].GetState(); got != "failed" {
		t.Errorf("state = %q, want failed", got)
	}
}

// Priming must still happen for everything else: a delta-based collector needs
// a baseline before it can report a rate, and skipping it would put a row in
// the first stored scrape whose NULL means "not computable yet" -- which is
// indistinguishable from an absent subsystem.
//
// Counted rather than asserted through a real delta collector: every fixture
// /proc tree is static, so a real one reads the same values twice and reports
// nothing either way, which would pass whether or not priming ran.
func TestPrimeStillPrimesDeltaCollectors(t *testing.T) {
	ctx := context.Background()
	cfg := config.Config{
		HubURL:       "http://unused.invalid",
		Token:        "nta_test",
		BufferWindow: time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}

	ordinary := &countingCollector{}
	baseline := &countingCollector{baseline: true}
	c := client.New(cfg, []collector.Collector{ordinary, baseline})

	c.Prime(ctx)

	if ordinary.calls != 1 {
		t.Errorf("ordinary collector Collect calls = %d, want 1 -- priming must still establish its baseline",
			ordinary.calls)
	}
	if baseline.calls != 0 {
		t.Errorf("baseline collector Collect calls = %d, want 0 -- its first scrape is data, not a warm-up",
			baseline.calls)
	}
}

// countingCollector records how many times it was collected, and optionally
// reports itself as a collector.BaselineEmitter.
type countingCollector struct {
	baseline bool
	calls    int
}

func (c *countingCollector) Name() string        { return "counting" }
func (c *countingCollector) EmitsBaseline() bool { return c.baseline }

func (c *countingCollector) Collect(context.Context) (*collector.Result, error) {
	c.calls++
	return &collector.Result{}, nil
}

// The package inventory must survive priming, through the real startup path.
//
// Packages is the worst case for a discarded first Collect: the parse stamps
// lastMtime and lastParse, so every later scrape short-circuits on "unchanged
// and recent" until the database is written to or the 24h floor elapses. A
// primed-away inventory therefore does not come back on the next scrape -- a
// freshly enrolled host reports no packages at all for up to a day, and an
// existing one keeps whatever it had before the restart, because
// UpsertHostPackages returns early on an empty set.
func TestPrimeDoesNotConsumeThePackageInventory(t *testing.T) {
	rec := &recorder{}
	srv := httptest.NewServer(rec.handler(t))
	t.Cleanup(srv.Close)

	dpkg := filepath.Join(t.TempDir(), "status")
	if err := os.WriteFile(dpkg, []byte(
		"Package: bash\nVersion: 5.3\nArchitecture: amd64\nInstalled-Size: 1024\nStatus: install ok installed\n\n",
	), 0o644); err != nil {
		t.Fatalf("write dpkg status: %v", err)
	}

	ctx := context.Background()
	cfg := config.Config{
		HubURL:       srv.URL,
		Token:        "nta_test",
		BufferWindow: time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}
	c := client.New(cfg, []collector.Collector{
		collector.NewPackages(dpkg, ""),
	})

	// The agent's real startup order, from main.go.
	c.Prime(ctx)
	c.ScrapeOnce(ctx)
	if err := c.Flush(ctx); err != nil {
		t.Fatalf("Flush: %v", err)
	}

	pkgs := rec.last().GetPackages()
	if len(pkgs) != 1 {
		t.Fatalf("first scrape after Prime carried %d packages, want 1 -- priming consumed the inventory",
			len(pkgs))
	}
	if got := pkgs[0].GetName(); got != "bash" {
		t.Errorf("package name = %q, want bash", got)
	}
}

// logBuf collects log output from a Run loop on its own goroutine. Guarded
// because the test reads it while Run is still writing, and CI runs under the
// race detector.
type logBuf struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (l *logBuf) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

func (l *logBuf) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}

// captureLogs redirects the default logger for the duration of a test.
func captureLogs(t *testing.T) *logBuf {
	t.Helper()
	out := &logBuf{}
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(out, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return out
}

// A healthy agent must say so on every cycle.
//
// Without this line the entire steady state was silent: an operator watching
// docker compose logs saw the startup block and then nothing for as long as
// the agent ran, with no way to tell an agent reporting happily from one that
// had stopped reporting altogether.
func TestRunLogsEverySuccessfulReport(t *testing.T) {
	// Given: a reachable hub and a running loop.
	logs := captureLogs(t)
	rec := &recorder{}
	srv := httptest.NewServer(rec.handler(t))
	t.Cleanup(srv.Close)

	cfg := config.Config{
		HubURL:       srv.URL,
		Token:        "nta_test",
		BufferWindow: time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}
	collectors := []collector.Collector{collector.NewMemory(cfg.ProcRoot)}
	c := client.NewWithInterval(cfg, collectors, 5*time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	errCh := make(chan error, 1)
	go func() { errCh <- c.Run(ctx) }()

	// When: the ticker fires and the flush succeeds.
	waittest.For(t, "a line per successful report", func() bool {
		return strings.Contains(logs.String(), "reported to hub")
	})
	cancel()
	waittest.Recv(t, "Run returns after cancel", errCh)

	// Then: the cycle is logged, and the line carries what an operator needs to
	// see at a glance -- how much went out, whether anything is still buffered
	// behind it, and how the hub is responding.
	logged := logs.String()
	for _, want := range []string{"samples=1", "buffer_depth=0", "latency="} {
		if !strings.Contains(logged, want) {
			t.Errorf("log output = %q, want it to carry %s", logged, want)
		}
	}
}

// The success line must mean success. A failing flush already logs its own
// warning; adding a "reported" line beside it would tell an operator the
// opposite of what happened.
func TestRunDoesNotLogAReportWhenTheFlushFails(t *testing.T) {
	// Given: a hub that refuses every request.
	logs := captureLogs(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(srv.Close)

	cfg := config.Config{
		HubURL:       srv.URL,
		Token:        "nta_test",
		BufferWindow: time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}
	collectors := []collector.Collector{collector.NewMemory(cfg.ProcRoot)}
	c := client.NewWithInterval(cfg, collectors, 5*time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	errCh := make(chan error, 1)
	go func() { errCh <- c.Run(ctx) }()

	// When: a tick goes by and the flush fails.
	waittest.For(t, "the flush-failure warning", func() bool {
		return strings.Contains(logs.String(), "flush failed")
	})
	cancel()
	waittest.Recv(t, "Run returns after cancel", errCh)

	// Then: the success line is not there.
	logged := logs.String()
	if strings.Contains(logged, "reported to hub") {
		t.Errorf("log output = %q, want no success line when nothing was delivered", logged)
	}
}

// One line per CYCLE, not per POST.
//
// A drain makes up to maxDrainBatches POSTs to clear a backlog, so logging
// inside Flush would emit a burst of lines on the one tick that recovers --
// and the count would say how the batching worked out rather than how much
// history was delivered.
func TestRunLogsOneLinePerCycleWhileDrainingABacklog(t *testing.T) {
	// Given: the backlog setup from TestRunDrainsABacklogWithinOneTick -- each
	// scrape needs a POST of its own, and two are waiting before the loop
	// starts, so the tick's own scrape makes three.
	logs := captureLogs(t)
	rec := &recorder{}
	srv := httptest.NewServer(rec.handler(t))
	t.Cleanup(srv.Close)

	const tick = time.Second
	cfg := config.Config{
		HubURL:       srv.URL,
		Token:        "nta_test",
		BufferWindow: 6 * time.Hour,
		ProcRoot:     "../collector/testdata/proc1",
	}
	var scrapes atomic.Int64
	c := client.NewWithInterval(cfg, []collector.Collector{countingWideCollector{
		wideCollector{cores: client.MaxBatchRowsForTest / 2}, &scrapes}}, tick)
	ctx := context.Background()

	for range 2 {
		c.ScrapeOnce(ctx)
	}
	if c.BufferDepth() != 2 {
		t.Fatalf("BufferDepth() = %d, want 2", c.BufferDepth())
	}

	// When: Run drains it.
	runCtx, cancel := context.WithCancel(ctx)
	t.Cleanup(cancel)
	errCh := make(chan error, 1)
	go func() { errCh <- c.Run(runCtx) }()

	// Waiting on the LINE, not on the depth: the ring empties inside the last
	// Flush and the line is written after drain returns, so a poll that stops
	// at BufferDepth() == 0 can read the log in the gap between the two and
	// see no line at all.
	waittest.For(t, "a report line", func() bool {
		return strings.Contains(logs.String(), "reported to hub")
	})
	requests := rec.count()
	cancel()
	waittest.Recv(t, "Run returns after cancel", errCh)
	logged := logs.String()

	// Then: three POSTs, one line, and the line counts all three scrapes. A
	// stall before the cancel may let further cycles log, so the bound is one
	// line per tick -- each tick scraped once, after the two scrapes above.
	if requests < 3 {
		t.Fatalf("requests = %d, want at least 3 -- one per oversized scrape", requests)
	}
	var lines []string
	for line := range strings.Lines(logged) {
		if strings.Contains(line, "reported to hub") {
			lines = append(lines, line)
		}
	}
	if ticks := int(scrapes.Load()) - 2; len(lines) > ticks {
		t.Errorf("reported lines = %d over %d ticks, want at most one per tick: %q",
			len(lines), ticks, logged)
	}
	if !strings.Contains(lines[0], "samples=3") {
		t.Errorf("first line = %q, want samples=3 -- the whole drain, not one batch of it", lines[0])
	}
}
