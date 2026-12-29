package store

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/trick77/ship/kit/logging"

	netrav1 "github.com/trick77/netra/internal/shared/gen/netra/v1"
)

// deviceKey is how one drive appears in a batch. The name alone will not do: a
// batch replayed after an outage can span a reboot that handed it to another
// drive.
type deviceKey struct{ device, serial, model string }

func deviceKeyOf(r *netrav1.SmartAttribute) deviceKey {
	return deviceKey{device: r.GetDevice(), serial: r.GetSerial(), model: r.GetModel()}
}

// identity is what a drive is known by when its name changes: the serial, or
// the model of one that reports no serial. Empty when it reports neither.
type identity struct{ serial, model string }

func identityOf(serial, model string) identity {
	if serial != "" {
		return identity{serial: serial}
	}
	return identity{model: model}
}

// resolveDeviceIDs stores the drives named in rows and returns their ids.
func (s *Store) resolveDeviceIDs(ctx context.Context, hostID int32, rows []*netrav1.SmartAttribute) (map[deviceKey]int32, error) {
	out := make(map[deviceKey]int32)
	readings, shared := deviceReadings(rows)
	if len(readings) == 0 {
		return out, nil
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("begin devices: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Two batches of one host must not both decide who holds a name. NO KEY,
	// so inserts referencing the host are not held up.
	if _, err := tx.Exec(ctx, `SELECT 1 FROM hosts WHERE id = $1 FOR NO KEY UPDATE`, hostID); err != nil {
		return nil, fmt.Errorf("lock host for devices: %w", err)
	}
	known, err := loadDevices(ctx, tx, hostID)
	if err != nil {
		return nil, err
	}

	for _, r := range readings {
		d := matchDevice(known, r, shared[identityOf(r.GetSerial(), r.GetModel())])
		stored, err := storeDevice(ctx, tx, hostID, known, d, r)
		if err != nil {
			// A key the hub can never store: see resolveOne.
			if poisonRow(err) {
				slog.Warn("dropped a dimension row Postgres refused to store",
					"dimension", "device", "key", r.GetDevice(), logging.Err(err))
				continue
			}
			return nil, fmt.Errorf("resolve device %s: %w", r.GetDevice(), err)
		}
		if d == nil {
			known = append(known, stored)
		}
		out[deviceKeyOf(r)] = stored.ID
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("commit devices: %w", err)
	}
	return out, nil
}

// deviceReadings returns the newest row per drive, oldest first, so that the
// last to claim a name is the one that has it now. shared holds the identities
// that several names reported at one ts: two paths to one disk, an enclosure
// giving all its disks the same number, two of a model without serials. Such
// an identity tells nothing apart.
func deviceReadings(rows []*netrav1.SmartAttribute) (readings []*netrav1.SmartAttribute, shared map[identity]bool) {
	type scrape struct {
		id identity
		ts int64
	}
	newest := make(map[deviceKey]int, len(rows))
	names := map[scrape]string{}
	shared = map[identity]bool{}
	for _, r := range rows {
		if r.GetDevice() == "" {
			continue
		}
		at := scrape{identityOf(r.GetSerial(), r.GetModel()), r.GetTsMs()}
		if name, ok := names[at]; ok && name != r.GetDevice() {
			shared[at.id] = true
		}
		names[at] = r.GetDevice()
		i, ok := newest[deviceKeyOf(r)]
		switch {
		case !ok:
			newest[deviceKeyOf(r)] = len(readings)
			readings = append(readings, r)
		case r.GetTsMs() > readings[i].GetTsMs():
			readings[i] = r
		}
	}
	slices.SortStableFunc(readings, func(a, b *netrav1.SmartAttribute) int {
		return tsOf(a.GetTsMs()).Compare(tsOf(b.GetTsMs()))
	})
	return readings, shared
}

func loadDevices(ctx context.Context, tx pgx.Tx, hostID int32) ([]*knownDevice, error) {
	rows, err := tx.Query(ctx, `
		SELECT id, coalesce(device, ''), coalesce(model, ''), coalesce(serial, ''), last_seen
		  FROM devices WHERE host_id = $1`, hostID)
	if err != nil {
		return nil, fmt.Errorf("query devices: %w", err)
	}
	known, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*knownDevice, error) {
		d := &knownDevice{}
		err := row.Scan(&d.ID, &d.Device, &d.Model, &d.Serial, &d.LastSeen)
		return d, err
	})
	if err != nil {
		return nil, fmt.Errorf("read devices: %w", err)
	}
	return known, nil
}

