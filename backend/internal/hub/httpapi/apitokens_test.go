package httpapi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/trick77/netra/internal/hub/auth"
	"github.com/trick77/netra/internal/hub/config"
	"github.com/trick77/netra/internal/hub/read"
	"github.com/trick77/netra/internal/hub/store"
)

const apiTokenTestAdmin = "test-admin-token"

// apiTokenFixture is newAdminFixture for this file, which sits inside the
// package to see tokenRoutes: the full router against a fresh schema.
type apiTokenFixture struct {
	t     *testing.T
	h     http.Handler
	store *store.Store
}

func newAPITokenFixture(t *testing.T, opts ...store.TestOption) *apiTokenFixture {
	t.Helper()
	s := store.OpenTest(t, opts...)
	if err := s.Migrate(t.Context()); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	cfg := config.Config{AdminToken: apiTokenTestAdmin, HubURL: "https://netra.example.com"}
	return &apiTokenFixture{t: t, h: NewRouter(auth.NewAuthenticator(s.Pool()), s, cfg, nil, nil), store: s}
}

// do sends a request with the bearer, "" for none, and any cookies.
func (fx *apiTokenFixture) do(method, path, body, bearer string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
	fx.t.Helper()
	req := httptest.NewRequestWithContext(fx.t.Context(), method, path, strings.NewReader(body))
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	for _, c := range cookies {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	fx.h.ServeHTTP(rec, req)
	return rec
}

func (fx *apiTokenFixture) want(status int, method, path, bearer string, cookies ...*http.Cookie) {
	fx.t.Helper()
	if rec := fx.do(method, path, "", bearer, cookies...); rec.Code != status {
		fx.t.Errorf("%s %s = %d %s, want %d", method, path, rec.Code, rec.Body, status)
	}
}

type createdAPIToken struct {
	Token  apiTokenJSON `json:"token"`
	Secret string       `json:"secret"`
}

// mint creates a token through the API, as the admin.
func (fx *apiTokenFixture) mint(name string, days int) createdAPIToken {
	fx.t.Helper()
	rec := fx.do(http.MethodPost, "/api/v1/settings/tokens",
		fmt.Sprintf(`{"name":%q,"expiresInDays":%d}`, name, days), apiTokenTestAdmin)
	if rec.Code != http.StatusCreated {
		fx.t.Fatalf("POST tokens = %d %s, want 201", rec.Code, rec.Body)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		fx.t.Errorf("POST tokens Cache-Control = %q, want no-store", got)
	}
	var c createdAPIToken
	if err := json.Unmarshal(rec.Body.Bytes(), &c); err != nil {
		fx.t.Fatalf("decode: %v", err)
	}
	return c
}

func (fx *apiTokenFixture) host() int32 {
	fx.t.Helper()
	var id int32
	if err := fx.store.Pool().QueryRow(fx.t.Context(),
		`INSERT INTO hosts (hostname) VALUES ('web01') RETURNING id`).Scan(&id); err != nil {
		fx.t.Fatalf("insert host: %v", err)
	}
	return id
}

// openPatterns is every route an API token opens, written out: a route added
// to tokenRoutes has to be added here too, so none opens unnoticed.
var openPatterns = []string{
	"GET /api/v1/conditions",
	"GET /api/v1/conditions/history",
	"GET /api/v1/events",
	"GET /api/v1/hosts",
	"GET /api/v1/hosts/{id}",
	"GET /api/v1/hosts/{id}/addresses",
	"GET /api/v1/hosts/{id}/arrays",
	"GET /api/v1/hosts/{id}/containers",
	"GET /api/v1/hosts/{id}/drives",
	"GET /api/v1/hosts/{id}/filesystems",
	"GET /api/v1/hosts/{id}/interfaces",
	"GET /api/v1/hosts/{id}/packages",
	"GET /api/v1/hosts/{id}/units",
}

func TestAPITokenOpenRoutesArePinned(t *testing.T) {
	var got []string
	for _, rt := range (&readHandler{svc: read.NewService(nil), now: time.Now}).tokenRoutes() {
		got = append(got, rt.pattern)
	}
	slices.Sort(got)
	if !slices.Equal(got, openPatterns) {
		t.Errorf("routes open to API tokens:\n%s\nwant:\n%s",
			strings.Join(got, "\n"), strings.Join(openPatterns, "\n"))
	}
}

func TestAPITokenReadsTheOpenRoutesOnly(t *testing.T) {
	fx := newAPITokenFixture(t)
	hostID := fx.host()
	c := fx.mint("script", 90)
	session := NewSessionCookieForTest(apiTokenTestAdmin, "jan")
	hostPath := fmt.Sprintf("/api/v1/hosts/%d", hostID)

	for _, p := range openPatterns {
		path := strings.Replace(strings.TrimPrefix(p, "GET "), "/api/v1/hosts/{id}", hostPath, 1)
		fx.want(http.StatusOK, http.MethodGet, path, c.Secret)
		// Another method on an open path is the credential's fault, not a 405.
		fx.want(http.StatusForbidden, http.MethodPut, path, c.Secret)
		// The same routes still answer to the admin.
		fx.want(http.StatusOK, http.MethodGet, path, apiTokenTestAdmin)
		fx.want(http.StatusOK, http.MethodGet, path, "", session)
	}

	for _, r := range [][2]string{
		{http.MethodDelete, hostPath},
		{http.MethodPatch, hostPath},
		{http.MethodPost, hostPath + "/token"},
		{http.MethodPost, "/api/v1/hosts"},
		{http.MethodGet, "/api/v1/metrics"},
		{http.MethodGet, hostPath + "/metrics"},
		{http.MethodGet, hostPath + "/arrays/syncs"},
		{http.MethodGet, "/api/v1/containers"},
		{http.MethodGet, "/api/v1/config"},
		{http.MethodGet, "/api/v1/mutes"},
		{http.MethodPost, "/api/v1/notify/test"},
		{http.MethodGet, "/api/v1/me"},
		{http.MethodPost, "/api/v1/me"},
		{http.MethodGet, "/api/v1/settings/tokens"},
		{http.MethodPost, "/api/v1/settings/tokens"},
		{http.MethodDelete, fmt.Sprintf("/api/v1/settings/tokens/%d", c.Token.ID)},
		// Not there at all, which is not a token's to learn.
		{http.MethodGet, "/api/v1/nope"},
		{http.MethodGet, "/api/v1/hosts/"},
	} {
		fx.want(http.StatusForbidden, r[0], r[1], c.Secret)
		// A session beside the token opens nothing the token does not.
		rec := fx.do(r[0], r[1], "", c.Secret, session)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "not allowed with an API token") {
			t.Errorf("%s %s with a session = %d %s, want 403", r[0], r[1], rec.Code, rec.Body)
		}
	}

	// The DELETE was refused, not answered with a 403 on its way out.
	fx.want(http.StatusOK, http.MethodGet, hostPath, apiTokenTestAdmin)
	// Nor did the token delete itself.
	fx.want(http.StatusOK, http.MethodGet, "/api/v1/hosts", c.Secret)

	// The closed routes still answer to the admin, by either carrier.
	for _, path := range []string{"/api/v1/config", "/api/v1/me", "/api/v1/settings/tokens"} {
		fx.want(http.StatusOK, http.MethodGet, path, apiTokenTestAdmin)
		fx.want(http.StatusOK, http.MethodGet, path, "", session)
	}
	// Neither the UI nor the agents' API takes one.
	fx.want(http.StatusSeeOther, http.MethodGet, "/", c.Secret)
	fx.want(http.StatusUnauthorized, http.MethodPost, "/api/agent/v1/ingest", c.Secret)
}

