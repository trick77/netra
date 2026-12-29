package store_test

import (
	"context"
	"maps"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/trick77/netra/internal/hub/store"
	netrav1 "github.com/trick77/netra/internal/shared/gen/netra/v1"
)

// smartRow is one drive in one scrape. raw is the value of attribute 9, which
// is what the tests recognise a drive's own history by.
func smartRow(at time.Time, device, model, serial string, raw int64) *netrav1.SmartAttribute {
	return &netrav1.SmartAttribute{
		TsMs: at.UnixMilli(), Device: device, Model: model, Serial: serial,
		AttrId: 9, Raw: proto.Int64(raw),
	}
}

func insertSmart(t *testing.T, s *store.Store, host int32, rows ...*netrav1.SmartAttribute) {
	t.Helper()
	if _, err := s.InsertSmartAttributes(context.Background(), host, rows); err != nil {
		t.Fatalf("InsertSmartAttributes: %v", err)
	}
}

// serialsByName is which drive answers to each name now.
func serialsByName(t *testing.T, s *store.Store, host int32) map[string]string {
	t.Helper()
	return stringPairs(t, s, `
		SELECT device, coalesce(serial, '') FROM devices
		 WHERE host_id = $1 AND device IS NOT NULL`, host)
}

// readingsBySerial is every raw value stored per drive, oldest first.
func readingsBySerial(t *testing.T, s *store.Store, host int32) map[string]string {
	t.Helper()
	return stringPairs(t, s, `
		SELECT d.serial, string_agg(a.raw::text, ',' ORDER BY a.ts)
		  FROM devices d JOIN smart_attributes a ON a.device_id = d.id
		 WHERE d.host_id = $1 GROUP BY d.id, d.serial`, host)
}

func stringPairs(t *testing.T, s *store.Store, query string, host int32) map[string]string {
	t.Helper()
	rows, err := s.Pool().Query(context.Background(), query, host)
	if err != nil {
		t.Fatalf("query: %v", err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			t.Fatalf("scan: %v", err)
		}
		if _, ok := out[k]; ok {
			t.Errorf("%q twice", k)
		}
		out[k] = v
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("rows: %v", err)
	}
	return out
}

func wantPairs(t *testing.T, what string, got, want map[string]string) {
	t.Helper()
	if !maps.Equal(got, want) {
		t.Errorf("%s = %v, want %v", what, got, want)
	}
}

// A reboot hands the kernel names out anew. Each drive keeps its own history.
func TestIntegrationDrivesKeepTheirHistoryWhenNamesSwap(t *testing.T) {
	s := openMigrated(t)
	host := seedInterfaceHost(t, s, "swapped")
	t0 := time.Now().Add(-3 * time.Hour)
	t1 := t0.Add(time.Hour)

	insertSmart(t, s, host,
		smartRow(t0, "sda", "HDD", "A", 100), smartRow(t0, "sdb", "SSD", "B", 200))
	insertSmart(t, s, host,
		smartRow(t1, "sda", "SSD", "B", 201), smartRow(t1, "sdb", "HDD", "A", 101))

	wantPairs(t, "names", serialsByName(t, s, host), map[string]string{"sda": "B", "sdb": "A"})
	wantPairs(t, "readings", readingsBySerial(t, s, host), map[string]string{"A": "100,101", "B": "200,201"})
}

// One batch after a hub outage can hold scrapes from both sides of a reboot.
func TestIntegrationOneBatchCanSpanAReboot(t *testing.T) {
	s := openMigrated(t)
	host := seedInterfaceHost(t, s, "spanning")
	t0 := time.Now().Add(-3 * time.Hour)
	t1 := t0.Add(time.Hour)

	insertSmart(t, s, host,
		smartRow(t1, "sda", "SSD", "B", 201), smartRow(t1, "sdb", "HDD", "A", 101),
		smartRow(t0, "sda", "HDD", "A", 100), smartRow(t0, "sdb", "SSD", "B", 200))

	wantPairs(t, "names", serialsByName(t, s, host), map[string]string{"sda": "B", "sdb": "A"})
	wantPairs(t, "readings", readingsBySerial(t, s, host), map[string]string{"A": "100,101", "B": "200,201"})
}

