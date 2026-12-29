package conditions

// ArrayRebuilding is whether an md array with this sync_action is putting a
// missing member back. Only recover does: a resync, repair, reshape or check on
// a degraded array leaves it as degraded as before. The agent's mdraid
// collector rates its events by a wider set.
func ArrayRebuilding(syncAction string) bool { return syncAction == "recover" }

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
