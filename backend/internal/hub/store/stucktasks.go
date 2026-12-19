package store

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"time"

	"github.com/trick77/netra/internal/hub/conditions"
	netrav1 "github.com/trick77/netra/internal/shared/gen/netra/v1"
)

// stuckTaskNamed is how many of a host's stuck tasks its condition names, the
// longest stuck first: where to start looking, as with failed units.
const stuckTaskNamed = 3

// stuckTasksForgottenAfter is how long a host may report without saying anything
// about stuck tasks before an open condition is given up. Well past the few
// minutes a restarted agent stays quiet; beyond it the agent has lost the
// ability to look -- rolled back, or recreated without the host's PID
// namespace -- and nothing would ever close the condition.
const stuckTasksForgottenAfter = time.Hour

// stuckTaskNames is the first few tasks as "nfsd (pid 812)". Threads of one
// process that share a name are named once.
func stuckTaskNames(tasks []stuckTaskJSON) []string {
	names := make([]string, 0, stuckTaskNamed)
	for _, t := range tasks {
		name := fmt.Sprintf("%s (pid %d)", t.Name, t.PID)
		if !slices.Contains(names, name) {
			names = append(names, name)
		}
		if len(names) == stuckTaskNamed {
			break
		}
	}
	return names
}

// stuckTaskJSON is one element of stuck_tasks.tasks.
type stuckTaskJSON struct {
	PID  uint32 `json:"pid"`
	TID  uint32 `json:"tid"`
	Name string `json:"name"`
}

// ApplyStuckTasks replaces what a host last said about its hanging threads.
// A snapshot older than the stored one -- a replayed batch -- changes nothing.
func (s *Store) ApplyStuckTasks(ctx context.Context, hostID int32, snap *netrav1.StuckTaskSnapshot) error {
	ts := tsOf(snap.GetTsMs())
	tasks := make([]stuckTaskJSON, 0, len(snap.GetTasks()))
	var since *time.Time
	for _, t := range snap.GetTasks() {
		tasks = append(tasks, stuckTaskJSON{PID: t.GetPid(), TID: t.GetTid(), Name: t.GetName()})
		if at := tsOf(t.GetSinceMs()); since == nil || at.Before(*since) {
			since = &at
		}
	}
	raw, err := json.Marshal(tasks)
	if err != nil {
		return fmt.Errorf("marshal stuck tasks: %w", err)
	}
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO stuck_tasks (host_id, ts, count, since, tasks)
		VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (host_id) DO UPDATE
		   SET ts = EXCLUDED.ts, count = EXCLUDED.count,
		       since = EXCLUDED.since, tasks = EXCLUDED.tasks
		 WHERE stuck_tasks.ts <= EXCLUDED.ts`,
		hostID, ts, int32(snap.GetCount()), since, raw); err != nil { //nolint:gosec // a thread count, far below int32
		return fmt.Errorf("upsert stuck tasks: %w", err)
	}
	return nil
}

// scanStuckTasks raises the stuck-tasks condition, one subject per host: a dead
// mount hangs whatever touches it, and that is one thing to go and look at.
//
// A host with no row, or none as recent as the rest of what it reports, is
// unjudged: an agent too old to say, or one that restarted and has not watched
// long enough. Neither may close an open condition, until
// stuckTasksForgottenAfter.
func (s *Store) scanStuckTasks(ctx context.Context, scan *conditions.Scan) error {
	rows, err := s.pool.Query(ctx, `
		SELECT hc.host_id, hc.last_seen, st.ts, st.count, st.since, st.tasks
		  FROM host_current hc
		  LEFT JOIN stuck_tasks st ON st.host_id = hc.host_id
		 WHERE hc.last_seen IS NOT NULL`)
	if err != nil {
		return fmt.Errorf("query stuck tasks: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var hostID int32
		var lastSeen time.Time
		var ts, since *time.Time
		var count *int32
		var raw []byte
		if err := rows.Scan(&hostID, &lastSeen, &ts, &count, &since, &raw); err != nil {
			return fmt.Errorf("scan stuck tasks: %w", err)
		}
		key := conditions.Key{HostID: hostID, Kind: conditions.KindStuckTasks}
		// Both on the agent's clock, so its being wrong does not matter.
		if ts == nil || lastSeen.Sub(*ts) > conditions.StaleAfter {
			if ts == nil || lastSeen.Sub(*ts) <= stuckTasksForgottenAfter {
				scan.Unjudged[key] = true
			}
			continue
		}
		scan.Seen[key] = true
		if deref(count) == 0 {
			continue
		}
		var tasks []stuckTaskJSON
		if err := json.Unmarshal(raw, &tasks); err != nil {
			return fmt.Errorf("stuck tasks of host %d: %w", hostID, err)
		}
		f := conditions.Finding{
			Key: key,
			// A warning: some drivers park a thread in D for good, and that
			// looks the same from here.
			Severity: conditions.SeverityWarning,
			Detail:   map[string]any{"count": *count, "tasks": stuckTaskNames(tasks)},
			OpenedTS: *ts,
		}
		if since != nil {
			f.OpenedTS = *since
		}
		scan.Bad[key] = f
	}
	return rows.Err()
}
