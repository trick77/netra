package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	kitauth "github.com/trick77/ship/kit/auth"
	"github.com/trick77/ship/kit/waittest"
)

var errProviderDown = errors.New("provider down")

// discoveredOIDC runs a real discovery against a provider that serves nothing
// else: enough to send the browser to its authorization endpoint.
func discoveredOIDC(t *testing.T) *kitauth.OIDC {
	t.Helper()
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{
			"issuer":                 srv.URL,
			"authorization_endpoint": "https://idp.example/authorize",
		})
	}))
	t.Cleanup(srv.Close)
	svc, err := kitauth.NewOIDC(waittest.Context(t), kitauth.OIDCConfig{Issuer: srv.URL, CookiePrefix: "netra_"})
	if err != nil {
		t.Fatalf("NewOIDC: %v", err)
	}
	return svc
}

func serveLogin(h http.Handler, r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestLazyOIDCSignInWorksOnceTheProviderIsBack(t *testing.T) {
	const failures = 3
	attempts := make(chan int)
	results := make(chan error)
	var logs bytes.Buffer // read only after Run has returned

	svc := discoveredOIDC(t)
	n := 0
	lazy := NewLazyOIDC(slog.New(slog.NewTextHandler(&logs, nil)), func(context.Context) (*kitauth.OIDC, error) {
		n++
		attempts <- n
		if err := <-results; err != nil {
			return nil, err
		}
		return svc, nil
	})
	lazy.retryMin = time.Millisecond
	h := NewLoginHandler("admin-token", lazy)

	done := make(chan struct{})
	go func() {
		defer close(done)
		lazy.Run(t.Context())
	}()

	for i := 1; i <= failures+1; i++ {
		// The attempt is held open here, so discovery has provably not
		// succeeded while the requests below run.
		if got := waittest.Recv(t, "discovery attempt", attempts); got != i {
			t.Fatalf("attempt = %d, want %d", got, i)
		}
		if lazy.Get() != nil {
			t.Fatal("Get() is non-nil before discovery succeeded")
		}

		for _, path := range []string{"/auth/login", "/auth/callback?code=c&state=s"} {
			w := serveLogin(h, httptest.NewRequest(http.MethodGet, path, nil))
			if w.Code != http.StatusServiceUnavailable {
				t.Errorf("GET %s: status = %d, want 503", path, w.Code)
			}
			body := w.Body.String()
			for _, want := range []string{`name="token"`, `href="/auth/login"`, oidcUnreachable} {
				if !strings.Contains(body, want) {
					t.Errorf("GET %s: page lacks %q", path, want)
				}
			}
		}

		if w := serveLogin(h, httptest.NewRequest(http.MethodGet, "/login", nil)); w.Code != http.StatusOK ||
			!strings.Contains(w.Body.String(), `href="/auth/login"`) {
			t.Errorf("GET /login: status = %d, want 200 with the sign-in button", w.Code)
		}

		form := httptest.NewRequest(http.MethodPost, "/login",
			strings.NewReader(url.Values{"token": {"admin-token"}}.Encode()))
		form.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		w := serveLogin(h, form)
		if w.Code != http.StatusSeeOther || w.Header().Get("Location") != "/" || len(w.Result().Cookies()) == 0 {
			t.Errorf("token login: status = %d, Location = %q, want 303 to / with a session cookie",
				w.Code, w.Header().Get("Location"))
		}

		if i <= failures {
			results <- errProviderDown
		} else {
			results <- nil
		}
	}

	waittest.Done(t, "Run returned after success", done)
	if lazy.Get() == nil {
		t.Fatal("Get() is nil after discovery succeeded")
	}
	w := serveLogin(h, httptest.NewRequest(http.MethodGet, "/auth/login", nil))
	if w.Code != http.StatusFound || !strings.HasPrefix(w.Header().Get("Location"), "https://idp.example/authorize?") {
		t.Errorf("GET /auth/login: status = %d, Location = %q, want 302 to the provider",
			w.Code, w.Header().Get("Location"))
	}
	if got := strings.Count(logs.String(), "level=WARN"); got != failures {
		t.Errorf("%d warnings, want one per failed attempt (%d)", got, failures)
	}
	if got := strings.Count(logs.String(), "level=INFO"); got != 1 {
		t.Errorf("%d info lines, want 1", got)
	}
}

func TestLazyOIDCBoundsAttemptsAndBacksOff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()

		var waits []time.Duration
		var ended time.Time
		// Hangs like an issuer that drops packets: only the attempt's own
		// timeout ends it.
		lazy := NewLazyOIDC(slog.New(slog.DiscardHandler), func(actx context.Context) (*kitauth.OIDC, error) {
			start := time.Now()
			if !ended.IsZero() {
				waits = append(waits, start.Sub(ended))
			}
			if len(waits) == 6 {
				cancel()
			}
			<-actx.Done()
			ended = time.Now()
			if took := ended.Sub(start); ctx.Err() == nil && took != oidcAttemptTimeout {
				t.Errorf("attempt ended after %s, want %s", took, oidcAttemptTimeout)
			}
			return nil, actx.Err()
		})
		lazy.Run(ctx) // returns because ctx ended, not because it succeeded

		want := []time.Duration{30 * time.Second, time.Minute, 2 * time.Minute, 4 * time.Minute, 5 * time.Minute, 5 * time.Minute}
		if !slices.Equal(waits, want) {
			t.Errorf("waits = %v, want %v", waits, want)
		}
		if lazy.Get() != nil {
			t.Error("Get() is non-nil though discovery never succeeded")
		}
	})
}

func TestNilLazyOIDCMeansNotConfigured(t *testing.T) {
	var lazy *LazyOIDC
	lazy.Run(t.Context())
	if lazy.Get() != nil {
		t.Error("Get() on nil is non-nil")
	}
}
