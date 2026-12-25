package store_test

import (
	"context"
	"math"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/trick77/netra/internal/hub/conditions"
	"github.com/trick77/netra/internal/hub/store"
)

// seedSensorLimits inserts one sensor and returns its id. Limits are optional:
// pass nil for a chip that publishes none.
func seedSensorLimits(ctx context.Context, t *testing.T, s *store.Store,
	host int32, chip, label, instance string, high, crit *float64) int32 {
	t.Helper()
	var id int32
	if err := s.Pool().QueryRow(ctx, `
		INSERT INTO sensors (host_id, chip, label, kind, instance, limit_high, limit_high_crit)
		VALUES ($1, $2, $3, 'temperature', $4, $5, $6) RETURNING id`,
		host, chip, label, instance, high, crit).Scan(&id); err != nil {
		t.Fatalf("insert sensor: %v", err)
	}
	return id
}

// seedSensorSeries writes n samples one scrape apart ENDING at `end`, all at the
// same temperature.
//
// CopyFrom rather than n inserts: these tests seed thousands of samples to build
// a span, and one statement at a time turns a five-second test into a
// ninety-second one.
func seedSensorSeries(ctx context.Context, t *testing.T, s *store.Store,
	host, sensorID int32, end time.Time, n int, temp float64) {
	t.Helper()
	rows := make([][]any, 0, n)
	for i := range n {
		ts := end.Add(-time.Duration(n-1-i) * conditions.ScrapeInterval)
		rows = append(rows, []any{host, ts, sensorID, temp, temp})
	}
	if _, err := s.Pool().CopyFrom(ctx,
		[]string{"sensor_samples"},
		[]string{"host_id", "ts", "sensor_id", "temp", "value"},
		pgx.CopyFromRows(rows)); err != nil {
		t.Fatalf("sensor_samples: %v", err)
	}
}

func seedHostSeries(ctx context.Context, t *testing.T, s *store.Store,
	host int32, end time.Time, n int, procs int32, load float64) {
	t.Helper()
	rows := make([][]any, 0, n)
	for i := range n {
		ts := end.Add(-time.Duration(n-1-i) * conditions.ScrapeInterval)
		rows = append(rows, []any{host, ts, procs, load})
	}
	if _, err := s.Pool().CopyFrom(ctx,
		[]string{"host_samples"},
		[]string{"host_id", "ts", "processes_total", "load5"},
		pgx.CopyFromRows(rows)); err != nil {
		t.Fatalf("host_samples: %v", err)
	}
}

// ewmaRow reads one subject's stored state.
func ewmaRow(ctx context.Context, t *testing.T, s *store.Store,
	host int32, kind, subject string) (slow, fast float64, span time.Duration, ok bool) {
	t.Helper()
	var first, updated time.Time
	err := s.Pool().QueryRow(ctx, `
		SELECT coalesce(max(eh.slow), 0), e.fast, e.first_ts, e.updated_ts
		  FROM metric_ewma e
		  LEFT JOIN metric_ewma_hour eh
		         ON eh.host_id = e.host_id AND eh.kind = e.kind AND eh.subject = e.subject
		 WHERE e.host_id = $1 AND e.kind = $2 AND e.subject = $3
		 GROUP BY e.fast, e.first_ts, e.updated_ts`,
		host, kind, subject).Scan(&slow, &fast, &first, &updated)
	if err != nil {
		return 0, 0, 0, false
	}
	return slow, fast, updated.Sub(first), true
}

// bucketCount is how many hour buckets a subject has learned.
func bucketCount(ctx context.Context, t *testing.T, s *store.Store,
	host int32, kind, subject string) int {
	t.Helper()
	var n int
	if err := s.Pool().QueryRow(ctx, `
		SELECT count(*) FROM metric_ewma_hour
		 WHERE host_id = $1 AND kind = $2 AND subject = $3`,
		host, kind, subject).Scan(&n); err != nil {
		t.Fatalf("count buckets: %v", err)
	}
	return n
}

// enoughSpan is comfortably past the temperature warm-up.
const enoughSpan = 2000

// The fold runs, the state lands, and a flat series produces a normal equal to
// it. This is also the migration's smoke test: the table, the dropped procedure
// and the retired job all have to be right for it to get this far.
func TestIntegrationFoldBuildsTheMovingAverage(t *testing.T) {
	ctx, s := condCtx(t)
	host := newHost(ctx, t, s, "ewma-fold")
	now := time.Now().UTC().Truncate(time.Minute)

	sensorID := seedSensorLimits(ctx, t, s, host, "drivetemp", "temp1", "sda", nil, nil)
	seedSensorSeries(ctx, t, s, host, sensorID, now, enoughSpan, 44)

	if err := s.FoldSamples(ctx); err != nil {
		t.Fatalf("FoldSamples: %v", err)
	}

	slow, fast, span, ok := ewmaRow(ctx, t, s, host, conditions.KindTemperature, "drivetemp/temp1/sda")
	if !ok {
		t.Fatal("no metric_ewma row")
	}
	if slow < 43.9 || slow > 44.1 {
		t.Errorf("slow = %v, want 44 for a flat series", slow)
	}
	if fast < 43.9 || fast > 44.1 {
		t.Errorf("fast = %v, want 44 for a flat series", fast)
	}
	if span < 24*time.Hour {
		t.Errorf("span = %v, want at least a day from %d samples", span, enoughSpan)
	}

	// The seasonal half landed too, and only for the hours the series actually
	// covered: enoughSpan minutes is about 33 h, so every hour is touched, but
	// a shorter series must not conjure buckets it never observed.
	if n := bucketCount(ctx, t, s, host, conditions.KindTemperature, "drivetemp/temp1/sda"); n == 0 {
		t.Error("no metric_ewma_hour rows: the seasonal half was not written")
	}
}

