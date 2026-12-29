package conditions

// rebuildActions are the md sync_action values that mean the kernel is putting
// a missing member back. The agent's mdraid collector rates its events by the
// same set (agent/collector/mdraid.go); array_test.go holds the two equal.
var rebuildActions = map[string]bool{
	"recover": true,
	"resync":  true,
	"repair":  true,
}

// ArrayRebuilding is whether an md array with this sync_action is putting a
// missing member back. A check is not: it reads, and restores nothing.
func ArrayRebuilding(syncAction string) bool { return rebuildActions[syncAction] }

// ArraySeverity rates an md array by its missing members, "" for a whole one.
//
// Critical when nothing is rebuilding it: no help is coming, and the next
// failure can be data loss. A rebuild under way is a warning, and one that ends
// with the array still degraded rises to critical.
//
// array_state is not asked: the kernel calls a raid1 with one disk left
// "clean", which is about consistency and not about how many disks are there.
func ArraySeverity(degraded int, syncAction string) string {
	switch {
	case degraded <= 0:
		return ""
	case ArrayRebuilding(syncAction):
		return SeverityWarning
	default:
		return SeverityCritical
	}
}
