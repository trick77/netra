package conditions

import (
	"testing"
	"time"
)

func ptr(f float64) *float64 { return &f }

// band is the pair a subject with this normal and this spread is judged against,
// before any hardware limit caps it.
func band(normal, sd, floor float64) (warn, crit float64) {
	return Bucket{Slow: normal, Var: sd * sd}.Band(floor)
}

// THE BUG THIS WHOLE TIER EXISTS FOR. A busy NVMe whose composite temperature
// normally sits at 65 C must not be permanently critical against a ceiling
// picked for spinning disks.
func TestBusyNVMeIsNotCriticalAgainstItsOwnNormal(t *testing.T) {
	rule := RuleFor(KindTemperature, ChipNVMe)
	warn, crit := band(65, 2, rule.Floor)

	bounds := DeviationThresholds(warn, crit, Limits{}, rule.Ceilings)
	if got := DeviationSeverity(65, bounds); got != "" {
		t.Errorf("a drive sitting at its own normal is %q, want healthy", got)
	}
	if bounds.Crit <= 65 {
		t.Errorf("crit = %v, must sit above the drive's normal 65", bounds.Crit)
	}

	// Against the drivetemp ceiling the same drive would be permanently red,
	// which is the regression this pins.
	spinning := RuleFor(KindTemperature, ChipDriveTemp)
	sWarn, sCrit := band(65, 2, spinning.Floor)
	wrong := DeviationThresholds(sWarn, sCrit, Limits{}, spinning.Ceilings)
	if DeviationSeverity(65, wrong) != SeverityCritical {
		t.Fatal("precondition failed: the drivetemp ceiling should red-line a 65 C drive")
	}
}

// The hardware's own limit caps the calibrated one, so a subject whose average
// has crept upward cannot drift past the point the drive calls critical.
func TestDeviceLimitCapsTheBand(t *testing.T) {
	rule := RuleFor(KindTemperature, ChipNVMe)
	warn, crit := band(78, 3, rule.Floor)
	lim := Limits{High: ptr(80), HighCrit: ptr(85)}

	bounds := DeviationThresholds(warn, crit, lim, rule.Ceilings)

	if bounds.Crit != 85 {
		t.Errorf("crit = %v, want the device's 85", bounds.Crit)
	}
	if bounds.Source != SourceDevice {
		t.Errorf("source = %q, want %q", bounds.Source, SourceDevice)
	}
	if got := DeviationSeverity(86, bounds); got != SeverityCritical {
		t.Errorf("86 C against an 85 C device limit = %q, want critical", got)
	}
}

// The early warning survives a generous device limit: a drive that normally
// runs at 44 C is worth noticing well before 80.
func TestTheBandStillWarnsBeneathAGenerousDeviceLimit(t *testing.T) {
	rule := RuleFor(KindTemperature, ChipDriveTemp)
	warn, crit := band(44, 1, rule.Floor)
	lim := Limits{High: ptr(70), HighCrit: ptr(80)}

	bounds := DeviationThresholds(warn, crit, lim, rule.Ceilings)

	if bounds.Warn >= 60 {
		t.Errorf("warn = %v, want the calibrated value well under the 70 C limit", bounds.Warn)
	}
	// The device limit did not bind, so the log must not claim it decided.
	if bounds.Source != SourceBaseline {
		t.Errorf("source = %q, want %q", bounds.Source, SourceBaseline)
	}
	if got := DeviationSeverity(62, bounds); got == "" {
		t.Error("62 C on a drive that normally runs at 44 should be notable")
	}
}

// processes and load have no absolute number that is wrong everywhere, so no
// ceiling may be applied to them.
func TestHostKindsHaveNoCeiling(t *testing.T) {
	for _, kind := range []string{KindProcesses, KindLoad} {
		rule := RuleFor(kind, "")
		if rule.Ceilings.Crit != 0 {
			t.Errorf("%s carries a ceiling %v, want none", kind, rule.Ceilings)
		}

		warn, crit := band(1200, 50, rule.Floor)
		bounds := DeviationThresholds(warn, crit, Limits{}, rule.Ceilings)
		if bounds.Crit <= 1200 {
			t.Errorf("%s: crit %v must exceed the normal 1200", kind, bounds.Crit)
		}
		if bounds.Source != SourceBaseline {
			t.Errorf("%s: source = %q, want %q", kind, bounds.Source, SourceBaseline)
		}
	}
}

