package conditions

import (
	"math"
	"time"
)

// The load condition judges the part of load5 that CPU in use does not
// explain, not load5 itself.
//
// Linux load counts runnable plus uninterruptible tasks. CPU-bound work raises
// the load and the CPU in use alike, so a build on 7 of 16 threads adds 7 to
// both and nothing to their difference. What is left is what waits: tasks in
// I/O wait (a hung mount, a scrub), or more runnable tasks than threads.
// cpu_total counts iowait as idle, so I/O wait never explains itself away.
// Steal is taken off it: on a VM a task waiting for a CPU the hypervisor gave
// elsewhere is waiting, not running.
//
// The CPU side takes the same 5-minute kernel as load5. Raw cpu_total drops the
// moment a job ends while load5 decays over minutes; subtracting one from the
// other would spike at the end of every job.
//
// threads is the agent's runtime.NumCPU(), which follows the agent's own CPU
// affinity, while cpu_total is a share of every CPU: an agent pinned to fewer
// CPUs than the host has under-counts the explained cores.

// LoadTau is the kernel's load5 time constant.
const LoadTau = 5 * time.Minute

// LoadExplainWindow is how far back the CPU samples for one load reading
// reach: eight LoadTau, past which the cut-off tail weighs 0.03 %. The window
// is renormalised over what it holds while load5 keeps its whole tail, so a
// shorter one leaves a residue after a large job ends: at four LoadTau the
// tail's 1.8 % of a 128-task job is 2.3 unexplained, past a warn of 1.5.
const LoadExplainWindow = 8 * LoadTau

// LoadOpenFor is how long the unexplained load must last before it is raised.
//
// Work waits: a compiler, a backup or a database queues on the disk and starts
// more tasks than there are threads, for minutes, at any hour, and is fine.
// Three minutes raised every such job. Half an hour of it is a host that cannot
// keep up.
const LoadOpenFor = 30 * time.Minute

// LoadRule is the load rule for a host with this many hardware threads, 0 for
// unknown.
//
// The line is never below one waiting task per thread. The learned band alone
// warned at 1.5 over the normal of a quiet host, whether it had 2 threads or
// 128.
//
// That leaves a dead mount with a handful of tasks on it under the line, and
// deliberately: hanging is not a matter of how many, and KindStuckTasks raises
// it from the first one. For the same reason load never goes critical: how
// far past the line it is says how much work there is, not that anything broke.
func LoadRule(threads int) FamilyRule {
	rule := RuleFor(KindLoad, "")
	rule.MinWarn = float64(max(threads, 0))
	return rule
}

// ExplainedLoad is the cores' worth of CPU in use over the last few minutes,
// smoothed like load5: the mean of cpuTotal[i] / 100 x threads weighted by
// exp(-ages[i] / LoadTau), where ages[i] is how long before the reading sample
// i was taken. ok is false with no thread count or no sample.
func ExplainedLoad(ages []time.Duration, cpuTotal []float64, threads int) (cores float64, ok bool) {
	if threads <= 0 {
		return 0, false
	}
	var sum, weights float64
	for i := 0; i < len(ages) && i < len(cpuTotal); i++ {
		w := math.Exp(-float64(ages[i]) / float64(LoadTau))
		sum += w * cpuTotal[i] / 100 * float64(threads)
		weights += w
	}
	if weights == 0 {
		return 0, false
	}
	return sum / weights, true
}

// UnexplainedLoad is the part of load5 that CPU in use does not account for,
// never below zero.
func UnexplainedLoad(load5, cores float64) float64 {
	return math.Max(0, load5-cores)
}
