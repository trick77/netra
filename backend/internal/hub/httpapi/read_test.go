package httpapi_test

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The read API mounts on the same /api/v1 the admin API does, so it is behind
// the same credential. An unauthenticated caller gets 401 rather than a host
// list -- and RequireAdmin is the ONLY thing standing between the internet and
// this data, now that Traefik routes the whole host and no PathPrefix narrows
// what reaches the hub.
func TestIntegrationReadEndpointsRequireTheAdminToken(t *testing.T) {
	srv, _ := newAdminFixture(t)
	id, _ := createHost(t, srv, "guarded")

	for _, path := range []string{
		"/api/v1/hosts",
		"/api/v1/hosts/1",
		"/api/v1/hosts/1/containers",
		"/api/v1/hosts/1/metrics?family=host",
		// Not under /hosts/, so it does not inherit the guard by sitting
		// inside a path that already had one -- it is on /api/v1/ and this
		// list is what says so.
		"/api/v1/metrics?family=host&hosts=1",
		"/api/v1/containers?hosts=1",
		"/api/v1/events",
		"/api/v1/conditions/history",
	} {
		resp, err := noRedirectClient(srv).Get(srv.URL + path)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Errorf("GET %s unauthenticated: status = %d, want 401", path, resp.StatusCode)
		}
	}

	// And the same paths answer once authenticated, so the 401s above are the
	// middleware rather than a missing route.
	resp := doAdmin(t, srv, http.MethodGet, "/api/v1/hosts/"+itoa(id), "")
	if resp.StatusCode != http.StatusOK {
		t.Errorf("authenticated GET: status = %d, want 200", resp.StatusCode)
	}
}

// GET /api/v1/hosts carries the host_current gauges alongside the identity
// fields the admin list already had.
func TestIntegrationHostListCarriesCurrentGauges(t *testing.T) {
	srv, s := newAdminFixture(t)
	id, _ := createHost(t, srv, "gauged")

	if _, err := s.Pool().Exec(context.Background(), `
		INSERT INTO host_current (host_id, last_seen, cpu_total, mem_used, mem_total, uptime_s)
		VALUES ($1, now(), 33.5, 500, 1000, 7200)`, id); err != nil {
		t.Fatalf("seed host_current: %v", err)
	}

	resp := doAdmin(t, srv, http.MethodGet, "/api/v1/hosts", "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	var hosts []struct {
		ID       int32    `json:"id"`
		Hostname string   `json:"hostname"`
		CPUTotal *float64 `json:"cpu_total"`
		MemTotal *int64   `json:"mem_total"`
	}
	decodeJSON(t, resp, &hosts)

	if len(hosts) != 1 {
		t.Fatalf("got %d hosts, want 1", len(hosts))
	}
	if hosts[0].CPUTotal == nil || *hosts[0].CPUTotal != 33.5 {
		t.Errorf("cpu_total = %v, want 33.5", hosts[0].CPUTotal)
	}
	if hosts[0].Hostname != "gauged" {
		t.Errorf("hostname = %q, want gauged", hosts[0].Hostname)
	}
}