// A series shorter than a day leaves the hours it never covered unlearned, and
// a reading in one of them is UNJUDGED rather than judged against nothing.
//
// The alternative -- seeding an unseen bucket from a neighbour -- would import
// the wrong mode at exactly the boundary where the modes differ, which is the
// thing the buckets exist to separate.
func TestIntegrationOnlyObservedHoursAreLearned(t *testing.T) {
	ctx, s := condCtx(t)
	host := newHost(ctx, t, s, "ewma-partial-day")
	now := time.Now().UTC().Truncate(time.Minute)

	sensorID := seedSensorLimits(ctx, t, s, host, "drivetemp", "temp1", "sda", nil, nil)
	// Three hours of history: three or four buckets, not twenty-four.
	seedSensorSeries(ctx, t, s, host, sensorID, now, 3*60, 44)

	if err := s.FoldSamples(ctx); err != nil {
		t.Fatalf("FoldSamples: %v", err)
	}

	n := bucketCount(ctx, t, s, host, conditions.KindTemperature, "drivetemp/temp1/sda")
	if n == 0 || n > 4 {
		t.Errorf("buckets = %d, want the three or four hours the series covered", n)
	}
}

// The old design was dropped, not left alongside. A migration that added the
// new table and forgot to retire the job would leave a procedure running
// nightly against a table that no longer exists.
func TestIntegrationTheBaselineWindowIsGone(t *testing.T) {
	ctx, s := condCtx(t)

	var tables int
	if err := s.Pool().QueryRow(ctx,
		`SELECT count(*) FROM information_schema.tables WHERE table_name = 'metric_baselines'`).
		Scan(&tables); err != nil {
		t.Fatalf("query tables: %v", err)
	}
	if tables != 0 {
		t.Error("metric_baselines still exists")
	}

	var jobs int
	if err := s.Pool().QueryRow(ctx,
		`SELECT count(*) FROM timescaledb_information.jobs
		  WHERE proc_name = 'netra_recompute_baselines'`).Scan(&jobs); err != nil {
		t.Fatalf("query jobs: %v", err)
	}
	if jobs != 0 {
		t.Errorf("%d recompute jobs still registered", jobs)
	}

	// 0022 moved the seasonal half out, so the single-average columns must be
	// gone from metric_ewma as well: leaving them would let a reader take the
	// value that sits between a subject's two modes for its normal.
	var cols int
	if err := s.Pool().QueryRow(ctx, `
		SELECT count(*) FROM information_schema.columns
		 WHERE table_name = 'metric_ewma' AND column_name IN ('slow', 'var')`).
		Scan(&cols); err != nil {
		t.Fatalf("query columns: %v", err)
	}
	if cols != 0 {
		t.Errorf("metric_ewma still carries %d of the un-bucketed columns", cols)
	}
}

// THE OBJECTION TO A TICK-DRIVEN UPDATE, settled against a real database.
//
// An agent buffers an hour and posts sixty samples at once. The fold reads
// forward from its own high-water mark, so those sixty move the average as
// sixty readings a minute apart. A fold that took the newest sample would
// absorb one of them, and the average would track how often the hub looked
// rather than what the host did.
func TestIntegrationABufferedReplayFoldsEverySample(t *testing.T) {
	ctx, s := condCtx(t)
	host := newHost(ctx, t, s, "ewma-replay")
	now := time.Now().UTC().Truncate(time.Minute)

	sensorID := seedSensorLimits(ctx, t, s, host, "drivetemp", "temp1", "sda", nil, nil)

	// A settled history, folded.
	seedSensorSeries(ctx, t, s, host, sensorID, now.Add(-time.Hour), enoughSpan, 44)
	if err := s.FoldSamples(ctx); err != nil {
		t.Fatalf("first fold: %v", err)
	}
	_, _, spanBefore, _ := ewmaRow(ctx, t, s, host, conditions.KindTemperature, "drivetemp/temp1/sda")

	// Then an hour of buffered samples arriving at once, all warmer.
	seedSensorSeries(ctx, t, s, host, sensorID, now, 60, 52)
	if err := s.FoldSamples(ctx); err != nil {
		t.Fatalf("second fold: %v", err)
	}

	_, fast, spanAfter, ok := ewmaRow(ctx, t, s, host, conditions.KindTemperature, "drivetemp/temp1/sda")
	if !ok {
		t.Fatal("no metric_ewma row")
	}

	// Sixty minutes is thirty TauFast, so fast has effectively saturated at the
	// new level. Absorbing one sample would have left it near 44.
	if fast < 51 {
		t.Errorf("fast = %v after an hour of buffered samples at 52: "+
			"the replay was folded as one reading, not sixty", fast)
	}
	if spanAfter <= spanBefore {
		t.Errorf("span did not advance: %v then %v", spanBefore, spanAfter)
	}
}

