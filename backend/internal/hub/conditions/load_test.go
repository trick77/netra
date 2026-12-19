package conditions

import (
	"math"
	"testing"
	"time"
)

func TestExplainedLoadWeighsBySampleAge(t *testing.T) {
	// Two samples, now and one LoadTau ago: weights 1 and 1/e.
	cores, ok := ExplainedLoad([]time.Duration{0, LoadTau}, []float64{100, 0}, 16)
	want := 16 / (1 + math.Exp(-1))
	if !ok || math.Abs(cores-want) > 1e-9 {
		t.Errorf("cores = %v (ok %v), want %v", cores, ok, want)
	}

	// A flat CPU is itself, whatever the ages.
	cores, ok = ExplainedLoad([]time.Duration{0, time.Minute, 7 * time.Minute},
		[]float64{43.75, 43.75, 43.75}, 16)
	if !ok || math.Abs(cores-7) > 1e-9 {
		t.Errorf("flat 43.75 %% on 16 threads = %v (ok %v), want 7", cores, ok)
	}
}

func TestExplainedLoadNeedsThreadsAndASample(t *testing.T) {
	if _, ok := ExplainedLoad(nil, nil, 16); ok {
		t.Error("no sample was ok")
	}
	if _, ok := ExplainedLoad([]time.Duration{0}, []float64{50}, 0); ok {
		t.Error("an unknown thread count was ok")
	}
	if _, ok := ExplainedLoad([]time.Duration{0}, []float64{50}, -1); ok {
		t.Error("a negative thread count was ok")
	}
}

func TestUnexplainedLoadIsNeverNegative(t *testing.T) {
	if got := UnexplainedLoad(20, 1); got != 19 {
		t.Errorf("UnexplainedLoad(20, 1) = %v, want 19", got)
	}
	if got := UnexplainedLoad(3, 5); got != 0 {
		t.Errorf("UnexplainedLoad(3, 5) = %v, want 0", got)
	}
}

// loadSim is one host driven the way the kernel and the agent see it: load5
// updated every 5 s from the runnable plus uninterruptible task count, and
// cpu_total sampled once per scrape (config.ScrapeInterval, 60 s), as busy
// time without iowait. Each scrape goes through ExplainedLoad and
// UnexplainedLoad, the fold (EWMA.Update) and the judge (JudgeDeviation), and
// the evaluator's open and clear rule (clearAfter misses) is applied to the
// result.
type loadSim struct {
	threads int
	rule    FamilyRule
	load    float64
	cpu     []float64
	e       EWMA
	ts      time.Time

	open                    bool
	misses                  int
	opened, cleared, firing int
	maxValue                float64
	severity                string
}

const (
	kernelTick  = 5 * time.Second
	simIdleLoad = 0.3
)

func newLoadSim(t *testing.T, threads int) *loadSim {
	t.Helper()
	s := &loadSim{
		threads: threads,
		rule:    LoadRule(threads),
		// The kernel's load5 already at its idle steady state, so no bucket
		// is seeded on a climb from zero.
		load: simIdleLoad,
		ts:   time.Date(2026, 1, 5, 0, 0, 0, 0, time.UTC),
	}
	// Eight days at idle -- 0.3 tasks' worth of I/O wait, no CPU -- so the
	// span and every hour's bucket are ready, normal 0.3.
	s.run(8*24*60, func(int) (float64, float64) { return 0, simIdleLoad })
	if b := s.e.Bucket(HourOf(s.ts)); !b.Ready() || math.Abs(b.Slow-simIdleLoad) > 0.01 {
		t.Fatalf("warm-up left bucket %+v, want a ready normal of %v", b, simIdleLoad)
	}
	s.open, s.misses, s.opened, s.cleared, s.firing, s.maxValue = false, 0, 0, 0, 0, 0
	return s
}

// run advances `minutes` scrapes; tasks(m) is the runnable and the blocked
// task count during minute m.
func (s *loadSim) run(minutes int, tasks func(m int) (runnable, blocked float64)) {
	decay := math.Exp(-float64(kernelTick) / float64(LoadTau))
	ticks := int(ScrapeInterval / kernelTick)
	for m := range minutes {
		runnable, blocked := tasks(m)
		for range ticks {
			s.load = s.load*decay + (runnable+blocked)*(1-decay)
		}
		s.ts = s.ts.Add(ScrapeInterval)
		s.cpu = append(s.cpu, math.Min(runnable, float64(s.threads))/math.Max(1, float64(s.threads))*100)
		s.scrape()
	}
}

