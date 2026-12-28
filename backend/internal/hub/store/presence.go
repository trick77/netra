package store

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/trick77/netra/internal/hub/conditions"
)

// eventPresence is the `events.type` an intermittent host's going off and
// coming back are logged under. Not in notify.EventTypes, on purpose: it never
// notifies, so there is nothing to mute.
const eventPresence = "presence"

// The states a presence event's detail carries.
const (
	presenceOn  = "on"
	presenceOff = "off"
)

// RecordPresence logs intermittent hosts going off and coming back, as info
// events.
//
// The newest presence event IS the memory of what was last logged: nothing is
// held in the process, so a hub restart writes nothing twice. An `on` is only
// written after an `off`, or flagging a running host would log an arrival that
// did not happen.
func (s *Store) RecordPresence(ctx context.Context, now time.Time) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// The INNER join leaves out a host that has never reported: unprovisioned,
	// not off.
	rows, err := tx.Query(ctx, `
		SELECT h.id, c.received_at, coalesce(p.state, '')
		  FROM hosts h
		  JOIN host_current c ON c.host_id = h.id
		  LEFT JOIN LATERAL (
		       SELECT e.detail ->> 'state' AS state
		         FROM events e
		        WHERE e.host_id = h.id AND e.type = $1 AND e.subject IS NULL
		        ORDER BY e.ts DESC
		        LIMIT 1
		  ) p ON TRUE
		 WHERE h.intermittent AND c.received_at IS NOT NULL
		 ORDER BY h.id`, eventPresence)
	if err != nil {
		return fmt.Errorf("query presence: %w", err)
	}
	type hostPresence struct {
		HostID     int32
		ReceivedAt time.Time
		State      string
	}
	hosts, err := pgx.CollectRows(rows, pgx.RowToStructByPos[hostPresence])
	if err != nil {
		return fmt.Errorf("read presence: %w", err)
	}

	for _, h := range hosts {
		var detail map[string]any
		reporting := conditions.Reporting(&h.ReceivedAt, now)
		switch {
		case !reporting && h.State != presenceOff:
			detail = map[string]any{
				"state":     presenceOff,
				"last_seen": h.ReceivedAt.UTC().Format(time.RFC3339),
			}
		case reporting && h.State == presenceOff:
			detail = map[string]any{"state": presenceOn}
		default:
			continue
		}
		key := conditions.Key{HostID: h.HostID, Kind: eventPresence}
		if err := insertConditionEvent(ctx, tx, key, now, "info", detail); err != nil {
			return fmt.Errorf("presence of host %d: %w", h.HostID, err)
		}
	}
	return tx.Commit(ctx)
}