// A subject with no state, or too little span, is UNJUDGED rather than healthy.
// A new host must not be declared fine by a rule that has not watched it yet.
func TestIntegrationAnUnwatchedSubjectIsUnjudged(t *testing.T) {
	ctx, s := condCtx(t)
	host := newHost(ctx, t, s, "ewma-new")
	now := time.Now().UTC().Truncate(time.Minute)
	seedHostCurrent(ctx, t, s, host, now)

	sensorID := seedSensorLimits(ctx, t, s, host, "coretemp", "Package id 0", "", nil, nil)
	// Ten minutes of history: seeded, nowhere near the 24-hour warm-up.
	seedSensorSeries(ctx, t, s, host, sensorID, now, 10, 92)

	if err := s.FoldSamples(ctx); err != nil {
		t.Fatalf("FoldSamples: %v", err)
	}
	scan, err := s.ScanConditions(ctx, now, nil, hubUp)
	if err != nil {
		t.Fatalf("ScanConditions: %v", err)
	}

	key := conditions.Key{
		HostID: host, Kind: conditions.KindTemperature, Subject: "coretemp/Package id 0",
	}
	if !scan.Unjudged[key] {
		t.Error("a sensor inside its warm-up was not unjudged")
	}
	if scan.Seen[key] {
		t.Error("a sensor inside its warm-up was recorded as seen -- it would read as healthy")
	}
	if _, bad := scan.Bad[key]; bad {
		t.Error("a sensor inside its warm-up was judged bad")
	}
}

// The host kinds wait for a weekly cycle where temperature waits a day, so a
// netra installed over a weekend does not greet Monday by calling every host
// abnormal.
func TestIntegrationHostKindsWaitLongerThanTemperature(t *testing.T) {
	ctx, s := condCtx(t)
	host := newHost(ctx, t, s, "ewma-firstmonday")
	now := time.Now().UTC().Truncate(time.Minute)
	seedHostCurrent(ctx, t, s, host, now)

	// Three days: past temperature's warm-up, well inside the host kinds'.
	//
	// Three rather than two because a subject is judged in one HOUR's bucket,
	// and a bucket needs about two and a half days of its own hour before its
	// band is trusted (conditions.WarmWeight). The subject-level MinSpan of a
	// day is a floor that the bucket's own warm-up now sits above.
	const warmed = 3 * 24 * 60
	sensorID := seedSensorLimits(ctx, t, s, host, "drivetemp", "temp1", "sda", nil, nil)
	seedSensorSeries(ctx, t, s, host, sensorID, now, warmed, 44)
	seedHostSeries(ctx, t, s, host, now, warmed, 300, 1.5)

	if err := s.FoldSamples(ctx); err != nil {
		t.Fatalf("FoldSamples: %v", err)
	}
	scan, err := s.ScanConditions(ctx, now, nil, hubUp)
	if err != nil {
		t.Fatalf("ScanConditions: %v", err)
	}

	temp := conditions.Key{
		HostID: host, Kind: conditions.KindTemperature, Subject: "drivetemp/temp1/sda",
	}
	if !scan.Seen[temp] {
		t.Errorf("temperature was not judged after two days; unjudged=%v", scan.Unjudged[temp])
	}

	for _, kind := range []string{conditions.KindProcesses, conditions.KindLoad} {
		key := conditions.Key{HostID: host, Kind: kind}
		if !scan.Unjudged[key] {
			t.Errorf("%s was judged on two days of history", kind)
		}
		if scan.Seen[key] {
			t.Errorf("%s was recorded as seen -- it would read as healthy", kind)
		}
		// The state is nonetheless accumulating, so nothing has to start over
		// when the span is finally long enough.
		if _, _, _, ok := ewmaRow(ctx, t, s, host, kind, ""); !ok {
			t.Errorf("%s has no state row: the history is not accumulating", kind)
		}
	}
}