// A chip that publishes an equal max and crit -- coretemp does on some parts --
// must still produce two distinguishable severities.
func TestEqualDeviceLimitsKeepWarnUnderCrit(t *testing.T) {
	rule := RuleFor(KindTemperature, "coretemp")
	warn, crit := band(88, 1, rule.Floor)
	lim := Limits{High: ptr(90), HighCrit: ptr(90)}

	bounds := DeviationThresholds(warn, crit, lim, rule.Ceilings)

	if bounds.Crit != 90 {
		t.Fatalf("crit = %v, want the device's 90 -- the test no longer binds", bounds.Crit)
	}
	if bounds.Warn >= bounds.Crit {
		t.Errorf("warn %v must stay under crit %v", bounds.Warn, bounds.Crit)
	}
}

// THE FALLBACK CEILING MUST NOT CAP THE WARNING.
//
// drivetemp registers tempN_max only when the drive reports SCT limits, so a
// healthy 7200 rpm disk that has held 56-58 C all week publishes nothing. A
// fallback that capped warn at 55 would put it permanently at warning for being
// what it has always been.
func TestTheFallbackCeilingDoesNotCapTheWarning(t *testing.T) {
	rule := RuleFor(KindTemperature, ChipDriveTemp)

	warn, crit := band(57, 0.5, rule.Floor)
	bounds := DeviationThresholds(warn, crit, Limits{}, rule.Ceilings)
	if got := DeviationSeverity(57, bounds); got != "" {
		t.Errorf("a drive sitting at its own normal is %q, want healthy", got)
	}

	// The ceiling still does its own job: a drive whose normal is ALREADY past
	// it is critical, which is the case it exists for.
	hWarn, hCrit := band(65, 0.5, rule.Floor)
	hot := DeviationThresholds(hWarn, hCrit, Limits{}, rule.Ceilings)
	if got := DeviationSeverity(65, hot); got != SeverityCritical {
		t.Errorf("a drive past its family ceiling all week is %q, want critical", got)
	}
}

// The source names whichever authority set the CRITICAL threshold, because that
// is the number both renderers print beside the word "limit".
func TestSourceIsBaselineWhenOnlyTheWarnCapCameFromTheDevice(t *testing.T) {
	rule := RuleFor(KindTemperature, ChipNVMe)
	warn, crit := band(68, 1, rule.Floor)
	lim := Limits{High: ptr(70), HighCrit: ptr(85)}

	bounds := DeviationThresholds(warn, crit, lim, rule.Ceilings)

	if bounds.Warn != 70 {
		t.Fatalf("warn = %v, want the device's 70 -- the test no longer binds", bounds.Warn)
	}
	if bounds.Crit == 85 {
		t.Fatalf("crit = 85, want a calibrated value -- the test no longer binds")
	}
	if bounds.Source != SourceBaseline {
		t.Errorf("source = %q, want %q: the device limit did not decide crit",
			bounds.Source, SourceBaseline)
	}
}

// THE FIRST MONDAY, as a property of the rule table.
//
// A netra installed on a Saturday would, with a one-day span, have calibrated
// entirely against a quiet weekend, and Monday morning is then a departure from
// normal on every host at once. The two kinds driven by what people ask of a
// machine wait for a weekly cycle; temperature does not, because a drive has no
// weekday and has the chip's published limit as a second tier.
func TestHostKindsWaitForAWeeklyCycleAndTemperatureDoesNot(t *testing.T) {
	for _, kind := range []string{KindProcesses, KindLoad} {
		if got := RuleFor(kind, "").MinSpan; got != TauSlow {
			t.Errorf("%s span = %v, want %v", kind, got, TauSlow)
		}
	}
	for _, chip := range []string{ChipNVMe, ChipDriveTemp, "coretemp", "k10temp"} {
		got := RuleFor(KindTemperature, chip).MinSpan
		if got != 24*time.Hour {
			t.Errorf("temperature/%s span = %v, want 24h", chip, got)
		}
		if got >= TauSlow {
			t.Errorf("temperature/%s waited for a weekly cycle it has no use for", chip)
		}
	}
}