func TestAPITokenRefused(t *testing.T) {
	var log bytes.Buffer
	before := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&log, nil)))
	t.Cleanup(func() { slog.SetDefault(before) })

	fx := newAPITokenFixture(t, store.Serial)
	expired, revoked := fx.mint("old", 30), fx.mint("gone", 0)
	session := NewSessionCookieForTest(apiTokenTestAdmin, "")
	const path = "/api/v1/hosts"

	fx.want(http.StatusOK, http.MethodGet, path, expired.Secret)
	if _, err := fx.store.Pool().Exec(t.Context(),
		`UPDATE api_tokens SET expires_at = created_at - interval '1 day' WHERE id = $1`, expired.Token.ID); err != nil {
		t.Fatalf("expire the token: %v", err)
	}

	fx.want(http.StatusOK, http.MethodGet, path, revoked.Secret)
	del := fmt.Sprintf("/api/v1/settings/tokens/%d", revoked.Token.ID)
	fx.want(http.StatusNoContent, http.MethodDelete, del, apiTokenTestAdmin)
	fx.want(http.StatusNotFound, http.MethodDelete, del, apiTokenTestAdmin)
	fx.want(http.StatusNotFound, http.MethodDelete, "/api/v1/settings/tokens/x", apiTokenTestAdmin)

	unknown := auth.APITokenPrefix + strings.Repeat("x", 43)
	for _, bearer := range []string{unknown, auth.APITokenPrefix, expired.Secret, revoked.Secret} {
		// The session does not rescue it.
		rec := fx.do(http.MethodGet, path, "", bearer, session)
		if rec.Code != http.StatusUnauthorized || rec.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%.8s = %d, Cache-Control %q, want an uncached 401", bearer, rec.Code, rec.Header().Get("Cache-Control"))
		}
		// The body is RequireAdmin's: nothing says which of the two it was.
		if want := fx.do(http.MethodGet, path, "", "").Body.String(); rec.Body.String() != want {
			t.Errorf("%.8s body = %s, want %s", bearer, rec.Body, want)
		}
	}
	// Any other bearer leaves the session its say.
	fx.want(http.StatusOK, http.MethodGet, path, "foreign", session)

	fx.want(http.StatusForbidden, http.MethodGet, "/api/v1/config", fx.mint("closed", 0).Secret)

	for _, want := range []string{
		`msg="api token created"`,
		`msg="api token revoked" id=` + fmt.Sprint(revoked.Token.ID) + ` name=gone prefix=` + revoked.Token.Prefix,
		`msg="api token refused" reason=unknown prefix=api_xxxx ip=192.0.2.1`,
		`reason=expired prefix=` + expired.Token.Prefix,
		`reason="route not allowed"`,
	} {
		if !strings.Contains(log.String(), want) {
			t.Errorf("the log lacks %q:\n%s", want, log.String())
		}
	}
	for _, s := range []string{expired.Secret, revoked.Secret, unknown} {
		if strings.Contains(log.String(), s) {
			t.Errorf("a secret is in the log:\n%s", log.String())
		}
	}
}

