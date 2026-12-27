package store

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/trick77/ship/kit/waittest"
)

// openBareDB returns a store on a new database without the extension. From
// template0: the image installs timescaledb into template1.
func openBareDB(t *testing.T) *Store {
	t.Helper()
	dsn := os.Getenv("SHIP_TEST_DSN")
	if dsn == "" {
		t.Skip("SHIP_TEST_DSN not set; skipping integration test")
	}
	ctx := context.Background()

	name := fmt.Sprintf("netra_t_%d_%s_%d", os.Getpid(), cloneRun, cloneSeq.Add(1))
	if err := adminExec(ctx, dsn, `CREATE DATABASE `+quoteIdentifier(name)+` TEMPLATE template0`); err != nil {
		t.Fatalf("create database: %v", err)
	}
	t.Cleanup(func() {
		if err := adminExec(context.Background(), dsn,
			`DROP DATABASE IF EXISTS `+quoteIdentifier(name)+` WITH (FORCE)`); err != nil {
			t.Logf("dropping the test database %s failed, so it is leaked: %v", name, err)
		}
	})

	dbDSN, err := dsnForDatabase(dsn, name)
	if err != nil {
		t.Fatal(err)
	}
	s, err := Open(ctx, dbDSN)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	t.Cleanup(s.Close)
	return s
}

// openOutdatedDB is openBareDB with the newest extension version the image
// carries besides its default.
func openOutdatedDB(t *testing.T) (s *Store, old string) {
	t.Helper()
	s = openBareDB(t)
	ctx := context.Background()

	if err := s.pool.QueryRow(ctx, `
		SELECT v.version
		  FROM pg_available_extension_versions v
		  JOIN pg_available_extensions e USING (name)
		 WHERE v.name = 'timescaledb'
		   AND v.version <> e.default_version
		   AND v.version ~ '^\d+\.\d+\.\d+$'
		 ORDER BY string_to_array(v.version, '.')::int[] DESC
		 LIMIT 1`).Scan(&old); err != nil {
		t.Fatalf("find an older timescaledb in the image: %v", err)
	}
	execAlone(t, s, `CREATE EXTENSION timescaledb VERSION `+quoteLiteral(old))
	if installed, _ := extensionVersions(t, s); installed != old {
		t.Fatalf("installed = %q, want %s: the test would prove nothing", installed, old)
	}
	return s, old
}

// execAlone runs one statement in a session of its own.
func execAlone(t *testing.T, s *Store, sql string) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, s.dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close(ctx) }()
	if _, err := conn.Exec(ctx, sql); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

// extensionVersions reads in a session of its own; installed is "" without the
// extension.
func extensionVersions(t *testing.T, s *Store) (installed, available string) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, s.dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close(ctx) }()
	if err := conn.QueryRow(ctx, `
		SELECT coalesce(installed_version, ''), default_version
		  FROM pg_available_extensions WHERE name = 'timescaledb'`).Scan(&installed, &available); err != nil {
		t.Fatalf("read versions: %v", err)
	}
	return installed, available
}

func TestIntegrationUpdateExtensionFollowsTheImage(t *testing.T) {
	s, _ := openOutdatedDB(t)
	ctx := context.Background()

	// A DSN that makes pgx run a statement while connecting, which must not
	// reach the session of the ALTER.
	u, err := url.Parse(s.dsn)
	if err != nil {
		t.Fatal(err)
	}
	q := u.Query()
	q.Set("target_session_attrs", "read-write")
	u.RawQuery = q.Encode()

	// Two replicas that both saw the old version: held at the lock until both
	// wait there, so the second one always finds the work done.
	holder, err := pgx.Connect(ctx, s.dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = holder.Close(ctx) }()
	if _, err := holder.Exec(ctx, `SELECT pg_advisory_lock($1)`, migrateLockID); err != nil {
		t.Fatal(err)
	}

	var replicas []*Store
	errs := make(chan error, 2)
	for range 2 {
		r, err := Open(ctx, u.String())
		if err != nil {
			t.Fatalf("open a replica: %v", err)
		}
		t.Cleanup(r.Close)
		replicas = append(replicas, r)
		go func() { errs <- r.updateExtension(ctx) }()
	}
	waittest.For(t, "both replicas to wait for the lock", func() bool {
		var waiting int
		if err := holder.QueryRow(ctx, `
			SELECT count(*) FROM pg_locks
			 WHERE locktype = 'advisory' AND NOT granted
			   AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		return waiting == 2
	})
	if err := holder.Close(ctx); err != nil {
		t.Fatal(err)
	}

	for range 2 {
		if err := waittest.Recv(t, "a replica to finish", errs); err != nil {
			t.Errorf("updateExtension: %v", err)
		}
	}
	if installed, available := extensionVersions(t, s); installed != available {
		t.Fatalf("installed = %s, want %s", installed, available)
	}
	// Neither pool is left on the old library.
	for i, r := range replicas {
		if _, err := r.pool.Exec(ctx, fmt.Sprintf(`
			CREATE TABLE probe%[1]d (ts timestamptz NOT NULL);
			SELECT create_hypertable('probe%[1]d', 'ts')`, i)); err != nil {
			t.Fatalf("use the updated extension through the pool: %v", err)
		}
	}
}

func TestIntegrationUpdateExtensionLeavesABareDatabaseAlone(t *testing.T) {
	s := openBareDB(t)
	if err := s.updateExtension(context.Background()); err != nil {
		t.Fatalf("updateExtension: %v", err)
	}
	if installed, _ := extensionVersions(t, s); installed != "" {
		t.Fatalf("installed = %s, want none: creating it is 0001's job", installed)
	}
}

// A hub that cannot update still has to start on the old version.
func TestIntegrationMigrateSurvivesAFailedExtensionUpdate(t *testing.T) {
	s, old := openOutdatedDB(t)
	s.unscheduleJobs = true
	execAlone(t, s, `
		CREATE FUNCTION refuse() RETURNS event_trigger LANGUAGE plpgsql AS
			$$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$;
		CREATE EVENT TRIGGER refuse ON ddl_command_start
			WHEN TAG IN ('ALTER EXTENSION') EXECUTE FUNCTION refuse()`)

	if err := s.updateExtension(context.Background()); err == nil {
		t.Fatal("updateExtension succeeded, so this test proves nothing")
	}
	if err := s.Migrate(context.Background()); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	if installed, _ := extensionVersions(t, s); installed != old {
		t.Fatalf("installed = %s, want %s", installed, old)
	}
}