// A span tolerates gaps completely, which is the whole reason it replaced a
// sample count: the count had to sit under a perfect week's worth of samples or
// a host that ever missed a scrape could never be judged at all.
func TestTheSpanGateIgnoresMissedScrapes(t *testing.T) {
	rule := RuleFor(KindLoad, "")
	start := time.Now().UTC().Add(-8 * 24 * time.Hour)

	// Eight days of history carrying only a handful of readings, which no
	// sample-count gate would ever have passed.
	state := EWMA{}
	for i := range 40 {
		state = state.Update(1.5, start.Add(time.Duration(i)*5*time.Hour), rule, Limits{}, time.Time{})
	}

	if state.Span() < rule.MinSpan {
		t.Fatalf("span = %v, want at least %v", state.Span(), rule.MinSpan)
	}
}

func TestDeviationSeverityBoundaries(t *testing.T) {
	bounds := Bounds{Warn: 50, Crit: 60}

	for _, tc := range []struct {
		value float64
		want  string
	}{
		{49.9, ""},
		{50, SeverityWarning},
		{59.9, SeverityWarning},
		{60, SeverityCritical},
		{61, SeverityCritical},
	} {
		if got := DeviationSeverity(tc.value, bounds); got != tc.want {
			t.Errorf("severity(%v) = %q, want %q", tc.value, got, tc.want)
		}
	}
}

// busyHost is a sensor on `chip` that idles at 30 C, warmed for four days so
// its buckets are ready, with coretemp's limits: max == crit == 100.
func busyHost(t *testing.T, chip string) (EWMA, FamilyRule, Limits, time.Time) {
	t.Helper()
	rule := RuleFor(KindTemperature, chip)
	lim := Limits{High: ptr(100), HighCrit: ptr(100)}
	start := time.Date(2026, 9, 12, 0, 0, 0, 0, time.UTC)
	e := EWMA{}
	const n = 4 * 24 * 60
	for i := range n {
		e = e.Update(30, start.Add(time.Duration(i)*time.Minute), rule, lim, time.Time{})
	}
	return e, rule, lim, start.Add(n * time.Minute)
}

// lastBusyAt is what the store reports for a reading at ts on a host busy up
// to and including busyUntil: the reading's own instant while busy, busyUntil
// for BusyTail after, then nothing.
func lastBusyAt(ts, busyUntil time.Time) time.Time {
	switch {
	case busyUntil.IsZero(), ts.Sub(busyUntil) > BusyTail:
		return time.Time{}
	case ts.Before(busyUntil):
		return ts
	}
	return busyUntil
}

// fold folds `minutes` readings of x one minute apart from `from` on a host
// busy up to busyUntil (zero: never), and returns the state and the last
// reading's timestamp.
func fold(e EWMA, x float64, from time.Time, minutes int,
	rule FamilyRule, lim Limits, busyUntil time.Time) (EWMA, time.Time) {
	ts := from
	for i := range minutes {
		ts = from.Add(time.Duration(i) * time.Minute)
		e = e.Update(x, ts, rule, lim, lastBusyAt(ts, busyUntil))
	}
	return e, ts
}

var cpuKey = Key{HostID: 1, Kind: KindTemperature, Subject: "cpu"}

func judgeOne(e EWMA, x float64, ts time.Time, rule FamilyRule, lim Limits,
	lastBusy time.Time, open bool) Scan {
	scan := Scan{
		Evaluated: map[string]bool{},
		Seen:      map[Key]bool{},
		Unjudged:  map[Key]bool{},
		Bad:       map[Key]Finding{},
		Reporting: map[int32]bool{},
	}
	JudgeDeviation(&scan, cpuKey, DeviationInput{
		Value: &x, ReadingTS: &ts, State: e, Rule: rule, Limits: lim,
		LastBusy: lastBusy, IsOpen: open,
	})
	return scan
}