// capabilities must reach the wire as an object, including for a host that has
// never reported any: null there would mean "we do not know what this agent
// can collect", which is the ambiguity the field exists to remove.
func TestIntegrationHostDetailSerialisesCapabilities(t *testing.T) {
	srv, s := newAdminFixture(t)
	id, _ := createHost(t, srv, "detailed")

	resp := doAdmin(t, srv, http.MethodGet, "/api/v1/hosts/"+itoa(id), "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	body := readBody(t, resp)
	if !strings.Contains(body, `"capabilities":{}`) {
		t.Errorf("body = %s, want an empty capabilities object rather than null", body)
	}

	if _, err := s.Pool().Exec(context.Background(),
		`UPDATE hosts SET capabilities = '{"smart":"permission_denied"}'::jsonb WHERE id = $1`,
		id); err != nil {
		t.Fatalf("seed capabilities: %v", err)
	}

	resp = doAdmin(t, srv, http.MethodGet, "/api/v1/hosts/"+itoa(id), "")
	var detail struct {
		Capabilities map[string]string `json:"capabilities"`
	}
	decodeJSON(t, resp, &detail)
	if detail.Capabilities["smart"] != "permission_denied" {
		t.Errorf("capabilities = %v, want smart: permission_denied", detail.Capabilities)
	}
}

// The LIST carries capabilities too, and that is load-bearing rather than
// symmetric: the fleet's container view asks this endpoint and nothing else, so
// a host reporting `containers: no-cgroup-scopes` -- which contributes no
// containers at all -- can only be explained there. Without this the page shows
// a fleet that appears to run nothing and gives no reason.
//
// It also pins the shadowing hazard: Capabilities lives on HostSummary, which
// HostDetail embeds. Re-declaring it on the detail would compile, serialise
// correctly, and leave the summary's copy empty forever.
func TestIntegrationHostListSerialisesCapabilities(t *testing.T) {
	srv, s := newAdminFixture(t)
	id, _ := createHost(t, srv, "listed")

	resp := doAdmin(t, srv, http.MethodGet, "/api/v1/hosts", "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	body := readBody(t, resp)
	if !strings.Contains(body, `"capabilities":{}`) {
		t.Errorf("body = %s, want an empty capabilities object rather than null", body)
	}

	if _, err := s.Pool().Exec(context.Background(),
		`UPDATE hosts SET capabilities = '{"containers":"no-cgroup-scopes"}'::jsonb WHERE id = $1`,
		id); err != nil {
		t.Fatalf("seed capabilities: %v", err)
	}

	resp = doAdmin(t, srv, http.MethodGet, "/api/v1/hosts", "")
	var hosts []struct {
		Hostname     string            `json:"hostname"`
		Capabilities map[string]string `json:"capabilities"`
	}
	decodeJSON(t, resp, &hosts)
	if len(hosts) != 1 {
		t.Fatalf("got %d hosts, want 1", len(hosts))
	}
	if hosts[0].Capabilities["containers"] != "no-cgroup-scopes" {
		t.Errorf("capabilities = %v, want containers: no-cgroup-scopes", hosts[0].Capabilities)
	}
}

func TestIntegrationReadEndpointsAnswer404ForAnUnknownHost(t *testing.T) {
	srv, _ := newAdminFixture(t)

	for _, path := range []string{
		"/api/v1/hosts/4242",
		"/api/v1/hosts/4242/containers",
		"/api/v1/hosts/4242/filesystems",
		"/api/v1/hosts/4242/addresses",
		"/api/v1/hosts/4242/packages",
		"/api/v1/hosts/4242/units",
		"/api/v1/hosts/4242/metrics?family=host",
		"/api/v1/events?host=4242",
		"/api/v1/events?hostname=nobody",
		"/api/v1/conditions/history?host=4242",
		"/api/v1/conditions/history?hostname=nobody",
	} {
		resp := doAdmin(t, srv, http.MethodGet, path, "")
		if resp.StatusCode != http.StatusNotFound {
			t.Errorf("GET %s: status = %d, want 404", path, resp.StatusCode)
		}
	}
}

func TestIntegrationReadEndpointsRejectANonNumericID(t *testing.T) {
	srv, _ := newAdminFixture(t)

	resp := doAdmin(t, srv, http.MethodGet, "/api/v1/hosts/abc/containers", "")
	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", resp.StatusCode)
	}
}

// The dimension listings render as [] rather than null for a host with none,
// so a client can iterate the response without a null check that only some
// hosts need.
func TestIntegrationDimensionListingsRenderAsEmptyArrays(t *testing.T) {
	srv, _ := newAdminFixture(t)
	id, _ := createHost(t, srv, "empty")

	for _, suffix := range []string{"containers", "filesystems", "addresses", "packages", "units"} {
		resp := doAdmin(t, srv, http.MethodGet, "/api/v1/hosts/"+itoa(id)+"/"+suffix, "")
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s: status = %d, want 200", suffix, resp.StatusCode)
		}
		if body := strings.TrimSpace(readBody(t, resp)); body != "[]" {
			t.Errorf("GET %s body = %s, want []", suffix, body)
		}
	}
}