// Readings from before the reboot that arrive after newer ones are stored with
// their drive and do not bring the old names back.
func TestIntegrationALateReplayDoesNotMoveNames(t *testing.T) {
	s := openMigrated(t)
	host := seedInterfaceHost(t, s, "late")
	t0 := time.Now().Add(-3 * time.Hour)
	t1 := t0.Add(time.Hour)

	insertSmart(t, s, host,
		smartRow(t1, "sda", "SSD", "B", 201), smartRow(t1, "sdb", "HDD", "A", 101))
	// C was pulled at the reboot: the hub first hears of it here, under a name
	// that is B's by now.
	insertSmart(t, s, host,
		smartRow(t0, "sda", "HDD", "C", 300), smartRow(t0, "sdb", "SSD", "B", 200))

	wantPairs(t, "names", serialsByName(t, s, host), map[string]string{"sda": "B", "sdb": "A"})
	wantPairs(t, "readings", readingsBySerial(t, s, host),
		map[string]string{"A": "101", "B": "200,201", "C": "300"})
}

// A name a drive left behind before drives were told apart by serial is given
// up by the migration; two names read together with one serial are not.
func TestIntegrationMigrationReleasesNamesLeftBehind(t *testing.T) {
	ctx := context.Background()
	s := openMigrated(t)
	host := seedInterfaceHost(t, s, "left-behind")
	if _, err := s.Pool().Exec(ctx, `
		INSERT INTO devices (host_id, device, serial, last_seen)
		VALUES ($1, 'sda', 'A', now()), ($1, 'sdf', 'A', now() - interval '3 days'),
		       ($1, 'sdb', 'P', now()), ($1, 'sdc', 'P', now() - interval '1 minute'),
		       ($1, 'sdd', '', now()), ($1, 'sde', '', now() - interval '3 days')`, host); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if _, err := s.Pool().Exec(ctx,
		`DELETE FROM schema_migrations WHERE name = '0034_device_identity.sql'`); err != nil {
		t.Fatalf("forget the migration: %v", err)
	}
	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	wantPairs(t, "names", serialsByName(t, s, host),
		map[string]string{"sda": "A", "sdb": "P", "sdc": "P", "sdd": "", "sde": ""})
}

// A replaced drive takes its history along; back in the machine it gets on
// with it, whatever it is called then.
func TestIntegrationAReplacedDriveLosesItsNameNotItsHistory(t *testing.T) {
	s := openMigrated(t)
	host := seedInterfaceHost(t, s, "replaced")
	t0 := time.Now().Add(-3 * time.Hour)

	insertSmart(t, s, host, smartRow(t0, "sda", "HDD", "OLD", 100))
	insertSmart(t, s, host, smartRow(t0.Add(time.Hour), "sda", "HDD", "NEW", 1))
	wantPairs(t, "names", serialsByName(t, s, host), map[string]string{"sda": "NEW"})

	insertSmart(t, s, host, smartRow(t0.Add(2*time.Hour), "sdb", "HDD", "OLD", 101))
	wantPairs(t, "names", serialsByName(t, s, host), map[string]string{"sda": "NEW", "sdb": "OLD"})
	wantPairs(t, "readings", readingsBySerial(t, s, host), map[string]string{"OLD": "100,101", "NEW": "1"})
}

// Two names reporting one serial in one scrape are two rows and stay two, also
// when a later scrape, cut short, reads only one of them.
func TestIntegrationDrivesSharingASerialStayApart(t *testing.T) {
	s := openMigrated(t)
	host := seedInterfaceHost(t, s, "shared-serial")
	t0 := time.Now().Add(-3 * time.Hour)
	const serial = "0123456789"

	insertSmart(t, s, host,
		smartRow(t0, "sda", "USB", serial, 100), smartRow(t0, "sdb", "USB", serial, 200))
	insertSmart(t, s, host, smartRow(t0.Add(time.Hour), "sdb", "USB", serial, 201))

	wantPairs(t, "names", serialsByName(t, s, host), map[string]string{"sda": serial, "sdb": serial})
	wantPairs(t, "readings", stringPairs(t, s, `
		SELECT d.device, string_agg(a.raw::text, ',' ORDER BY a.ts)
		  FROM devices d JOIN smart_attributes a ON a.device_id = d.id
		 WHERE d.host_id = $1 GROUP BY d.device`, host),
		map[string]string{"sda": "100", "sdb": "200,201"})
}