// Only the CPU's own chips are gated. The board, acpitz and a GPU follow their
// own work; the disks follow their I/O.
func TestOnlyCPUChipsAreLoadGated(t *testing.T) {
	for _, chip := range []string{ChipCoreTemp, ChipK10Temp, ChipZenpower, ChipCPUThermal} {
		if !RuleFor(KindTemperature, chip).LoadGated {
			t.Errorf("%s is not load-gated", chip)
		}
	}
	for _, chip := range []string{"nct6775", "acpitz", "amdgpu", ChipNVMe, ChipDriveTemp} {
		if RuleFor(KindTemperature, chip).LoadGated {
			t.Errorf("%s is load-gated", chip)
		}
	}
	for _, kind := range []string{KindProcesses, KindLoad} {
		if RuleFor(kind, "").LoadGated {
			t.Errorf("%s is load-gated", kind)
		}
	}
}

// The gate itself: the hold is unconditional, the tail lasts while Fast is
// above the idle line, and nothing reaches past BusyTail.
func TestTheGateHoldsThenFollowsTheTail(t *testing.T) {
	rule := RuleFor(KindTemperature, ChipCoreTemp)
	ts := time.Date(2026, 9, 12, 12, 0, 0, 0, time.UTC)
	const warn = 48.0
	cases := []struct {
		name  string
		fast  float64
		since time.Duration
		want  bool
	}{
		{"busy now", 30, 0, true},
		{"inside the hold, cool", 30, BusyHold, true},
		{"8 min after, still hot", 55, 8 * time.Minute, true},
		{"8 min after, back in the band", 35, 8 * time.Minute, false},
		{"at the tail's end, hot", 55, BusyTail, true},
		{"40 min after, hot", 55, 40 * time.Minute, false},
	}
	for _, c := range cases {
		if got := gated(rule, c.fast, warn, ts, ts.Add(-c.since)); got != c.want {
			t.Errorf("%s: gated = %v, want %v", c.name, got, c.want)
		}
	}
	if gated(rule, 55, warn, ts, time.Time{}) {
		t.Error("a host never busy was gated")
	}
	if gated(RuleFor(KindTemperature, "acpitz"), 55, warn, ts, ts) {
		t.Error("an ungated rule was gated")
	}
}

// A busy reading moves Fast and nothing in the hour's bucket.
func TestBusyReadingsLeaveTheBucketUntouched(t *testing.T) {
	e, rule, lim, at := busyHost(t, ChipCoreTemp)
	before := e.Bucket(HourOf(at))

	after, last := fold(e, 57, at, 15, rule, lim, at.Add(time.Hour))

	if got := after.Bucket(HourOf(at)); got != before {
		t.Errorf("bucket moved under load: %+v, was %+v", got, before)
	}
	if after.Fast < 55 {
		t.Errorf("fast = %v, want it tracking the 57 C reading", after.Fast)
	}
	if !after.UpdatedTS.Equal(last) {
		t.Errorf("updated_ts = %v, want %v", after.UpdatedTS, last)
	}
	if !after.ExcursionSince.IsZero() {
		t.Errorf("excursion_since = %v for a spike under the device limit", after.ExcursionSince)
	}

	// An hour never seen is not seeded by a busy reading either.
	empty := EWMA{}.Update(57, at, rule, lim, at)
	if empty.Bucket(HourOf(at)).Seeded() {
		t.Error("a busy first reading seeded its hour")
	}
	if !empty.Seeded() || empty.Fast != 57 {
		t.Errorf("state = %+v, want the subject seeded at 57", empty)
	}
}

// THE BUG: a host idling at 30 C that runs a job at 57 C is doing its job.
func TestABusySpikeBelowTheDeviceLimitIsNotRaised(t *testing.T) {
	e, rule, lim, at := busyHost(t, ChipCoreTemp)
	e, last := fold(e, 57, at, 15, rule, lim, at.Add(time.Hour))

	scan := judgeOne(e, 57, last, rule, lim, last, false)
	if f, bad := scan.Bad[cpuKey]; bad {
		t.Fatalf("a 57 C job on a 100 C chip was raised: %+v", f)
	}
	if !scan.Seen[cpuKey] {
		t.Error("a busy reading inside the device limits was not judged healthy")
	}
}