// The whole rule end to end: a subject that departs from its own normal for
// long enough is raised, with the numbers a reader needs in the detail.
func TestIntegrationADepartureFromNormalIsRaised(t *testing.T) {
	ctx, s := condCtx(t)
	host := newHost(ctx, t, s, "ewma-departure")
	now := time.Now().UTC().Truncate(time.Minute)
	seedHostCurrent(ctx, t, s, host, now)

	sensorID := seedSensorLimits(ctx, t, s, host, "drivetemp", "temp1", "sda", nil, nil)
	// Two days at 44, then fifteen minutes at 61 -- past OpenFor.
	seedSensorSeries(ctx, t, s, host, sensorID, now.Add(-15*time.Minute), 3*24*60, 44)
	seedSensorSeries(ctx, t, s, host, sensorID, now, 15, 61)

	if err := s.FoldSamples(ctx); err != nil {
		t.Fatalf("FoldSamples: %v", err)
	}
	scan, err := s.ScanConditions(ctx, now, nil, hubUp)
	if err != nil {
		t.Fatalf("ScanConditions: %v", err)
	}

	key := conditions.Key{
		HostID: host, Kind: conditions.KindTemperature, Subject: "drivetemp/temp1/sda",
	}
	finding, bad := scan.Bad[key]
	if !bad {
		t.Fatalf("61 C on a drive that normally runs at 44 was not raised; unjudged=%v seen=%v",
			scan.Unjudged[key], scan.Seen[key])
	}
	if finding.Detail["value"] != 61.0 {
		t.Errorf("detail value = %v, want 61", finding.Detail["value"])
	}
	if finding.Detail["source"] != conditions.SourceBaseline {
		t.Errorf("detail source = %v, want %q", finding.Detail["source"], conditions.SourceBaseline)
	}
	if normal, ok := finding.Detail["normal"].(float64); !ok || normal > 48 {
		t.Errorf("detail normal = %v, want the pre-excursion 44", finding.Detail["normal"])
	}
	if !scan.Evaluated[conditions.KindTemperature] {
		t.Error("the temperature kind was not marked evaluated")
	}

	// THE ONSET IS WHEN IT LEFT THE BAND, not when the hub looked.
	//
	// The state already knows: excursion_since was stamped by the fold at the
	// moment fast crossed. Reporting now() instead put every open at least
	// OpenFor late, and arbitrarily late behind a fold working through a
	// backlog -- an excursion stamped twenty hours ago opening as though it had
	// just started.
	if finding.OpenedTS.After(now.Add(-2 * time.Minute)) {
		t.Errorf("onset = %v against a reading at %v: the excursion began "+
			"minutes earlier and the state recorded when", finding.OpenedTS, now)
	}
	if finding.OpenedAtLeast {
		t.Error("an onset taken from the state is exact, not a floor")
	}
}

// A brief excursion is not raised, and is not filed as healthy either: a
// nightly cron burst must write nothing, and must not count as a miss against
// a condition already open on that subject.
func TestIntegrationABriefExcursionIsUnjudgedNotRaised(t *testing.T) {
	ctx, s := condCtx(t)
	host := newHost(ctx, t, s, "ewma-burst")
	now := time.Now().UTC().Truncate(time.Minute)
	seedHostCurrent(ctx, t, s, host, now)

	sensorID := seedSensorLimits(ctx, t, s, host, "drivetemp", "temp1", "sda", nil, nil)
	seedSensorSeries(ctx, t, s, host, sensorID, now.Add(-4*time.Minute), 3*24*60, 44)
	// Four minutes at 70. `fast` needs about two of them to cross the band, so
	// the EXCURSION is only about two minutes old against OpenFor's three --
	// which is the window this test is about.
	//
	// A single sample would not do: fast only reaches 54 from 44 in one minute,
	// under the 56 warn, so the subject reads healthy and the suppression is
	// never exercised at all. CI caught exactly that.
	seedSensorSeries(ctx, t, s, host, sensorID, now, 4, 70)

	if err := s.FoldSamples(ctx); err != nil {
		t.Fatalf("FoldSamples: %v", err)
	}
	scan, err := s.ScanConditions(ctx, now, nil, hubUp)
	if err != nil {
		t.Fatalf("ScanConditions: %v", err)
	}

	key := conditions.Key{
		HostID: host, Kind: conditions.KindTemperature, Subject: "drivetemp/temp1/sda",
	}
	if _, bad := scan.Bad[key]; bad {
		t.Error("a one-minute excursion was raised")
	}
	if scan.Seen[key] {
		t.Error("a brief excursion was filed as healthy, which counts as a miss " +
			"against any open condition on this subject")
	}
	if !scan.Unjudged[key] {
		t.Error("a brief excursion was neither raised nor unjudged")
	}
}

// A busy NVMe whose own normal is 65 C must not be raised against a ceiling
// picked for spinning disks.
func TestIntegrationABusyNVMeIsNotRaisedAgainstItsOwnNormal(t *testing.T) {
	ctx, s := condCtx(t)
	host := newHost(ctx, t, s, "ewma-nvme")
	now := time.Now().UTC().Truncate(time.Minute)
	seedHostCurrent(ctx, t, s, host, now)

	high, crit := 80.0, 85.0
	sensorID := seedSensorLimits(ctx, t, s, host, "nvme", "Composite", "nvme0n1", &high, &crit)
	seedSensorSeries(ctx, t, s, host, sensorID, now, 3*24*60, 65)

	if err := s.FoldSamples(ctx); err != nil {
		t.Fatalf("FoldSamples: %v", err)
	}
	scan, err := s.ScanConditions(ctx, now, nil, hubUp)
	if err != nil {
		t.Fatalf("ScanConditions: %v", err)
	}

	key := conditions.Key{
		HostID: host, Kind: conditions.KindTemperature, Subject: "nvme/Composite/nvme0n1",
	}
	if _, bad := scan.Bad[key]; bad {
		t.Error("an NVMe sitting at its own normal 65 C was raised")
	}
	if !scan.Seen[key] {
		t.Error("a watched, healthy sensor was not recorded as seen")
	}
}