func (s *loadSim) scrape() {
	value := s.load
	var ages []time.Duration
	var cpu []float64
	for i := len(s.cpu) - 1; i >= 0; i-- {
		age := time.Duration(len(s.cpu)-1-i) * ScrapeInterval
		if age >= LoadExplainWindow {
			break
		}
		ages = append(ages, age)
		cpu = append(cpu, s.cpu[i])
	}
	if window := int(LoadExplainWindow / ScrapeInterval); len(s.cpu) > 2*window {
		s.cpu = s.cpu[len(s.cpu)-window:]
	}
	if cores, ok := ExplainedLoad(ages, cpu, s.threads); ok {
		value = UnexplainedLoad(s.load, cores)
	}
	s.maxValue = math.Max(s.maxValue, value)

	s.e = s.e.Update(value, s.ts, s.rule, Limits{}, time.Time{})
	scan := Scan{
		Seen: map[Key]bool{}, Unjudged: map[Key]bool{}, Bad: map[Key]Finding{},
	}
	ts := s.ts
	JudgeDeviation(&scan, cpuKey, DeviationInput{
		Value: &value, ReadingTS: &ts, State: s.e, Rule: s.rule, IsOpen: s.open,
	})
	switch {
	case len(scan.Bad) > 0:
		s.severity = scan.Bad[cpuKey].Severity
		s.firing++
		s.misses = 0
		if !s.open {
			s.open = true
			s.opened++
		}
	case scan.Seen[cpuKey] && s.open:
		s.misses++
		if s.misses >= clearAfter {
			s.open, s.misses = false, 0
			s.cleared++
		}
	}
}

// buildJobs is three weeks of jobs of 7 CPU-bound tasks, one to three hours
// long (drawn once per job), at start times no hour boundary predicts.
// Deterministic (a fixed LCG), so a failure is reproducible.
func buildJobs(days int) []bool {
	running := make([]bool, days*24*60)
	seed := uint32(12345)
	next := func(n int) int {
		seed = seed*1664525 + 1013904223
		return int(seed>>8) % n
	}
	for start := next(6 * 60); start < len(running); start += 4*60 + next(8*60) {
		length := 60 + next(2*60)
		for m := start; m < start+length && m < len(running); m++ {
			running[m] = true
		}
	}
	return running
}

// A build host whose jobs start whenever someone starts one: the CPU explains
// every task of them, through the climb, the plateau and -- the part a square
// wave on load5 would hide -- the minutes after each job ends, while load5 is
// still decaying.
func TestCPUBoundJobsAtArbitraryTimesNeverFire(t *testing.T) {
	s := newLoadSim(t, 16)
	running := buildJobs(21)
	s.run(len(running), func(m int) (float64, float64) {
		if running[m] {
			return 7, simIdleLoad
		}
		return 0, simIdleLoad
	})
	if s.firing != 0 || s.opened != 0 {
		t.Errorf("%d firing minutes, %d opens over three weeks of 7-task jobs on 16 threads",
			s.firing, s.opened)
	}
	warn, _ := s.e.Bucket(HourOf(s.ts)).Band(s.rule.Floor)
	t.Logf("highest unexplained load %.2f against a warn of %.2f", s.maxValue, warn)

	// The same jobs judged on raw load5 fire: the explanation is what keeps
	// them quiet, not the series.
	raw := newLoadSim(t, 0)
	raw.run(len(running), func(m int) (float64, float64) {
		if running[m] {
			return 7, simIdleLoad
		}
		return 0, simIdleLoad
	})
	if raw.opened == 0 {
		t.Error("precondition failed: the jobs fire nothing on raw load5 -- the test no longer binds")
	}
}

// A job filling every thread of a large host leaves no residue when it ends:
// load5's tail past the explain window must not outweigh what the window
// renormalises away.
func TestLargeJobLeavesNoResidueAtItsEnd(t *testing.T) {
	s := newLoadSim(t, 128)
	s.run(3*60, func(int) (float64, float64) { return 128, simIdleLoad })
	s.maxValue = 0
	s.run(2*60, func(int) (float64, float64) { return 0, simIdleLoad })
	if s.firing != 0 || s.opened != 0 {
		t.Errorf("%d firing minutes, %d opens around a 128-task job on 128 threads",
			s.firing, s.opened)
	}
	// The idle host's own 0.3 of I/O wait is unexplained before and after;
	// the residue is what the job adds on top of it.
	if residue := s.maxValue - simIdleLoad; residue >= 0.2 {
		t.Errorf("the job's end left %.3f unexplained over idle, want under 0.2", residue)
	}
}