// matchDevice finds the drive a reading is from, nil for one not seen before.
func matchDevice(known []*knownDevice, r *netrav1.SmartAttribute, shared bool) *knownDevice {
	id := identityOf(r.GetSerial(), r.GetModel())
	holder := deviceNamed(known, r.GetDevice())
	if holder != nil && holder.Serial != "" && holder.Serial == id.serial {
		return holder
	}
	moved := movedDevice(known, id, tsOf(r.GetTsMs()), shared)
	if moved != nil && id.serial != "" {
		return moved
	}
	// Without a serial on one side the name comes first, unless the models show
	// that it changed hands.
	if holder != nil && (holder.Serial == "" || id.serial == "") &&
		(holder.Model == "" || r.GetModel() == "" || holder.Model == r.GetModel()) {
		return holder
	}
	return moved
}

// movedDevice finds the drive id was last seen as, under another name or none.
// Not one that has a name and was read at ts too, or whose identity is shared:
// that is a second drive, not the same one renamed.
func movedDevice(known []*knownDevice, id identity, ts time.Time, shared bool) *knownDevice {
	if id == (identity{}) {
		return nil
	}
	var newest *knownDevice
	for _, d := range known {
		if identityOf(d.Serial, d.Model) != id ||
			(d.Device != "" && (shared || d.LastSeen.Equal(ts))) {
			continue
		}
		if newest == nil || d.LastSeen.After(newest.LastSeen) {
			newest = d
		}
	}
	return newest
}

func deviceNamed(known []*knownDevice, name string) *knownDevice {
	for _, d := range known {
		if d.Device == name {
			return d
		}
	}
	return nil
}

// storeDevice writes what r says about d, a new drive if nil, and gives it the
// name r read it under. known is only touched once the database has accepted
// it all: a refused drive must leave the others as they are.
//
// last_seen is the reading's own ts, never now(): the agent replays readings
// taken hours ago, and the Drives table shows this column to say how old they
// are. A replay older than what is stored changes nothing: it must not walk
// last_seen back towards the prune, nor bring back a name from before a boot.
func storeDevice(ctx context.Context, tx pgx.Tx, hostID int32, known []*knownDevice,
	d *knownDevice, r *netrav1.SmartAttribute,
) (*knownDevice, error) {
	ts := tsOf(r.GetTsMs())
	if d != nil && ts.Before(d.LastSeen) {
		return d, nil
	}

	// A holder read later than r has the name now, and this drive has none.
	name := r.GetDevice()
	holder := deviceNamed(known, name)
	if holder == d {
		holder = nil
	}
	if holder != nil && holder.LastSeen.After(ts) {
		name, holder = "", nil
	}

	// NULL when the reading has no size, so a capacity already known stays.
	var size *int64
	if r.SizeBytes != nil {
		v := int64(r.GetSizeBytes()) //nolint:gosec // a drive capacity in bytes reported by the agent; bigint is the storage bound and no real device approaches 2^63
		size = &v
	}

	// A savepoint: a refused statement would otherwise abort the whole
	// transaction, the other drives with it.
	sp, err := tx.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("savepoint: %w", err)
	}
	defer func() { _ = sp.Rollback(ctx) }()

	if holder != nil {
		if _, err := sp.Exec(ctx, `UPDATE devices SET device = NULL WHERE id = $1`, holder.ID); err != nil {
			return nil, fmt.Errorf("release name: %w", err)
		}
	}
	stored := &knownDevice{}
	const returning = ` RETURNING id, coalesce(device, ''), coalesce(model, ''), coalesce(serial, ''), last_seen`
	var row pgx.Row
	if d == nil {
		row = sp.QueryRow(ctx, `
			INSERT INTO devices (host_id, device, model, serial, last_seen, size_bytes)
			VALUES ($1, NULLIF($2, ''), $3, $4, $5, $6)`+returning,
			hostID, name, r.GetModel(), r.GetSerial(), ts, size)
	} else {
		row = sp.QueryRow(ctx, `
			UPDATE devices
			   SET device = NULLIF($2, ''),
			       model = COALESCE(NULLIF($3, ''), model),
			       serial = COALESCE(NULLIF($4, ''), serial),
			       last_seen = $5,
			       size_bytes = COALESCE($6, size_bytes)
			 WHERE id = $1`+returning,
			d.ID, name, r.GetModel(), r.GetSerial(), ts, size)
	}
	if err := row.Scan(&stored.ID, &stored.Device, &stored.Model, &stored.Serial, &stored.LastSeen); err != nil {
		return nil, fmt.Errorf("store: %w", err)
	}
	if err := sp.Commit(ctx); err != nil {
		return nil, fmt.Errorf("release savepoint: %w", err)
	}

	if holder != nil {
		holder.Device = ""
	}
	if d == nil {
		return stored, nil
	}
	*d = *stored
	return d, nil
}