// seedCoreSeries writes n per-core samples for two cores, one scrape apart
// ENDING at `end`. Core 0 reads busy(i) for the i-th sample, core 1 a quarter
// of it, so the hottest core decides.
func seedCoreSeries(ctx context.Context, t *testing.T, s *store.Store,
	host int32, end time.Time, n int, busy func(i int) float64) {
	t.Helper()
	rows := make([][]any, 0, 2*n)
	for i := range n {
		ts := end.Add(-time.Duration(n-1-i) * conditions.ScrapeInterval)
		rows = append(rows, []any{host, ts, int32(0), busy(i)}, []any{host, ts, int32(1), busy(i) / 4})
	}
	if _, err := s.Pool().CopyFrom(ctx,
		[]string{"cpu_core_samples"},
		[]string{"host_id", "ts", "core", "busy"},
		pgx.CopyFromRows(rows)); err != nil {
		t.Fatalf("cpu_core_samples: %v", err)
	}
}

// seedCPUTotalSeries writes n host samples carrying only cpu_total, one scrape
// apart ENDING at `end`: an agent that sends no per-core rows.
func seedCPUTotalSeries(ctx context.Context, t *testing.T, s *store.Store,
	host int32, end time.Time, n int, total float64) {
	t.Helper()
	rows := make([][]any, 0, n)
	for i := range n {
		ts := end.Add(-time.Duration(n-1-i) * conditions.ScrapeInterval)
		rows = append(rows, []any{host, ts, total})
	}
	if _, err := s.Pool().CopyFrom(ctx,
		[]string{"host_samples"},
		[]string{"host_id", "ts", "cpu_total"},
		pgx.CopyFromRows(rows)); err != nil {
		t.Fatalf("host_samples: %v", err)
	}
}

// flatBusy is a core series at one percentage throughout.
func flatBusy(pct float64) func(int) float64 { return func(int) float64 { return pct } }

// spike is a sensor that idled at 30 C for three days and has read `temp` for
// the last `minutes`, with what the host's CPU reported over those minutes.
type spike struct {
	chip    string
	temp    float64
	minutes int
	// cores is core 0's busy percentage for the i-th spike minute; nil for an
	// agent that sends no per-core rows.
	cores func(i int) float64
	// cpuTotal is host_samples.cpu_total over the spike; negative for none.
	cpuTotal   float64
	high, crit *float64
}

// run seeds the spike, folds it and scans, and returns the scan, the sensor's
// key and the store for any follow-up reads.
func (sp spike) run(t *testing.T, name string) (conditions.Scan, conditions.Key, *store.Store) {
	t.Helper()
	ctx, s := condCtx(t)
	host := newHost(ctx, t, s, name)
	now := time.Now().UTC().Truncate(time.Minute)
	seedHostCurrent(ctx, t, s, host, now)

	sensorID := seedSensorLimits(ctx, t, s, host, sp.chip, "temp1", "", sp.high, sp.crit)
	start := now.Add(-time.Duration(sp.minutes) * time.Minute)
	seedSensorSeries(ctx, t, s, host, sensorID, start, 3*24*60, 30)
	seedSensorSeries(ctx, t, s, host, sensorID, now, sp.minutes, sp.temp)
	if sp.cores != nil {
		seedCoreSeries(ctx, t, s, host, now, sp.minutes, sp.cores)
	}
	if sp.cpuTotal >= 0 {
		seedCPUTotalSeries(ctx, t, s, host, now, sp.minutes, sp.cpuTotal)
	}

	if err := s.FoldSamples(ctx); err != nil {
		t.Fatalf("FoldSamples: %v", err)
	}
	scan, err := s.ScanConditions(ctx, now, nil, hubUp)
	if err != nil {
		t.Fatalf("ScanConditions: %v", err)
	}
	return scan, conditions.Key{
		HostID: host, Kind: conditions.KindTemperature, Subject: sp.chip + "/temp1",
	}, s
}

func limits(high, crit float64) (*float64, *float64) { return &high, &crit }

// THE BUG: a host idling at 30 C that runs a job at 57 C was raised as
// "above normal" every time. Under load the package answers to its own limits,
// and the job does not reach the baseline.
func TestIntegrationABusyCPUSpikeIsNotRaised(t *testing.T) {
	high, crit := limits(100, 100)
	scan, key, s := spike{chip: conditions.ChipCoreTemp, temp: 57, minutes: 15,
		cores: flatBusy(95), cpuTotal: -1, high: high, crit: crit}.run(t, "busy-cpu")

	if f, bad := scan.Bad[key]; bad {
		t.Fatalf("a 57 C job on a 100 C package was raised: %+v", f.Detail)
	}
	if !scan.Seen[key] {
		t.Errorf("a busy package inside its limits was not judged healthy; unjudged=%v",
			scan.Unjudged[key])
	}
	slow, fast, _, ok := ewmaRow(context.Background(), t, s, key.HostID, key.Kind, key.Subject)
	if !ok || slow > 30.1 || fast < 55 {
		t.Errorf("slow=%v fast=%v: the job must move fast and leave the normal at 30", slow, fast)
	}
}

// The same spike on idle cores is heat with no work behind it: raised.
func TestIntegrationAnIdleCPUSpikeIsRaised(t *testing.T) {
	high, crit := limits(100, 100)
	scan, key, _ := spike{chip: conditions.ChipCoreTemp, temp: 57, minutes: 15,
		cores: flatBusy(5), cpuTotal: -1, high: high, crit: crit}.run(t, "idle-cpu")

	f, bad := scan.Bad[key]
	if !bad {
		t.Fatalf("57 C on idle cores that normally sit at 30 was not raised; unjudged=%v seen=%v",
			scan.Unjudged[key], scan.Seen[key])
	}
	if _, busy := f.Detail["busy"]; busy {
		t.Error("an idle finding carries busy")
	}
}

