package store

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// extensionLockTimeout bounds each lock wait of ALTER EXTENSION, so a stuck
// session cannot hold the hub's start forever.
const extensionLockTimeout = "60s"

// updateExtension brings the database's TimescaleDB to the version the image
// ships.
//
// A new image only replaces the files: the database keeps loading the library
// of the version recorded in its catalog until ALTER EXTENSION runs. An old
// library under a newer Postgres is what broke every policy job at once with
// `cannot drop portal "" while it is being set up` (timescaledb#11038), days
// after the image with the fix was in place.
//
// Not a migration: it has to run after every image bump, not once.
func (s *Store) updateExtension(ctx context.Context) error {
	if from, _, err := outdatedExtension(ctx, s.pool); err != nil || from == "" {
		return err
	}

	// The migration lock, so two replicas starting on a new image do not both
	// run the ALTER. Taken only now: a start with nothing to update should not
	// wait here and then again in migrateFS.
	// Closing the session is what releases it.
	guard, err := pgx.ConnectConfig(ctx, s.pool.Config().ConnConfig)
	if err != nil {
		return fmt.Errorf("connect to lock the timescaledb update: %w", err)
	}
	defer func() { _ = guard.Close(context.WithoutCancel(ctx)) }()
	// On every outcome: an ALTER that reported an error may still have
	// committed, and the pool's connections hold the old library.
	defer s.pool.Reset()

	lockCtx, cancel := context.WithTimeout(ctx, migrateLockTimeout)
	defer cancel()
	if _, err := guard.Exec(lockCtx, `SELECT pg_advisory_lock($1)`, migrateLockID); err != nil {
		return fmt.Errorf("lock the timescaledb update: %w", err)
	}

	// Again, under the lock: another replica may have done it meanwhile. On a
	// new connection, since a session with the old library dies on the first
	// statement after that.
	s.pool.Reset()
	from, to, err := outdatedExtension(ctx, s.pool)
	if err != nil || from == "" {
		return err
	}

	// Its own connection, with the ALTER as the very first statement:
	// TimescaleDB refuses the update in a session that has already loaded the
	// old library, and any statement loads it. Hence lock_timeout as a startup
	// parameter rather than a SET, and no ValidateConnect: pgx runs a SHOW
	// there when the DSN has target_session_attrs.
	cfg := s.pool.Config().ConnConfig
	cfg.RuntimeParams["lock_timeout"] = extensionLockTimeout
	cfg.ValidateConnect = nil
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		return fmt.Errorf("connect to update timescaledb: %w", err)
	}
	defer func() { _ = conn.Close(context.WithoutCancel(ctx)) }()

	if _, err := conn.Exec(ctx, `ALTER EXTENSION timescaledb UPDATE`); err != nil {
		return fmt.Errorf("update timescaledb from %s to %s: %w", from, to, err)
	}
	slog.Info("timescaledb extension updated", "from", from, "to", to)
	return nil
}

// outdatedExtension returns the installed version and the one the image ships
// when they differ, and "" when there is nothing to update.
func outdatedExtension(ctx context.Context, pool *pgxpool.Pool) (from, to string, err error) {
	// No row: not a TimescaleDB server, which 0001 says better than this
	// could. NULL installed_version: a fresh database, 0001 installs the
	// current version.
	err = pool.QueryRow(ctx, `
		SELECT installed_version, default_version
		  FROM pg_available_extensions
		 WHERE name = 'timescaledb' AND installed_version <> default_version`).Scan(&from, &to)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", nil
	}
	if err != nil {
		return "", "", fmt.Errorf("read timescaledb version: %w", err)
	}
	return from, to, nil
}