// The md syncs over a window: [] for a host with none, a bad time is a 400,
// an unknown host a 404.
func TestIntegrationArraySyncsOverTheWire(t *testing.T) {
	srv, s := newAdminFixture(t)
	id, _ := createHost(t, srv, "mirrored")
	base := "/api/v1/hosts/" + itoa(id) + "/arrays/syncs"
	from := time.Now().Add(-7 * 24 * time.Hour).UTC().Format(time.RFC3339)

	resp := doAdmin(t, srv, http.MethodGet, base+"?from="+from, "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d: %s", resp.StatusCode, readBody(t, resp))
	}
	if body := strings.TrimSpace(readBody(t, resp)); body != "[]" {
		t.Errorf("body = %s, want []", body)
	}

	if _, err := s.Pool().Exec(context.Background(), `
		INSERT INTO md_syncs (host_id, name, action, started_at, ended_at, done, total, completed, mismatch_cnt)
		VALUES ($1, 'md2', 'check', now() - interval '2 days', now() - interval '1 day', 10, 10, true, 128)`, id); err != nil {
		t.Fatalf("seed md_syncs: %v", err)
	}
	resp = doAdmin(t, srv, http.MethodGet, base+"?from="+from, "")
	var syncs []struct {
		Name        string  `json:"name"`
		Progress    float64 `json:"progress"`
		MismatchCnt int64   `json:"mismatch_cnt"`
	}
	decodeJSON(t, resp, &syncs)
	if len(syncs) != 1 || syncs[0].Name != "md2" || syncs[0].MismatchCnt != 128 || syncs[0].Progress != 1 {
		t.Errorf("syncs = %+v, want md2's check counting 128", syncs)
	}

	// No from, a from after to, and times that are not times.
	for _, q := range []string{"", "?from=2026-11-29T00:00:00Z&to=2026-11-01T00:00:00Z",
		"?from=yesterday", "?from=" + from + "&to=soon"} {
		if resp := doAdmin(t, srv, http.MethodGet, base+q, ""); resp.StatusCode != http.StatusBadRequest {
			t.Errorf("GET %s: status = %d, want 400", q, resp.StatusCode)
		}
	}
	if resp := doAdmin(t, srv, http.MethodGet, "/api/v1/hosts/4242/arrays/syncs?from="+from, ""); resp.StatusCode != http.StatusNotFound {
		t.Errorf("unknown host: status = %d, want 404", resp.StatusCode)
	}
	if resp := doAdmin(t, srv, http.MethodGet, "/api/v1/hosts/abc/arrays/syncs", ""); resp.StatusCode != http.StatusBadRequest {
		t.Errorf("non-numeric id: status = %d, want 400", resp.StatusCode)
	}
}

// The whole /metrics envelope on the wire: the tier that answered, the step it
// implies, both windows, and the column names that make the tier impossible to
// confuse.
func TestIntegrationMetricsEnvelopeNamesItsTier(t *testing.T) {
	srv, s := newAdminFixture(t)
	id, _ := createHost(t, srv, "charted")

	if _, err := s.Pool().Exec(context.Background(), `
		INSERT INTO host_samples (host_id, ts, cpu_total)
		VALUES ($1, now() - INTERVAL '5 minutes', 21.0)`, id); err != nil {
		t.Fatalf("seed host_samples: %v", err)
	}

	resp := doAdmin(t, srv, http.MethodGet,
		"/api/v1/hosts/"+itoa(id)+"/metrics?family=host&columns=cpu_total", "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d: %s", resp.StatusCode, readBody(t, resp))
	}

	var res struct {
		Family     string   `json:"family"`
		Tier       string   `json:"tier"`
		StepS      int      `json:"step_s"`
		Columns    []string `json:"columns"`
		KeyColumns []string `json:"key_columns"`
		Warnings   []string `json:"warnings"`
		Window     struct {
			From time.Time `json:"from"`
			To   time.Time `json:"to"`
		} `json:"window"`
		Requested struct {
			From time.Time `json:"from"`
			To   time.Time `json:"to"`
		} `json:"requested_window"`
		Series []struct {
			Key    map[string]string `json:"key"`
			Points [][]json.RawMessage
		} `json:"series"`
	}
	decodeJSON(t, resp, &res)

	if res.Family != "host" || res.Tier != "raw" || res.StepS != 60 {
		t.Errorf("envelope = %s/%s/%ds, want host/raw/60s", res.Family, res.Tier, res.StepS)
	}
	if len(res.Columns) != 1 || res.Columns[0] != "cpu_total" {
		t.Errorf("columns = %v, want [cpu_total]", res.Columns)
	}
	if res.Window.To.IsZero() || res.Requested.To.IsZero() {
		t.Error("both windows must be present so every clamp is visible rather than inferred")
	}
	if res.Warnings == nil {
		t.Error("warnings = null, want [] -- an absent list is a null check a client should not need")
	}
	if len(res.Series) != 1 || len(res.Series[0].Points) != 1 {
		t.Fatalf("series = %+v, want one point", res.Series)
	}
}