// The agent can need several scrapes for one pass over the drives and dates all
// its readings alike: the second name arrives in a batch of its own.
func TestIntegrationDrivesSharingASerialStayApartAcrossBatches(t *testing.T) {
	s := openMigrated(t)
	host := seedInterfaceHost(t, s, "shared-cut")
	t0 := time.Now().Add(-3 * time.Hour)
	const serial = "0123456789"

	for i := range 2 {
		at := t0.Add(time.Duration(i) * time.Hour)
		insertSmart(t, s, host, smartRow(at, "sda", "USB", serial, 100))
		insertSmart(t, s, host, smartRow(at, "sdb", "USB", serial, 200))
	}
	wantPairs(t, "names", serialsByName(t, s, host), map[string]string{"sda": serial, "sdb": serial})
}

// Drives without a serial are followed by their model when only one has it.
func TestIntegrationDrivesWithoutSerialsAreFollowedByModel(t *testing.T) {
	s := openMigrated(t)
	host := seedInterfaceHost(t, s, "no-serial-swap")
	t0 := time.Now().Add(-3 * time.Hour)
	t1 := t0.Add(time.Hour)

	insertSmart(t, s, host,
		smartRow(t0, "sda", "HDD", "", 100), smartRow(t0, "sdb", "SSD", "", 200),
		smartRow(t0, "sdc", "TWIN", "", 300), smartRow(t0, "sdd", "TWIN", "", 400))
	insertSmart(t, s, host,
		smartRow(t1, "sda", "SSD", "", 201), smartRow(t1, "sdb", "HDD", "", 101),
		smartRow(t1, "sdc", "TWIN", "", 301), smartRow(t1, "sdd", "TWIN", "", 401))
	// Late, and sent twice: finds its drive, adds none.
	late := smartRow(t0.Add(-time.Hour), "sda", "HDD", "", 99)
	insertSmart(t, s, host, late)
	insertSmart(t, s, host, late)

	wantPairs(t, "readings", stringPairs(t, s, `
		SELECT coalesce(d.device, ''), d.model || ' ' || string_agg(a.raw::text, ',' ORDER BY a.ts)
		  FROM devices d JOIN smart_attributes a ON a.device_id = d.id
		 WHERE d.host_id = $1 GROUP BY d.id, d.device, d.model`, host),
		map[string]string{
			"sda": "SSD 200,201", "sdb": "HDD 99,100,101",
			"sdc": "TWIN 300,301", "sdd": "TWIN 400,401",
		})
}

// Without a serial the name decides, and a serial once known is kept.
func TestIntegrationADriveWithoutASerialIsKnownByItsName(t *testing.T) {
	s := openMigrated(t)
	host := seedInterfaceHost(t, s, "no-serial")
	t0 := time.Now().Add(-4 * time.Hour)

	insertSmart(t, s, host, smartRow(t0, "sda", "HDD", "", 100))
	insertSmart(t, s, host, smartRow(t0.Add(time.Hour), "sda", "HDD", "A", 101))
	insertSmart(t, s, host, smartRow(t0.Add(2*time.Hour), "sda", "HDD", "", 102))
	wantPairs(t, "readings", readingsBySerial(t, s, host), map[string]string{"A": "100,101,102"})

	// Another model under the name is another drive.
	insertSmart(t, s, host, smartRow(t0.Add(3*time.Hour), "sda", "SSD", "", 5))
	wantPairs(t, "readings", readingsBySerial(t, s, host), map[string]string{"A": "100,101,102", "": "5"})
	wantPairs(t, "names", serialsByName(t, s, host), map[string]string{"sda": ""})
}

// A drive Postgres refuses takes no name away and costs the others nothing.
func TestIntegrationARefusedDriveLeavesTheOthersAlone(t *testing.T) {
	s := openMigrated(t)
	host := seedInterfaceHost(t, s, "refused")
	t0 := time.Now().Add(-3 * time.Hour)
	t1 := t0.Add(time.Hour)

	insertSmart(t, s, host, smartRow(t0, "sda", "HDD", "A", 100))
	insertSmart(t, s, host,
		smartRow(t1, "sda", "HDD", "BAD\x00", 1), smartRow(t1, "sdb", "HDD", "B", 200))

	wantPairs(t, "names", serialsByName(t, s, host), map[string]string{"sda": "A", "sdb": "B"})
	wantPairs(t, "readings", readingsBySerial(t, s, host), map[string]string{"A": "100", "B": "200"})
}