// More tasks in I/O wait than the host has threads are load no CPU explains,
// and open once they have lasted LoadOpenFor: a warning, however many.
func TestBlockedTasksOpenAfterLoadOpenFor(t *testing.T) {
	s := newLoadSim(t, 16)
	opened := -1
	s.run(60, func(m int) (float64, float64) {
		if s.open && opened < 0 {
			opened = m
		}
		return 1, 60 + simIdleLoad
	})
	if s.opened != 1 {
		t.Fatalf("opened %d times, want once", s.opened)
	}
	if opened <= int(LoadOpenFor/time.Minute) {
		t.Errorf("opened at minute %d, before LoadOpenFor", opened)
	}
	if s.severity != SeverityWarning {
		t.Errorf("severity = %q, want warning: load never goes critical", s.severity)
	}
}

// The alert this rule was changed over: load5 6.4 with 3.8 of it unexplained,
// on a host that idles near 0. Work waiting on the disk, for hours, under one
// task per thread.
func TestWaitingWorkUnderOneTaskPerThreadNeverFires(t *testing.T) {
	s := newLoadSim(t, 8)
	s.run(4*60, func(int) (float64, float64) { return 2.6, 3.8 })
	if s.firing != 0 || s.opened != 0 {
		t.Errorf("%d firing minutes, %d opens with 3.8 waiting on 8 threads", s.firing, s.opened)
	}
	if s.maxValue < 3.5 {
		t.Errorf("precondition failed: only %.1f was left unexplained", s.maxValue)
	}
}

// A short job that queues far more tasks than there are threads is a job.
func TestAnOversubscribedBurstDoesNotOpen(t *testing.T) {
	s := newLoadSim(t, 16)
	for range 10 {
		s.run(15, func(int) (float64, float64) { return 64, 10 })
		s.run(60, func(int) (float64, float64) { return 0, simIdleLoad })
	}
	if s.opened != 0 {
		t.Errorf("15-minute jobs opened %d times", s.opened)
	}
}

// The same blocked tasks with a 7-core job on top: the job is explained, the
// blocked tasks are not, and the condition stays open through the job and its
// end -- no clear and reopen.
func TestBlockedTasksStayOpenThroughAJobOnTop(t *testing.T) {
	s := newLoadSim(t, 16)
	s.run(60, func(int) (float64, float64) { return 1, 19 + simIdleLoad })
	if !s.open {
		t.Fatal("precondition failed: the blocked tasks did not open")
	}
	s.run(120, func(m int) (float64, float64) {
		if m >= 10 && m < 100 {
			return 8, 19 + simIdleLoad
		}
		return 1, 19 + simIdleLoad
	})
	if s.opened != 1 || s.cleared != 0 || !s.open {
		t.Errorf("opened %d, cleared %d, open %v: want one open held through the job",
			s.opened, s.cleared, s.open)
	}
}

// More runnable tasks than threads wait for a CPU, and that wait is load the
// CPU in use cannot explain: 64 tasks on 16 threads open.
func TestOversubscribedCPUOpens(t *testing.T) {
	s := newLoadSim(t, 16)
	s.run(60, func(int) (float64, float64) { return 64, simIdleLoad })
	if s.opened != 1 {
		t.Errorf("64 runnable tasks on 16 threads opened %d times, want once", s.opened)
	}
}

// With no thread count nothing is explained: raw load5 is judged, as before,
// and a 7-task job on a host that idles at 0.3 is raised.
func TestUnknownThreadsJudgeRawLoad(t *testing.T) {
	s := newLoadSim(t, 0)
	s.run(60, func(int) (float64, float64) { return 7, simIdleLoad })
	if s.opened != 1 {
		t.Errorf("a 7-task job judged on raw load5 opened %d times, want once", s.opened)
	}
	if math.Abs(s.maxValue-s.load) > 0.01 {
		t.Errorf("judged %v against a load5 of %v: unknown threads must judge load5 itself",
			s.maxValue, s.load)
	}
}