// Past the chip's own tempN_max under load is still raised, as a warning.
func TestIntegrationABusyCPUPastItsLimitIsRaised(t *testing.T) {
	high, crit := limits(80, 100)
	scan, key, _ := spike{chip: conditions.ChipCoreTemp, temp: 85, minutes: 15,
		cores: flatBusy(95), cpuTotal: -1, high: high, crit: crit}.run(t, "busy-cpu-hot")

	f, bad := scan.Bad[key]
	if !bad {
		t.Fatalf("85 C past an 80 C limit under load was not raised; unjudged=%v seen=%v",
			scan.Unjudged[key], scan.Seen[key])
	}
	if f.Severity != conditions.SeverityWarning {
		t.Errorf("severity = %q, want warning", f.Severity)
	}
	if f.Detail["busy"] != true {
		t.Errorf("detail busy = %v, want true", f.Detail["busy"])
	}
	if f.Detail["source"] != conditions.SourceDevice {
		t.Errorf("detail source = %v, want %q", f.Detail["source"], conditions.SourceDevice)
	}
}

// An agent without per-core rows is judged on cpu_total instead.
func TestIntegrationBusyFallsBackToCPUTotalWithoutCoreRows(t *testing.T) {
	high, crit := limits(100, 100)
	scan, key, _ := spike{chip: conditions.ChipCoreTemp, temp: 57, minutes: 15,
		cpuTotal: 95, high: high, crit: crit}.run(t, "busy-cpu-total")

	if f, bad := scan.Bad[key]; bad {
		t.Fatalf("a 57 C job at 95%% cpu_total was raised: %+v", f.Detail)
	}
	if !scan.Seen[key] {
		t.Errorf("not judged; unjudged=%v", scan.Unjudged[key])
	}
}

// cpu_total is only the fallback: a host that sends per-core rows is judged on
// them, even where its cpu_total would say busy.
func TestIntegrationCoreRowsOutrankCPUTotal(t *testing.T) {
	high, crit := limits(100, 100)
	scan, key, _ := spike{chip: conditions.ChipCoreTemp, temp: 57, minutes: 15,
		cores: flatBusy(5), cpuTotal: 95, high: high, crit: crit}.run(t, "busy-cores-win")

	if _, bad := scan.Bad[key]; !bad {
		t.Fatalf("idle cores with a busy cpu_total were taken as busy; unjudged=%v seen=%v",
			scan.Unjudged[key], scan.Seen[key])
	}
}

// The last busy sample is looked for no further back than BusyTail: a package
// still at 57 C forty minutes after its cores went quiet is the dead fan.
func TestIntegrationAHotPackageLongAfterItsJobIsRaised(t *testing.T) {
	high, crit := limits(100, 100)
	const minutes = 45
	busyFor := minutes - 40
	scan, key, _ := spike{chip: conditions.ChipCoreTemp, temp: 57, minutes: minutes,
		cores: func(i int) float64 {
			if i < busyFor {
				return 95
			}
			return 5
		}, cpuTotal: -1, high: high, crit: crit}.run(t, "busy-cpu-long-ago")

	f, bad := scan.Bad[key]
	if !bad {
		t.Fatalf("57 C forty minutes after the job was not raised; unjudged=%v seen=%v",
			scan.Unjudged[key], scan.Seen[key])
	}
	if _, busy := f.Detail["busy"]; busy {
		t.Error("a finding past the tail carries busy")
	}
}

// Only the CPU is gated: a board sensor's spike on a busy host is raised
// against its band as before.
func TestIntegrationABoardSensorIgnoresLoad(t *testing.T) {
	high, crit := limits(100, 100)
	scan, key, _ := spike{chip: "nct6775", temp: 57, minutes: 15,
		cores: flatBusy(95), cpuTotal: -1, high: high, crit: crit}.run(t, "busy-board")

	f, bad := scan.Bad[key]
	if !bad {
		t.Fatalf("a board sensor's spike on a busy host was not raised; unjudged=%v seen=%v",
			scan.Unjudged[key], scan.Seen[key])
	}
	if _, busy := f.Detail["busy"]; busy {
		t.Error("a board finding carries busy")
	}
}

// loadSpike is a host with `threads` hardware threads (0: unknown) whose load5
// idled at 0.5 on 3 % CPU for eight days, then climbed toward `load` the way
// the kernel's 5-minute average does, on `cpu` percent, for the last hour --
// long enough that the CPU window (LoadExplainWindow) lies inside the climb,
// load5 has all but reached `load` and LoadOpenFor has passed. steal is cpu_steal over the
// climb, a share of the same jiffies as cpu.
type loadSpike struct {
	load    float64
	cpu     float64
	steal   float64
	threads int
}