// GET /api/v1/metrics on the wire: one envelope, one column list, and one
// entry per host asked about.
//
// The fleet page renders four hosts and used to spend six requests each doing
// it. This route is what collapses that, so the shape it returns -- a shared
// header beside a per-host series list -- is the part a client depends on.
func TestIntegrationFleetMetricsEnvelopeCarriesEveryHost(t *testing.T) {
	srv, s := newAdminFixture(t)
	a, _ := createHost(t, srv, "fleet-one")
	b, _ := createHost(t, srv, "fleet-two")

	if _, err := s.Pool().Exec(context.Background(), `
		INSERT INTO host_samples (host_id, ts, cpu_total)
		VALUES ($1, now() - INTERVAL '5 minutes', 21.0)`, a); err != nil {
		t.Fatalf("seed host_samples: %v", err)
	}

	resp := doAdmin(t, srv, http.MethodGet,
		"/api/v1/metrics?family=host&columns=cpu_total&hosts="+itoa(a)+","+itoa(b), "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d: %s", resp.StatusCode, readBody(t, resp))
	}

	var res struct {
		Family   string   `json:"family"`
		Tier     string   `json:"tier"`
		StepS    int      `json:"step_s"`
		Columns  []string `json:"columns"`
		Warnings []string `json:"warnings"`
		Hosts    []struct {
			HostID int32 `json:"host_id"`
			Series []struct {
				Points [][]json.RawMessage `json:"points"`
			} `json:"series"`
		} `json:"hosts"`
	}
	decodeJSON(t, resp, &res)

	if res.Family != "host" || res.Tier != "raw" || res.StepS != 60 {
		t.Errorf("envelope = %s/%s/%ds, want host/raw/60s", res.Family, res.Tier, res.StepS)
	}
	if !slices.Equal(res.Columns, []string{"cpu_total"}) {
		t.Errorf("columns = %v, want [cpu_total]", res.Columns)
	}
	if res.Warnings == nil {
		t.Error("warnings = null, want [] -- an absent list is a null check a client should not need")
	}
	if len(res.Hosts) != 2 {
		t.Fatalf("hosts = %+v, want both", res.Hosts)
	}
	// In the order asked, so a client can pair the answer with its request
	// without sorting or searching.
	if res.Hosts[0].HostID != a || res.Hosts[1].HostID != b {
		t.Errorf("host ids = %d,%d, want %d,%d in the order asked",
			res.Hosts[0].HostID, res.Hosts[1].HostID, a, b)
	}
	if len(res.Hosts[0].Series) != 1 || len(res.Hosts[0].Series[0].Points) != 1 {
		t.Errorf("host a series = %+v, want one point", res.Hosts[0].Series)
	}
	if len(res.Hosts[1].Series) != 0 {
		t.Errorf("host b series = %+v, want none -- it reported nothing", res.Hosts[1].Series)
	}
}