// The same spike at idle is the fault the band exists for: a dead fan.
func TestAnIdleRiseAboveTheBandStillOpens(t *testing.T) {
	e, rule, lim, at := busyHost(t, ChipCoreTemp)
	e, last := fold(e, 57, at, 15, rule, lim, time.Time{})

	f, bad := judgeOne(e, 57, last, rule, lim, time.Time{}, false).Bad[cpuKey]
	if !bad {
		t.Fatal("57 C on an idle host that normally sits at 30 was not raised")
	}
	if _, busy := f.Detail["busy"]; busy {
		t.Error("an idle finding carries busy")
	}
	if _, ok := f.Detail["normal"]; !ok {
		t.Error("an idle finding lost its normal")
	}
}

// Above the chip's own tempN_max under load is a warning, said as the device's.
func TestABusySpikeAboveTheDeviceLimitWarns(t *testing.T) {
	e, rule, _, at := busyHost(t, ChipCoreTemp)
	lim := Limits{High: ptr(80), HighCrit: ptr(100)}
	e, last := fold(e, 85, at, 15, rule, lim, at.Add(time.Hour))

	f, bad := judgeOne(e, 85, last, rule, lim, last, false).Bad[cpuKey]
	if !bad {
		t.Fatal("85 C past an 80 C device limit under load was not raised")
	}
	if f.Severity != SeverityWarning {
		t.Errorf("severity = %q, want warning", f.Severity)
	}
	if f.Detail["busy"] != true {
		t.Errorf("detail busy = %v, want true", f.Detail["busy"])
	}
	if f.Detail["warn"] != 80.0 || f.Detail["crit"] != 100.0 {
		t.Errorf("detail warn/crit = %v/%v, want the device's 80/100", f.Detail["warn"], f.Detail["crit"])
	}
	if f.Detail["source"] != SourceDevice {
		t.Errorf("source = %v, want %q", f.Detail["source"], SourceDevice)
	}
}

// A chip with no limits under load has only the family ceiling, and only as
// a critical.
func TestABusyChipWithoutLimitsHasOnlyTheCeiling(t *testing.T) {
	rule := RuleFor(KindTemperature, ChipK10Temp)
	b := BusyThresholds(Limits{}, rule.Ceilings)
	if b.Crit != 95 || b.Warn != b.Crit {
		t.Fatalf("bounds = %+v, want crit 95 and no separate warning", b)
	}
	if b.Source != SourceBaseline {
		t.Errorf("source = %q, the ceiling is not the device's", b.Source)
	}
	if got := DeviationSeverity(94.9, b); got != "" {
		t.Errorf("94.9 C = %q, want nothing below the ceiling", got)
	}
	if got := DeviationSeverity(95, b); got != SeverityCritical {
		t.Errorf("95 C = %q, want critical", got)
	}

	e, _, _, at := busyHost(t, ChipK10Temp)
	busyUntil := at.Add(time.Hour)
	e, last := fold(e, 90, at, 15, rule, Limits{}, busyUntil)
	if _, bad := judgeOne(e, 90, last, rule, Limits{}, last, false).Bad[cpuKey]; bad {
		t.Error("90 C under load on a chip with no limits was raised below the ceiling")
	}
	e, last = fold(e, 97, last.Add(time.Minute), 15, rule, Limits{}, busyUntil)
	f, bad := judgeOne(e, 97, last, rule, Limits{}, last, false).Bad[cpuKey]
	if !bad || f.Severity != SeverityCritical {
		t.Errorf("97 C under load = %+v (bad %v), want critical at the ceiling", f, bad)
	}
}

// coretemp publishes max == crit; the warning must stay reachable.
func TestBusyEqualDeviceLimitsKeepWarnUnderCrit(t *testing.T) {
	b := BusyThresholds(Limits{High: ptr(100), HighCrit: ptr(100)}, Ceilings{Crit: 95})
	if b.Crit != 100 || b.Warn >= b.Crit {
		t.Errorf("bounds = %+v, want crit 100 and a warning below it", b)
	}
}

