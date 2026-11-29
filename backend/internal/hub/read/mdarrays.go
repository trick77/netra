package read

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// MdStaleAfter is how long an array's snapshot is taken as current: five
// scrapes, the window the load condition's md_sync uses too
// (conditions.CurrentWindow).
const MdStaleAfter = 5 * time.Minute

// mdSyncCols is an md_syncs row as scanMdSync reads it, behind alias s.
const mdSyncCols = `s.name, s.action, s.started_at, s.ended_at, s.done, s.total,
       s.completed, s.mismatch_cnt, s.active_s`

func scanMdSync(row pgx.Row, out *MdSync) error {
	var done, total *int64
	if err := row.Scan(&out.Name, &out.Action, &out.StartedAt, &out.EndedAt,
		&done, &total, &out.Completed, &out.MismatchCnt, &out.ActiveS); err != nil {
		return err
	}
	out.Progress, _, _ = syncFigures(done, total, nil)
	return nil
}

// Arrays lists a host's md arrays, by name. Empty for a host without any, or
// whose agent predates the snapshot.
func (s *Service) Arrays(ctx context.Context, hostID int32) ([]MdArray, error) {
	if err := s.hostExists(ctx, hostID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `
		SELECT a.name, a.level, a.raid_disks, a.degraded, a.state, a.sync_action,
		       a.sync_done, a.sync_total, a.sync_speed_kib, a.mismatch_cnt, a.members, a.ts,
		       s.name IS NOT NULL, `+mdSyncCols+`
		  FROM md_arrays a
		  LEFT JOIN LATERAL (
		        SELECT * FROM md_syncs
		         WHERE host_id = a.host_id AND name = a.name
		         ORDER BY started_at DESC LIMIT 1) s ON true
		 WHERE a.host_id = $1
		 ORDER BY a.name`, hostID)
	if err != nil {
		return nil, fmt.Errorf("query md arrays: %w", err)
	}
	defer rows.Close()

	out := []MdArray{}
	for rows.Next() {
		var a MdArray
		var done, total, speedKiB *int64
		var members []byte
		var hasSync bool
		var sName, sAction *string
		var sStarted *time.Time
		var ls MdSync
		var sDone, sTotal, sActive *int64
		if err := rows.Scan(&a.Name, &a.Level, &a.RaidDisks, &a.Degraded, &a.State,
			&a.SyncAction, &done, &total, &speedKiB, &a.MismatchCnt, &members, &a.Ts,
			&hasSync, &sName, &sAction, &sStarted, &ls.EndedAt, &sDone, &sTotal,
			&ls.Completed, &ls.MismatchCnt, &sActive); err != nil {
			return nil, fmt.Errorf("scan md array: %w", err)
		}
		if err := json.Unmarshal(members, &a.Members); err != nil {
			return nil, fmt.Errorf("md array %s members: %w", a.Name, err)
		}
		if a.Members == nil {
			a.Members = []MdMember{}
		}
		a.Progress, a.SpeedBps, a.EtaS = syncFigures(done, total, speedKiB)
		a.Stale = time.Since(a.Ts) > MdStaleAfter
		if hasSync {
			ls.Name, ls.Action, ls.StartedAt, ls.ActiveS = *sName, *sAction, *sStarted, *sActive
			ls.Progress, _, _ = syncFigures(sDone, sTotal, nil)
			a.LastSync = &ls
		}
		out = append(out, a)
	}
	return out, rowsErr(rows.Err(), "md arrays")
}

// ArraySyncs lists a host's md syncs that overlap [from, to], and for each
// array the last finished check or repair before from: the mismatch count
// the window opens on, so a chart of it does not start empty. By array, then
// start. A zero to means now.
func (s *Service) ArraySyncs(ctx context.Context, hostID int32, from, to time.Time) ([]MdSync, error) {
	if err := s.hostExists(ctx, hostID); err != nil {
		return nil, err
	}
	if to.IsZero() {
		to = time.Now()
	}
	rows, err := s.pool.Query(ctx, `
		SELECT `+mdSyncCols+` FROM md_syncs s
		 WHERE s.host_id = $1 AND s.started_at <= $3
		   AND (s.ended_at IS NULL OR s.ended_at >= $2)
		UNION ALL
		SELECT `+mdSyncCols+` FROM (
		       SELECT DISTINCT ON (name) * FROM md_syncs
		        WHERE host_id = $1 AND ended_at < $2 AND completed
		          AND action IN ('check', 'repair')
		        ORDER BY name, ended_at DESC) s
		 ORDER BY 1, 3`, hostID, from, to)
	if err != nil {
		return nil, fmt.Errorf("query md syncs: %w", err)
	}
	defer rows.Close()
	out := []MdSync{}
	for rows.Next() {
		var m MdSync
		if err := scanMdSync(rows, &m); err != nil {
			return nil, fmt.Errorf("scan md sync: %w", err)
		}
		out = append(out, m)
	}
	return out, rowsErr(rows.Err(), "md syncs")
}

// syncFigures turns md's sectors and KiB/s into a fraction, bytes per second
// and seconds left. Each is nil when its inputs are: no sync, or the kernel
// not saying.
func syncFigures(done, total, speedKiB *int64) (progress *float64, speedBps, etaS *int64) {
	if done != nil && total != nil && *total > 0 {
		p := min(float64(*done)/float64(*total), 1)
		progress = &p
	}
	if speedKiB != nil {
		b := *speedKiB * 1024
		speedBps = &b
	}
	if done != nil && total != nil && speedBps != nil && *speedBps > 0 && *total >= *done {
		e := (*total - *done) * 512 / *speedBps
		etaS = &e
	}
	return progress, speedBps, etaS
}