// GET /api/v1/containers on the wire: one entry per host asked about, holding
// exactly the rows /hosts/{id}/containers returns for that host.
//
// The overview draws a row per container across the fleet and used to fetch
// that list one host at a time, every sixty seconds, for as long as a tab was
// open. This route is what collapses that, so the shape -- a host id beside
// its own list, in the order asked -- is what a client depends on.
func TestIntegrationFleetContainersEnvelopeCarriesEveryHost(t *testing.T) {
	srv, s := newAdminFixture(t)
	a, _ := createHost(t, srv, "cfleet-one")
	b, _ := createHost(t, srv, "cfleet-two")

	if _, err := s.Pool().Exec(context.Background(), `
		INSERT INTO containers (host_id, container_key, name, image, is_agent)
		VALUES ($1, 'proj/web', 'web-1', 'nginx:1.27', FALSE)`, a); err != nil {
		t.Fatalf("seed containers: %v", err)
	}

	resp := doAdmin(t, srv, http.MethodGet,
		"/api/v1/containers?hosts="+itoa(a)+","+itoa(b), "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d: %s", resp.StatusCode, readBody(t, resp))
	}

	var res struct {
		Hosts []struct {
			HostID     int32 `json:"host_id"`
			Containers []struct {
				Key  string `json:"container_key"`
				Name string `json:"name"`
			} `json:"containers"`
		} `json:"hosts"`
	}
	decodeJSON(t, resp, &res)

	if len(res.Hosts) != 2 {
		t.Fatalf("hosts = %+v, want both", res.Hosts)
	}
	if res.Hosts[0].HostID != a || res.Hosts[1].HostID != b {
		t.Errorf("host ids = %d,%d, want %d,%d in the order asked",
			res.Hosts[0].HostID, res.Hosts[1].HostID, a, b)
	}
	if len(res.Hosts[0].Containers) != 1 || res.Hosts[0].Containers[0].Key != "proj/web" {
		t.Errorf("host a containers = %+v, want just proj/web", res.Hosts[0].Containers)
	}
	// Empty, never absent: the caller draws a row per host, and a missing key
	// would be indistinguishable from a host it forgot to ask about.
	if res.Hosts[1].Containers == nil {
		t.Error("host b containers = null, want [] -- it runs none, which is not the same as unanswered")
	}
	if len(res.Hosts[1].Containers) != 0 {
		t.Errorf("host b containers = %+v, want none", res.Hosts[1].Containers)
	}
}

// The fleet listing shares parseHostIDs with /api/v1/metrics, and the reason
// an empty list is a 400 rather than "every host" is the same one.
func TestIntegrationFleetContainersRejectsABadHostList(t *testing.T) {
	srv, _ := newAdminFixture(t)
	id, _ := createHost(t, srv, "cfleet-strict")

	for _, tc := range []struct{ name, query string }{
		{"no hosts parameter", ""},
		{"an empty hosts parameter", "hosts="},
		{"a hosts parameter that is not an integer", "hosts=" + itoa(id) + ",web-01"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			resp := doAdmin(t, srv, http.MethodGet, "/api/v1/containers?"+tc.query, "")
			if resp.StatusCode != http.StatusBadRequest {
				t.Errorf("status = %d, want 400: %s", resp.StatusCode, readBody(t, resp))
			}
		})
	}
}

// ?hosts= parsing. An empty or unparseable list is a 400 rather than a
// default: "every host" is a tempting default and the wrong one, because it
// would turn a caller's own bug -- a page rendering before its host list
// arrived -- into the most expensive query the hub can run, silently.
func TestIntegrationFleetMetricsRejectsABadHostList(t *testing.T) {
	srv, _ := newAdminFixture(t)
	id, _ := createHost(t, srv, "fleet-strict")

	for _, tc := range []struct{ name, query string }{
		{"no hosts parameter", "family=host"},
		{"an empty hosts parameter", "family=host&hosts="},
		{"a hosts parameter that is not an integer", "family=host&hosts=" + itoa(id) + ",web-01"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			resp := doAdmin(t, srv, http.MethodGet, "/api/v1/metrics?"+tc.query, "")
			if resp.StatusCode != http.StatusBadRequest {
				t.Errorf("status = %d, want 400: %s", resp.StatusCode, readBody(t, resp))
			}
		})
	}

	// Both spellings of the list are accepted, on splitColumns' reasoning:
	// a caller building the query from an array will reach for one form or
	// the other and neither is wrong.
	for _, query := range []string{
		"family=host&hosts=" + itoa(id),
		"family=host&hosts=" + itoa(id) + "&hosts=" + itoa(id),
	} {
		resp := doAdmin(t, srv, http.MethodGet, "/api/v1/metrics?"+query, "")
		if resp.StatusCode != http.StatusOK {
			t.Errorf("GET ?%s: status = %d, want 200: %s", query, resp.StatusCode, readBody(t, resp))
		}
	}
}