// Board, acpitz and disk sensors ignore load, in the fold and the judgement.
func TestNonCPUChipsIgnoreLoad(t *testing.T) {
	lim := Limits{High: ptr(80), HighCrit: ptr(85)}
	start := time.Date(2026, 9, 12, 0, 0, 0, 0, time.UTC)
	for _, chip := range []string{"nct6775", "acpitz", ChipNVMe} {
		rule := RuleFor(KindTemperature, chip)
		idle, busy := EWMA{}, EWMA{}
		for i := range 4 * 24 * 60 {
			ts := start.Add(time.Duration(i) * time.Minute)
			x := 40.0
			if i > 4*24*60-20 {
				x = 60
			}
			idle = idle.Update(x, ts, rule, lim, time.Time{})
			busy = busy.Update(x, ts, rule, lim, ts)
		}
		if idle != busy {
			t.Errorf("%s: load changed the state:\n idle %+v\n busy %+v", chip, idle, busy)
			continue
		}

		ts := idle.UpdatedTS
		fa, badA := judgeOne(idle, 60, ts, rule, lim, time.Time{}, false).Bad[cpuKey]
		fb, badB := judgeOne(idle, 60, ts, rule, lim, ts, false).Bad[cpuKey]
		if !badA || !badB || fa.Severity != fb.Severity {
			t.Errorf("%s: idle %v/%q, busy %v/%q: want the same finding either way",
				chip, badA, fa.Severity, badB, fb.Severity)
		}
		if _, ok := fb.Detail["busy"]; ok {
			t.Errorf("%s: finding carries busy", chip)
		}
	}
}

// A host busy every time it is read never fills a bucket, and must still be
// raised past the chip's own critical limit -- with no "normal" to print.
func TestAnAlwaysBusyHostIsRaisedPastItsDeviceLimit(t *testing.T) {
	rule := RuleFor(KindTemperature, ChipCoreTemp)
	lim := Limits{High: ptr(90), HighCrit: ptr(100)}
	start := time.Date(2026, 9, 12, 0, 0, 0, 0, time.UTC)
	busyUntil := start.Add(10 * 24 * time.Hour)
	e, last := fold(EWMA{}, 70, start, 2*24*60, rule, lim, busyUntil)
	for h := range Buckets {
		if e.Bucket(h).Seeded() {
			t.Fatalf("hour %d was seeded by busy readings", h)
		}
	}
	e, last = fold(e, 105, last.Add(time.Minute), 15, rule, lim, busyUntil)

	f, bad := judgeOne(e, 105, last, rule, lim, last, false).Bad[cpuKey]
	if !bad {
		t.Fatal("105 C past a 100 C limit on an always-busy host was not raised")
	}
	if f.Severity != SeverityCritical {
		t.Errorf("severity = %q, want critical", f.Severity)
	}
	if _, ok := f.Detail["normal"]; ok {
		t.Errorf("detail normal = %v for an hour with no band", f.Detail["normal"])
	}

	// And inside its limits it is judged healthy, not left unjudged forever.
	e, last = fold(e, 70, last.Add(time.Minute), 30, rule, lim, busyUntil)
	if scan := judgeOne(e, 70, last, rule, lim, last, false); !scan.Seen[cpuKey] {
		t.Error("an always-busy host inside its limits was not judged")
	}
}

// A dead fan found at idle stays open through a job: the busy readings inside
// the chip's limits neither close the condition nor restart its clock.
func TestAnOpenIdleFaultStaysOpenThroughAJob(t *testing.T) {
	e, rule, lim, at := busyHost(t, ChipCoreTemp)
	e, last := fold(e, 57, at, 30, rule, lim, time.Time{})
	since := e.ExcursionSince
	if since.IsZero() {
		t.Fatal("precondition failed: the idle fault stamped no excursion")
	}

	jobStart := last.Add(time.Minute)
	e, last = fold(e, 60, jobStart, 10, rule, lim, jobStart.Add(time.Hour))
	if !e.ExcursionSince.Equal(since) {
		t.Errorf("excursion_since = %v through a job, want it kept at %v", e.ExcursionSince, since)
	}

	scan := judgeOne(e, 60, last, rule, lim, last, true)
	if _, bad := scan.Bad[cpuKey]; bad {
		t.Error("a busy reading inside the limits was raised")
	}
	if scan.Seen[cpuKey] || !scan.Unjudged[cpuKey] {
		t.Errorf("seen=%v unjudged=%v: an open fault must be left alone by a job",
			scan.Seen[cpuKey], scan.Unjudged[cpuKey])
	}

	// Not open, the same reading is simply healthy.
	if scan := judgeOne(e, 60, last, rule, lim, last, false); !scan.Seen[cpuKey] {
		t.Error("a busy reading inside the limits on a subject with nothing open was not seen")
	}
}

