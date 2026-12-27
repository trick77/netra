package httpapi_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/trick77/netra/internal/hub/httpapi"
)

func TestMeNamesTheCaller(t *testing.T) {
	for _, tc := range []struct {
		name string
		auth func(*http.Request)
		want string
	}{
		{"a person's session", func(r *http.Request) {
			r.AddCookie(httpapi.NewSessionCookieForTest("s3cret", "jan"))
		}, "jan"},
		{"a token session", func(r *http.Request) {
			r.AddCookie(httpapi.NewSessionCookieForTest("s3cret", ""))
		}, "admin"},
		{"a bearer", func(r *http.Request) {
			r.Header.Set("Authorization", "Bearer s3cret")
		}, "admin"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/api/v1/me", nil)
			tc.auth(req)
			rec := httptest.NewRecorder()

			httpapi.RequireAdmin("s3cret", false, httpapi.NewMeHandler("s3cret")).ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200", rec.Code)
			}
			if got := rec.Header().Get("Cache-Control"); got != "no-store" {
				t.Errorf("Cache-Control = %q, want no-store", got)
			}
			var body struct {
				Name string `json:"name"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			if body.Name != tc.want {
				t.Errorf("name = %q, want %q", body.Name, tc.want)
			}
		})
	}
}

// Through the router: mounted, ahead of the admin handler's subtree, and
// behind the credential.
func TestMeIsMountedBehindTheCredential(t *testing.T) {
	srv, _ := newAdminFixture(t)

	resp, err := noRedirectClient(srv).Get(srv.URL + "/api/v1/me")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("status without a credential = %d, want 401", resp.StatusCode)
	}

	if got := doAdmin(t, srv, http.MethodGet, "/api/v1/me", "").StatusCode; got != http.StatusOK {
		t.Errorf("status with the token = %d, want 200", got)
	}
}