func TestAPITokenSettings(t *testing.T) {
	fx := newAPITokenFixture(t)
	const path = "/api/v1/settings/tokens"

	if rec := fx.do(http.MethodGet, path, "", apiTokenTestAdmin); strings.TrimSpace(rec.Body.String()) != `{"tokens":[]}` {
		t.Errorf("no tokens = %s, want an empty list", rec.Body)
	}

	c := fx.mint(" script ", 0)
	if c.Token.Name != "script" || c.Token.Prefix != c.Secret[:8] || !strings.HasPrefix(c.Secret, "api_") {
		t.Errorf("created = %+v", c.Token)
	}
	rec := fx.do(http.MethodGet, path, "", apiTokenTestAdmin)
	if strings.Contains(rec.Body.String(), c.Secret) {
		t.Errorf("the list holds the secret: %s", rec.Body)
	}
	for _, want := range []string{`"prefix":"` + c.Token.Prefix + `"`, `"expires_at":null`, `"last_used_at":null`} {
		if !strings.Contains(rec.Body.String(), want) {
			t.Errorf("list = %s, want %s in it", rec.Body, want)
		}
	}

	for _, body := range []string{
		``,
		`{}`,
		`{"name":"x"}`,
		`{"name":"x","expiresInDays":null}`,
		`{"name":"x","expiresInDays":7}`,
		`{"name":"","expiresInDays":30}`,
		`{"name":"` + strings.Repeat("x", 65) + `","expiresInDays":30}`,
		`{"name":"x","expiresInDays":30,"scope":"all"}`,
	} {
		if rec := fx.do(http.MethodPost, path, body, apiTokenTestAdmin); rec.Code != http.StatusBadRequest {
			t.Errorf("POST %s = %d %s, want 400", body, rec.Code, rec.Body)
		}
	}
}

// An admin token that happens to start with api_ is still the admin token.
func TestWithAPITokenLeavesTheAdminTokenAlone(t *testing.T) {
	const adminToken = "api_chosen-by-the-operator"
	status := func(code int) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(code) })
	}
	// No pool: a lookup would panic.
	h := withAPIToken(auth.NewAuthenticator(nil), adminToken, time.Now,
		status(http.StatusTeapot), status(http.StatusOK))
	req := httptest.NewRequest(http.MethodGet, "/api/v1/hosts", nil)
	req.Header.Set("Authorization", "Bearer "+adminToken)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want the admin gate's 200", rec.Code)
	}
}

// A database that is down is a 500, not a verdict on the token.
func TestAPITokenWithoutADatabase(t *testing.T) {
	before := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(io.Discard, nil)))
	t.Cleanup(func() { slog.SetDefault(before) })

	fx := newAPITokenFixture(t, store.Serial)
	c := fx.mint("script", 0)
	fx.store.Pool().Close()

	fx.want(http.StatusInternalServerError, http.MethodGet, "/api/v1/hosts", c.Secret)
	fx.want(http.StatusInternalServerError, http.MethodGet, "/api/v1/settings/tokens", apiTokenTestAdmin)
	fx.want(http.StatusInternalServerError, http.MethodDelete, "/api/v1/settings/tokens/1", apiTokenTestAdmin)
	if rec := fx.do(http.MethodPost, "/api/v1/settings/tokens", `{"name":"x","expiresInDays":0}`,
		apiTokenTestAdmin); rec.Code != http.StatusInternalServerError {
		t.Errorf("POST = %d, want 500", rec.Code)
	}
}