// Tier selection reaches the wire: the same request over a longer range comes
// back naming a coarser tier and a different set of column names.
func TestIntegrationMetricsPicksACoarserTierForALongerRange(t *testing.T) {
	srv, _ := newAdminFixture(t)
	id, _ := createHost(t, srv, "historic")

	for _, tc := range []struct {
		query    string
		wantTier string
		wantStep int
		wantCol  string
	}{
		{"from=" + rfc(-6*24*time.Hour), "raw", 60, "cpu_total"},
		{"from=" + rfc(-10*24*time.Hour), "5m", 300, "cpu_total_avg"},
		{"from=" + rfc(-60*24*time.Hour), "1h", 3600, "cpu_total_avg"},
	} {
		t.Run(tc.wantTier, func(t *testing.T) {
			resp := doAdmin(t, srv, http.MethodGet,
				"/api/v1/hosts/"+itoa(id)+"/metrics?family=host&"+tc.query, "")
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("status = %d: %s", resp.StatusCode, readBody(t, resp))
			}

			var res struct {
				Tier    string   `json:"tier"`
				StepS   int      `json:"step_s"`
				Columns []string `json:"columns"`
			}
			decodeJSON(t, resp, &res)

			if res.Tier != tc.wantTier || res.StepS != tc.wantStep {
				t.Errorf("tier = %s/%ds, want %s/%ds", res.Tier, res.StepS, tc.wantTier, tc.wantStep)
			}
			if !slices.Contains(res.Columns, tc.wantCol) {
				t.Errorf("columns = %v, want %q", res.Columns, tc.wantCol)
			}
		})
	}
}

func TestIntegrationMetricsRejectsBadQueryParameters(t *testing.T) {
	srv, _ := newAdminFixture(t)
	id, _ := createHost(t, srv, "strict")
	base := "/api/v1/hosts/" + itoa(id) + "/metrics?"

	for name, query := range map[string]string{
		"an unknown family":  "family=cpu",
		"a missing family":   "",
		"an unparsable from": "family=host&from=yesterday",
		"an unparsable step": "family=host&step=fivemins",
		"a negative step":    "family=host&step=-5m",
		"an unknown column":  "family=host&columns=cpu_totl",
		"an inverted window": "family=host&from=" + rfc(0) + "&to=" + rfc(-time.Hour),
	} {
		t.Run(name, func(t *testing.T) {
			resp := doAdmin(t, srv, http.MethodGet, base+query, "")
			if resp.StatusCode != http.StatusBadRequest {
				t.Errorf("status = %d, want 400: %s", resp.StatusCode, readBody(t, resp))
			}
		})
	}
}

// from and to accept unix milliseconds as well as RFC 3339, because
// milliseconds are what the response's own points carry: narrowing a window
// around a spike should not need the client to reformat a timestamp it was
// just handed.
func TestIntegrationMetricsAcceptsUnixMillisecondBounds(t *testing.T) {
	srv, _ := newAdminFixture(t)
	id, _ := createHost(t, srv, "millis")

	from := time.Now().Add(-time.Hour).UnixMilli()
	resp := doAdmin(t, srv, http.MethodGet,
		"/api/v1/hosts/"+itoa(id)+"/metrics?family=host&from="+itoa64(from), "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", resp.StatusCode, readBody(t, resp))
	}
}