// seedHostLoadSeries writes n host samples one scrape apart ENDING at `end`,
// with load5 at load(i), cpu_total at cpu and cpu_steal at steal.
func seedHostLoadSeries(ctx context.Context, t *testing.T, s *store.Store,
	host int32, end time.Time, n int, load func(i int) float64, cpu, steal float64) {
	t.Helper()
	rows := make([][]any, 0, n)
	for i := range n {
		ts := end.Add(-time.Duration(n-1-i) * conditions.ScrapeInterval)
		rows = append(rows, []any{host, ts, int32(300), load(i), cpu, steal})
	}
	if _, err := s.Pool().CopyFrom(ctx,
		[]string{"host_samples"},
		[]string{"host_id", "ts", "processes_total", "load5", "cpu_total", "cpu_steal"},
		pgx.CopyFromRows(rows)); err != nil {
		t.Fatalf("host_samples: %v", err)
	}
}

// run seeds the spike, folds it, backdates the state as a host watched for a
// month would have it (the fold reads a week back at most, and load wants more
// than a week of watching), and scans.
func (sp loadSpike) run(t *testing.T, name string) (conditions.Scan, conditions.Key) {
	t.Helper()
	ctx, s := condCtx(t)
	host := newHost(ctx, t, s, name)
	now := time.Now().UTC().Truncate(time.Minute)
	seedHostCurrent(ctx, t, s, host, now)
	if sp.threads > 0 {
		if _, err := s.Pool().Exec(ctx,
			`UPDATE hosts SET threads = $2 WHERE id = $1`, host, sp.threads); err != nil {
			t.Fatalf("set threads: %v", err)
		}
	}

	const minutes = 60
	const idle = 0.5
	seedHostLoadSeries(ctx, t, s, host, now.Add(-minutes*time.Minute), 8*24*60,
		func(int) float64 { return idle }, 3, 0)
	seedHostLoadSeries(ctx, t, s, host, now, minutes, func(i int) float64 {
		return sp.load + (idle-sp.load)*math.Exp(-float64(i+1)/5)
	}, sp.cpu, sp.steal)

	if err := s.FoldSamples(ctx); err != nil {
		t.Fatalf("FoldSamples: %v", err)
	}
	if _, err := s.Pool().Exec(ctx,
		`UPDATE metric_ewma SET first_ts = first_ts - interval '30 days'
		  WHERE host_id = $1 AND kind = $2`, host, conditions.KindLoad); err != nil {
		t.Fatalf("backdate ewma: %v", err)
	}
	scan, err := s.ScanConditions(ctx, now, nil, hubUp)
	if err != nil {
		t.Fatalf("ScanConditions: %v", err)
	}
	return scan, conditions.Key{HostID: host, Kind: conditions.KindLoad}
}

// 7 of 16 threads busy explains a load of 7: a job, nothing left to judge.
func TestIntegrationALoadTheCPUExplainsIsNotRaised(t *testing.T) {
	scan, key := loadSpike{load: 7, cpu: 7.0 / 16 * 100, threads: 16}.run(t, "explained-load")

	if f, bad := scan.Bad[key]; bad {
		t.Fatalf("a load of 7 on 7 busy threads was raised: %+v", f.Detail)
	}
	if !scan.Seen[key] {
		t.Errorf("not judged; unjudged=%v", scan.Unjudged[key])
	}
}

// About one core in use does not explain a load of 20 on 16 threads: threads
// waiting on a hung mount, raised on the 19 the CPU leaves unexplained.
func TestIntegrationALoadTheCPUCannotExplainIsRaised(t *testing.T) {
	scan, key := loadSpike{load: 20, cpu: 6, threads: 16}.run(t, "unexplained-load")

	f, bad := scan.Bad[key]
	if !bad {
		t.Fatalf("a load of 20 on one busy core was not raised; unjudged=%v seen=%v",
			scan.Unjudged[key], scan.Seen[key])
	}
	load, _ := f.Detail["load"].(float64)
	explained, _ := f.Detail["explained"].(float64)
	value, _ := f.Detail["value"].(float64)
	if math.Abs(load-20) > 0.1 {
		t.Errorf("detail load = %v, want about 20", f.Detail["load"])
	}
	if math.Abs(explained-1) > 0.1 {
		t.Errorf("detail explained = %v, want about 1", f.Detail["explained"])
	}
	if math.Abs(value-19) > 0.2 {
		t.Errorf("detail value = %v, want about 19", f.Detail["value"])
	}
	if _, busy := f.Detail["busy"]; busy {
		t.Error("a load finding carries busy")
	}
}

// With no thread count nothing explains the load: raw load5 is judged against
// its band, as before, and the detail carries no load or explained.
func TestIntegrationALoadWithoutAThreadCountIsJudgedRaw(t *testing.T) {
	scan, key := loadSpike{load: 20, cpu: 95}.run(t, "raw-load")

	f, bad := scan.Bad[key]
	if !bad {
		t.Fatalf("a load of 20 against a normal of 0.5 was not raised; unjudged=%v seen=%v",
			scan.Unjudged[key], scan.Seen[key])
	}
	if value, _ := f.Detail["value"].(float64); math.Abs(value-20) > 0.1 {
		t.Errorf("detail value = %v, want the raw load5 of about 20", f.Detail["value"])
	}
	for _, k := range []string{"load", "explained", "busy"} {
		if _, ok := f.Detail[k]; ok {
			t.Errorf("detail carries %s = %v for a host with no thread count", k, f.Detail[k])
		}
	}
}

