package store

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	netrav1 "github.com/trick77/netra/internal/shared/gen/netra/v1"
)

// mdMemberJSON is one element of md_arrays.members.
type mdMemberJSON struct {
	Device string  `json:"device"`
	State  string  `json:"state"`
	Slot   *uint32 `json:"slot,omitempty"`
}

// ApplyMdSnapshot replaces a host's md_arrays rows with the arrays in snap.
//
// A whole set, like the systemd snapshot: an array missing from it is gone and
// its row is deleted, and an empty snapshot deletes them all. Both the delete
// and the upsert are guarded on ts, so a snapshot that arrives after a newer
// one -- a replayed batch -- changes nothing.
func (s *Store) ApplyMdSnapshot(ctx context.Context, hostID int32, snap *netrav1.MdSnapshot) error {
	ts := tsOf(snap.GetTsMs())
	names := make([]string, 0, len(snap.GetArrays()))
	for _, a := range snap.GetArrays() {
		if a.GetName() != "" {
			names = append(names, a.GetName())
		}
	}

	batch := &pgx.Batch{}
	batch.Queue(`
		DELETE FROM md_arrays
		 WHERE host_id = $1 AND ts <= $2 AND NOT (name = ANY($3))`,
		hostID, ts, names)

	const upsert = `
		INSERT INTO md_arrays (host_id, name, ts, level, raid_disks, degraded,
		                       state, sync_action, sync_done, sync_total,
		                       sync_speed_kib, mismatch_cnt, members)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
		ON CONFLICT (host_id, name) DO UPDATE
		   SET ts             = EXCLUDED.ts,
		       level          = EXCLUDED.level,
		       raid_disks     = EXCLUDED.raid_disks,
		       degraded       = EXCLUDED.degraded,
		       state          = EXCLUDED.state,
		       sync_action    = EXCLUDED.sync_action,
		       sync_done      = EXCLUDED.sync_done,
		       sync_total     = EXCLUDED.sync_total,
		       sync_speed_kib = EXCLUDED.sync_speed_kib,
		       mismatch_cnt   = EXCLUDED.mismatch_cnt,
		       members        = EXCLUDED.members
		 WHERE md_arrays.ts <= EXCLUDED.ts`

	for _, a := range snap.GetArrays() {
		if a.GetName() == "" {
			continue
		}
		members := make([]mdMemberJSON, 0, len(a.GetMembers()))
		for _, m := range a.GetMembers() {
			members = append(members, mdMemberJSON{Device: m.GetDevice(), State: m.GetState(), Slot: m.Slot})
		}
		raw, err := json.Marshal(members)
		if err != nil {
			return fmt.Errorf("md array %s members: %w", a.GetName(), err)
		}
		batch.Queue(upsert, hostID, a.GetName(), ts, a.GetLevel(),
			int32(a.GetRaidDisks()), int32(a.GetDegraded()), //nolint:gosec // device counts, far below int32
			a.GetState(), a.GetSyncAction(),
			int64OrNil(a.SyncDoneSectors), int64OrNil(a.SyncTotalSectors),
			int64OrNil(a.SyncSpeedKibs), int64OrNil(a.MismatchCnt), raw)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin md snapshot: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// The row guards alone would let an older snapshot INSERT an array a
	// newer one already removed -- there is no row left to compare against.
	// So the whole snapshot is judged against the newest the host has stored,
	// under a row lock on the host so two batches cannot interleave. A host
	// whose rows were all deleted by an empty snapshot has nothing to compare
	// with, and the agent never sends an older snapshot after a newer one (it
	// keeps only the newest, until acked), so that gap stays theoretical.
	if _, err := tx.Exec(ctx, `SELECT 1 FROM hosts WHERE id = $1 FOR UPDATE`, hostID); err != nil {
		return fmt.Errorf("lock host for md snapshot: %w", err)
	}
	var stale bool
	if err := tx.QueryRow(ctx,
		`SELECT coalesce(max(ts) > $2, false) FROM md_arrays WHERE host_id = $1`,
		hostID, ts).Scan(&stale); err != nil {
		return fmt.Errorf("compare md snapshot: %w", err)
	}
	if stale {
		return nil
	}
	// Before the upsert, so a replayed snapshot (stale, returned above)
	// never reaches the history either.
	if err := applyMdSyncs(ctx, tx, hostID, ts, snap); err != nil {
		return err
	}
	if err := tx.SendBatch(ctx, batch).Close(); err != nil {
		return fmt.Errorf("apply md snapshot: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit md snapshot: %w", err)
	}
	return nil
}

// mdSyncing is whether md is working on the array: the words
// deviationscan.go and the UI's syncing() leave out are "", idle and frozen.
func mdSyncing(action string) bool {
	return action != "" && action != "idle" && action != "frozen"
}

// mdSyncFinishSlack is how close to the end a sync's last reading may be and
// still count as finished. The scrape before md goes idle can be a minute
// short of the end; a check stopped by hand is hours short.
const mdSyncFinishSlack = 180 // seconds

// applyMdSyncs keeps md_syncs in step with snap: a sync seen for the first
// time opens a row, one still running updates its reading, and one gone
// (idle, another action, or the array itself gone) is closed with the
// mismatch count the kernel left behind.
func applyMdSyncs(ctx context.Context, tx pgx.Tx, hostID int32, ts time.Time, snap *netrav1.MdSnapshot) error {
	rows, err := tx.Query(ctx,
		`SELECT name, action FROM md_syncs WHERE host_id = $1 AND ended_at IS NULL`, hostID)
	if err != nil {
		return fmt.Errorf("query open md syncs: %w", err)
	}
	open := map[string]string{}
	for rows.Next() {
		var name, action string
		if err := rows.Scan(&name, &action); err != nil {
			rows.Close()
			return fmt.Errorf("scan open md sync: %w", err)
		}
		open[name] = action
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return fmt.Errorf("open md syncs: %w", err)
	}

	// completed: the last reading was within reach of the end, by sectors, or
	// by time at the speed it was going -- the slack plus however long before
	// the end that reading was, so snapshots lost to an outage near the end
	// do not turn a finished check into a stopped one.
	//
	// mismatch_cnt adds the slices before this one ($4 NULL: none to add).
	const closeSync = `
		UPDATE md_syncs
		   SET ended_at = $3,
		       active_s = active_s + greatest(extract(epoch FROM $3 - resumed_at), 0)::bigint,
		       mismatch_cnt = carried + $4::bigint,
		       completed = coalesce(total > 0 AND (done * 1000 >= total * 999
		                   OR (speed_kib > 0 AND (total - done) * 512 <=
		                       speed_kib * 1024 * (extract(epoch FROM $3 - read_at) + $5))), false)
		 WHERE host_id = $1 AND name = $2 AND ended_at IS NULL`
	// A check or repair starting where the array's newest sync, an unfinished
	// one of the same kind, stopped is that sync resumed from sync_min:
	// reopen it, carrying the slices' count. Anything else opens a new row.
	const openSync = `
		WITH prev AS (
		     SELECT started_at FROM md_syncs
		      WHERE host_id = $1 AND name = $2
		      ORDER BY started_at DESC LIMIT 1),
		resumed AS (
		     UPDATE md_syncs m
		        SET ended_at = NULL, completed = NULL, resumed_at = $4, read_at = $4,
		            carried = coalesce(m.mismatch_cnt, m.carried), mismatch_cnt = NULL,
		            done = $5, total = $6, speed_kib = $7
		       FROM prev
		      WHERE m.host_id = $1 AND m.name = $2 AND m.started_at = prev.started_at
		        AND m.action = $3 AND $3 IN ('check', 'repair')
		        AND m.completed = false AND m.done > 0 AND m.done <= $5::bigint
		     RETURNING 1)
		INSERT INTO md_syncs (host_id, name, action, started_at, resumed_at, read_at, done, total, speed_kib)
		SELECT $1, $2, $3, $4, $4, $4, $5, $6, $7
		 WHERE NOT EXISTS (SELECT 1 FROM resumed)
		ON CONFLICT DO NOTHING`
	const stepSync = `
		UPDATE md_syncs
		   SET done = coalesce($3, done), total = coalesce($4, total),
		       speed_kib = coalesce($5, speed_kib), read_at = $6
		 WHERE host_id = $1 AND name = $2 AND ended_at IS NULL`

	batch := &pgx.Batch{}
	seen := map[string]bool{}
	for _, a := range snap.GetArrays() {
		name := a.GetName()
		if name == "" {
			continue
		}
		seen[name] = true
		action := a.GetSyncAction()
		running := mdSyncing(action)
		was, isOpen := open[name]
		done, total, speed := int64OrNil(a.SyncDoneSectors), int64OrNil(a.SyncTotalSectors), int64OrNil(a.SyncSpeedKibs)
		switch {
		case isOpen && running && was == action:
			batch.Queue(stepSync, hostID, name, done, total, speed, ts)
		case running:
			if isOpen {
				batch.Queue(closeSync, hostID, name, ts, nil, mdSyncFinishSlack)
			}
			batch.Queue(openSync, hostID, name, action, ts, done, total, speed)
		case isOpen:
			// Idle or frozen now. Only a check or a repair counts
			// mismatches: after a rebuild the kernel still shows the last
			// check's figure, which is not this sync's. A check frozen half
			// way has counted its slice, which a resume carries on from.
			var mismatch *int64
			if was == "check" || was == "repair" {
				mismatch = int64OrNil(a.MismatchCnt)
			}
			batch.Queue(closeSync, hostID, name, ts, mismatch, mdSyncFinishSlack)
		}
	}
	for name := range open {
		if !seen[name] {
			batch.Queue(closeSync, hostID, name, ts, nil, mdSyncFinishSlack)
		}
	}
	if batch.Len() == 0 {
		return nil
	}
	if err := tx.SendBatch(ctx, batch).Close(); err != nil {
		return fmt.Errorf("apply md syncs: %w", err)
	}
	return nil
}