func TestIntegrationEventsEndpointFiltersAndOrders(t *testing.T) {
	srv, s := newAdminFixture(t)
	id, _ := createHost(t, srv, "eventful")

	if _, err := s.Pool().Exec(context.Background(), `
		INSERT INTO events (host_id, ts, type, subject, detail)
		VALUES ($1, now() - INTERVAL '10 minutes', 'mdraid_degraded', 'md0', '{"state":"degraded"}'),
		       ($1, now() - INTERVAL '20 minutes', 'agent_upgrade', NULL, '{}')`, id); err != nil {
		t.Fatalf("seed events: %v", err)
	}

	resp := doAdmin(t, srv, http.MethodGet, "/api/v1/events?host="+itoa(id), "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	var events []struct {
		Type     string          `json:"type"`
		Subject  *string         `json:"subject"`
		Hostname string          `json:"hostname"`
		Detail   json.RawMessage `json:"detail"`
	}
	decodeJSON(t, resp, &events)

	if len(events) != 2 {
		t.Fatalf("got %d events, want 2", len(events))
	}
	if events[0].Type != "mdraid_degraded" {
		t.Errorf("first event = %q, want the newest", events[0].Type)
	}
	if events[0].Hostname != "eventful" {
		t.Errorf("hostname = %q, want eventful", events[0].Hostname)
	}
	if string(events[0].Detail) != `{"state": "degraded"}` &&
		string(events[0].Detail) != `{"state":"degraded"}` {
		t.Errorf("detail = %s, want the stored payload passed through", events[0].Detail)
	}
	if events[1].Subject != nil {
		t.Errorf("agent_upgrade subject = %v, want null", events[1].Subject)
	}

	filtered := doAdmin(t, srv, http.MethodGet,
		"/api/v1/events?host="+itoa(id)+"&type=agent_upgrade", "")
	var narrowed []struct {
		Type string `json:"type"`
	}
	decodeJSON(t, filtered, &narrowed)
	if len(narrowed) != 1 || narrowed[0].Type != "agent_upgrade" {
		t.Errorf("filtered = %+v, want the one agent_upgrade", narrowed)
	}
}

func TestIntegrationEventsEndpointRejectsBadQueryParameters(t *testing.T) {
	srv, _ := newAdminFixture(t)

	for name, query := range map[string]string{
		"a non-numeric host":     "host=abc",
		"host and hostname":      "host=1&hostname=web",
		"an unparsable since":    "since=lastweek",
		"a since of letters":     "since=abc",
		"an age of zero":         "since=0d",
		"a negative age":         "since=-3d",
		"a negative duration":    "since=-15m",
		"a zero duration":        "until=0h",
		"an age past a duration": "since=9999999999d",
		"an unknown severity":    "severity=bogus",
		"a zero limit":           "limit=0",
		"a non-numeric limit":    "limit=lots",
	} {
		t.Run(name, func(t *testing.T) {
			for _, path := range []string{"/api/v1/events?", "/api/v1/conditions/history?"} {
				resp := doAdmin(t, srv, http.MethodGet, path+query, "")
				if resp.StatusCode != http.StatusBadRequest {
					t.Errorf("GET %s%s: status = %d, want 400", path, query, resp.StatusCode)
				}
			}
		})
	}
}

// The message is part of the answer here: a caller who sent microseconds, or
// whose script left a variable unset, has to be told which of the two it was.
func TestIntegrationLogEndpointsNameTheUnusableParameter(t *testing.T) {
	srv, _ := newAdminFixture(t)

	for query, want := range map[string]string{
		"until=1798000000000000":     "until must be in the years 1 to 9999; a bare number is unix milliseconds",
		"since=1798000000000000":     "since must be in the years 1 to 9999; a bare number is unix milliseconds",
		"until=-1798000000000000":    "until must be in the years 1 to 9999",
		"since=0000-06-01T00:00:00Z": "since must be in the years 1 to 9999",
		"hostname=":                  "hostname must not be empty",
		"host=":                      "host must be an integer",
		"host=0":                     "host must be an integer",
		"host=-3":                    "host must be an integer",
		"host=&hostname=":            "host and hostname cannot be combined",
	} {
		for _, path := range []string{"/api/v1/events?", "/api/v1/conditions/history?"} {
			resp := doAdmin(t, srv, http.MethodGet, path+query, "")
			if resp.StatusCode != http.StatusBadRequest {
				t.Errorf("GET %s%s: status = %d, want 400", path, query, resp.StatusCode)
				continue
			}
			var body struct {
				Error string `json:"error"`
			}
			decodeJSON(t, resp, &body)
			if !strings.Contains(body.Error, want) {
				t.Errorf("GET %s%s: error = %q, want %q", path, query, body.Error, want)
			}
		}
	}
}