// Steal is CPU the hypervisor gave elsewhere: a task waiting for it is
// waiting, not running. 100 % cpu_total with half of it stolen explains 2 of
// 4 threads, and the other 6 of a load of 8 are judged.
func TestIntegrationStolenCPUDoesNotExplainLoad(t *testing.T) {
	scan, key := loadSpike{load: 8, cpu: 100, steal: 50, threads: 4}.run(t, "stolen-load")

	f, bad := scan.Bad[key]
	if !bad {
		t.Fatalf("a load of 8 on half-stolen CPUs was not raised; unjudged=%v seen=%v",
			scan.Unjudged[key], scan.Seen[key])
	}
	if explained, _ := f.Detail["explained"].(float64); math.Abs(explained-2) > 0.1 {
		t.Errorf("detail explained = %v, want about 2", f.Detail["explained"])
	}
	if value, _ := f.Detail["value"].(float64); math.Abs(value-6) > 0.2 {
		t.Errorf("detail value = %v, want about 6 unexplained", f.Detail["value"])
	}
}

// The same waiting load on two hosts: more than one task per thread on the
// small one, less on the large one. The line follows the host's own threads.
func TestIntegrationTheLoadLineFollowsTheThreads(t *testing.T) {
	t.Run("small", func(t *testing.T) {
		scan, key := loadSpike{load: 6, cpu: 1, threads: 4}.run(t, "small")
		f, bad := scan.Bad[key]
		if !bad {
			t.Fatalf("6 waiting on 4 threads was not raised; unjudged=%v seen=%v",
				scan.Unjudged[key], scan.Seen[key])
		}
		if f.Severity != conditions.SeverityWarning {
			t.Errorf("severity = %q, want warning", f.Severity)
		}
		if crit, ok := f.Detail["crit"]; ok {
			t.Errorf("detail carries crit = %v, a line load never acts on", crit)
		}
	})
	t.Run("large", func(t *testing.T) {
		scan, key := loadSpike{load: 6, cpu: 1, threads: 16}.run(t, "large")
		if f, bad := scan.Bad[key]; bad || !scan.Seen[key] {
			t.Errorf("6 waiting on 16 threads: bad=%v (%v), want judged and fine", bad, f.Detail)
		}
	})
}

// A host with a thread count whose newest reading has no CPU sample in the
// window -- the first scrape after an agent start -- is neither folded nor
// judged on raw load5: a raw 7 among unexplained readings near 0 would open a
// condition and teach the bucket. The fold still moves past it.
func TestIntegrationALoadWithNoCPUSideIsSkipped(t *testing.T) {
	ctx, s := condCtx(t)
	host := newHost(ctx, t, s, "no-cpu-load")
	now := time.Now().UTC().Truncate(time.Minute)
	seedHostCurrent(ctx, t, s, host, now)
	if _, err := s.Pool().Exec(ctx,
		`UPDATE hosts SET threads = 16 WHERE id = $1`, host); err != nil {
		t.Fatalf("set threads: %v", err)
	}

	// A week idle, ending an hour ago: the last CPU sample lies outside the
	// newest reading's window.
	seedHostLoadSeries(ctx, t, s, host, now.Add(-time.Hour), 8*24*60,
		func(int) float64 { return 0.5 }, 3, 0)
	if err := s.FoldSamples(ctx); err != nil {
		t.Fatalf("FoldSamples: %v", err)
	}
	if _, err := s.Pool().Exec(ctx,
		`UPDATE metric_ewma SET first_ts = first_ts - interval '30 days'
		  WHERE host_id = $1 AND kind = $2`, host, conditions.KindLoad); err != nil {
		t.Fatalf("backdate ewma: %v", err)
	}
	_, before, _, ok := ewmaRow(ctx, t, s, host, conditions.KindLoad, "")
	if !ok {
		t.Fatal("precondition failed: the idle week left no load state")
	}

	seedHostSeries(ctx, t, s, host, now, 1, 300, 7)
	if err := s.FoldSamples(ctx); err != nil {
		t.Fatalf("FoldSamples: %v", err)
	}
	_, after, _, _ := ewmaRow(ctx, t, s, host, conditions.KindLoad, "")
	if after != before {
		t.Errorf("fast moved from %v to %v on a reading with no CPU side", before, after)
	}
	var updated time.Time
	if err := s.Pool().QueryRow(ctx,
		`SELECT updated_ts FROM metric_ewma WHERE host_id = $1 AND kind = $2 AND subject = ''`,
		host, conditions.KindLoad).Scan(&updated); err != nil {
		t.Fatalf("read updated_ts: %v", err)
	}
	if !updated.Equal(now) {
		t.Errorf("updated_ts = %v, want the skipped reading's %v: the fold must move past it",
			updated, now)
	}

	scan, err := s.ScanConditions(ctx, now, nil, hubUp)
	if err != nil {
		t.Fatalf("ScanConditions: %v", err)
	}
	key := conditions.Key{HostID: host, Kind: conditions.KindLoad}
	if f, bad := scan.Bad[key]; bad {
		t.Fatalf("a raw load5 of 7 with no CPU side was raised: %+v", f.Detail)
	}
	if scan.Seen[key] || !scan.Unjudged[key] {
		t.Errorf("seen=%v unjudged=%v, want unjudged only", scan.Seen[key], scan.Unjudged[key])
	}
}