// The cooling tail: a heat-soaked package eight minutes after the job, still
// above the idle line, is gated and not raised.
func TestAHotTailAfterAJobIsNotRaised(t *testing.T) {
	e, rule, lim, at := busyHost(t, ChipCoreTemp)
	busyUntil := at.Add(29 * time.Minute)
	e, last := fold(e, 57, at, 30, rule, lim, busyUntil)
	e, last = fold(e, 55, last.Add(time.Minute), 8, rule, lim, busyUntil)
	if got := last.Sub(busyUntil); got != 8*time.Minute {
		t.Fatalf("precondition failed: last reading %v after the job, want 8m", got)
	}

	if !e.ExcursionSince.IsZero() {
		t.Errorf("excursion_since = %v: the tail opened an excursion", e.ExcursionSince)
	}
	scan := judgeOne(e, 55, last, rule, lim, busyUntil, false)
	if f, bad := scan.Bad[cpuKey]; bad {
		t.Errorf("the cooling tail was raised: %+v", f.Detail)
	}
	if !scan.Seen[cpuKey] {
		t.Error("the cooling tail was not judged")
	}
}

// Back inside the band eight minutes after the job, the gate lets go and the
// reading is learned again.
func TestACooledTailIsJudgedAtIdle(t *testing.T) {
	e, rule, lim, at := busyHost(t, ChipCoreTemp)
	busyUntil := at.Add(14 * time.Minute)
	e, last := fold(e, 57, at, 15, rule, lim, busyUntil)
	e, last = fold(e, 30, last.Add(time.Minute), 7, rule, lim, busyUntil)

	before := e.Bucket(HourOf(last))
	ts := last.Add(time.Minute)
	if ts.Sub(busyUntil) != 8*time.Minute {
		t.Fatalf("precondition failed: reading %v after the job, want 8m", ts.Sub(busyUntil))
	}
	after := e.Update(30, ts, rule, lim, busyUntil)
	if after.Bucket(HourOf(ts)).Weight <= before.Weight {
		t.Error("a reading back inside the band after the hold was not learned")
	}
	scan := judgeOne(after, 30, ts, rule, lim, busyUntil, false)
	if !scan.Seen[cpuKey] {
		t.Error("a cooled host was not judged healthy")
	}
}

// Forty minutes after the job the tail is over: a host still hot at idle is
// the dead fan, and it is raised.
func TestAHotHostLongAfterAJobIsRaised(t *testing.T) {
	e, rule, lim, at := busyHost(t, ChipCoreTemp)
	busyUntil := at.Add(14 * time.Minute)
	e, last := fold(e, 57, at, 15, rule, lim, busyUntil)
	e, last = fold(e, 57, last.Add(time.Minute), 40, rule, lim, busyUntil)
	if got := last.Sub(busyUntil); got != 40*time.Minute {
		t.Fatalf("precondition failed: last reading %v after the job, want 40m", got)
	}

	lb := lastBusyAt(last, busyUntil)
	if !lb.IsZero() {
		t.Fatalf("precondition failed: last busy %v reported past the tail", lb)
	}
	f, bad := judgeOne(e, 57, last, rule, lim, lb, false).Bad[cpuKey]
	if !bad {
		t.Fatal("a host still at 57 C forty minutes after its job was not raised")
	}
	if _, busy := f.Detail["busy"]; busy {
		t.Error("an idle finding carries busy")
	}
}