// The question an operator's script asks: one host by name, the last days,
// nothing below a warning. Every seeded row but two is left out by exactly one
// of the three filters.
func TestIntegrationEventsEndpointFiltersByHostnameAgeAndSeverity(t *testing.T) {
	srv, s := newAdminFixture(t)
	ctx := context.Background()
	id, _ := createHost(t, srv, "web")
	other, _ := createHost(t, srv, "db")

	if _, err := s.Pool().Exec(ctx, `
		INSERT INTO events (host_id, ts, type, subject, severity)
		VALUES ($1, now() - INTERVAL '2 days', 'mdraid',        'warned', 'warning'),
		       ($1, now() - INTERVAL '1 hour', 'agent_upgrade', 'info',   'info'),
		       ($1, now() - INTERVAL '4 days', 'mdraid',        'old',    'critical'),
		       ($2, now() - INTERVAL '1 hour', 'mdraid',        'other',  'critical')`,
		id, other); err != nil {
		t.Fatalf("seed events: %v", err)
	}
	if _, err := s.Pool().Exec(ctx, `
		INSERT INTO package_events (host_id, ts, name, action, to_version)
		VALUES ($1, now() - INTERVAL '3 hours', 'curl', 'install', '8.5.0')`, id); err != nil {
		t.Fatalf("seed package event: %v", err)
	}
	var unitID int32
	if err := s.Pool().QueryRow(ctx, `
		INSERT INTO systemd_units (host_id, unit_name, state, substate, state_ts)
		VALUES ($1, 'nginx.service', 'active', 'running', now()) RETURNING id`, id).Scan(&unitID); err != nil {
		t.Fatalf("seed unit: %v", err)
	}
	// The failure is critical, the recovery after it info.
	if _, err := s.Pool().Exec(ctx, `
		INSERT INTO systemd_unit_events (host_id, unit_id, ts, state, substate)
		VALUES ($1, $2, now() - INTERVAL '6 hours', 'failed', 'failed'),
		       ($1, $2, now() - INTERVAL '5 hours', 'active', 'running')`, id, unitID); err != nil {
		t.Fatalf("seed unit events: %v", err)
	}

	subjects := func(query string) []string {
		t.Helper()
		resp := doAdmin(t, srv, http.MethodGet, "/api/v1/events?"+query, "")
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s: status = %d, want 200: %s", query, resp.StatusCode, readBody(t, resp))
		}
		var events []struct {
			Subject string `json:"subject"`
		}
		decodeJSON(t, resp, &events)
		out := []string{}
		for _, e := range events {
			out = append(out, e.Subject)
		}
		return out
	}

	for _, tc := range []struct {
		query string
		want  []string
	}{
		{"hostname=web&since=3d&severity=warning", []string{"nginx.service", "warned"}},
		{"hostname=web&since=72h&severity=critical", []string{"nginx.service"}},
		// An until given as an age counts back from now as well.
		{"hostname=web&since=5d&until=3d", []string{"old"}},
		// Without a threshold, and with the one that means none, all of it.
		{"hostname=web", []string{"info", "curl", "nginx.service", "nginx.service"}},
		{"host=" + itoa(id) + "&severity=info", []string{"info", "curl", "nginx.service", "nginx.service"}},
	} {
		if got := subjects(tc.query); !slices.Equal(got, tc.want) {
			t.Errorf("%s: subjects = %v, want %v", tc.query, got, tc.want)
		}
	}

	// No parameter at all is the whole fleet. Sorted, because the newest event
	// of each host carries the same time.
	got := subjects("")
	slices.Sort(got)
	if want := []string{"curl", "info", "nginx.service", "nginx.service", "other"}; !slices.Equal(got, want) {
		t.Errorf("no parameters: subjects = %v, want %v", got, want)
	}
}

// These two bodies are older than the shared parsing behind them.
func TestIntegrationEventsEndpointKeepsItsErrorBodies(t *testing.T) {
	srv, _ := newAdminFixture(t)

	for query, want := range map[string]string{
		"host=abc": `"host must be an integer"`,
		"limit=0":  `"limit must be a positive integer"`,
	} {
		resp := doAdmin(t, srv, http.MethodGet, "/api/v1/events?"+query, "")
		if body := readBody(t, resp); !strings.Contains(body, want) {
			t.Errorf("%s: body = %s, want %s", query, body, want)
		}
	}
}

func itoa(v int32) string   { return strconv.FormatInt(int64(v), 10) }
func itoa64(v int64) string { return strconv.FormatInt(v, 10) }

// rfc renders a time offset from now in the format the endpoint parses.
func rfc(d time.Duration) string {
	return time.Now().Add(d).UTC().Format(time.RFC3339)
}
