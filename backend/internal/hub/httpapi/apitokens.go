package httpapi

import (
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/trick77/ship/kit/httpx"
	"github.com/trick77/ship/kit/secret"

	"github.com/trick77/netra/internal/hub/admin"
	"github.com/trick77/netra/internal/hub/auth"
	"github.com/trick77/netra/internal/hub/read"
)

// apiTokenJSON is the wire shape of an API token, never with its secret.
// expires_at is null for one that never expires, last_used_at for one that was
// never used.
type apiTokenJSON struct {
	ID         int32      `json:"id"`
	Name       string     `json:"name"`
	Prefix     string     `json:"prefix"`
	CreatedAt  time.Time  `json:"created_at"`
	ExpiresAt  *time.Time `json:"expires_at"`
	LastUsedAt *time.Time `json:"last_used_at"`
}

func apiTokenOf(t admin.APIToken) apiTokenJSON {
	return apiTokenJSON{
		ID:         t.ID,
		Name:       t.Name,
		Prefix:     t.Prefix,
		CreatedAt:  t.CreatedAt,
		ExpiresAt:  t.ExpiresAt,
		LastUsedAt: t.LastUsedAt,
	}
}

func (h *adminHandler) listAPITokens(w http.ResponseWriter, r *http.Request) {
	tokens, err := h.svc.ListAPITokens(r.Context())
	if err != nil {
		writeAdminError(w, r, err)
		return
	}
	out := make([]apiTokenJSON, 0, len(tokens))
	for _, t := range tokens {
		out = append(out, apiTokenOf(t))
	}
	httpx.WriteJSON(w, http.StatusOK, map[string][]apiTokenJSON{"tokens": out})
}

func (h *adminHandler) createAPIToken(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name string `json:"name"`
		// A pointer, so a missing field is refused rather than read as 0: a
		// token that never expires has to be asked for.
		ExpiresInDays *int `json:"expiresInDays"`
	}
	if !httpx.DecodeJSONWith(w, r, &req, maxAdminBodyBytes,
		httpx.DecodeOptions{Strict: true, BadRequest: "malformed JSON body"}) {
		return
	}
	if req.ExpiresInDays == nil {
		httpx.WriteError(w, http.StatusBadRequest, "expiresInDays is required: 0 (never), 30 or 90")
		return
	}
	t, plain, err := h.svc.CreateAPIToken(r.Context(), req.Name, *req.ExpiresInDays, h.now())
	if err != nil {
		writeAdminError(w, r, err)
		return
	}
	// The only answer that ever holds the secret.
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusCreated, struct {
		Token  apiTokenJSON `json:"token"`
		Secret string       `json:"secret"`
	}{apiTokenOf(t), plain})
}

func (h *adminHandler) deleteAPIToken(w http.ResponseWriter, r *http.Request) {
	// Not pathID: an id that is no integer names no token, which is a 404 here.
	id, ok := parseID(r.PathValue("id"))
	if !ok {
		writeAdminError(w, r, admin.ErrNotFound)
		return
	}
	if err := h.svc.DeleteAPIToken(r.Context(), id); err != nil {
		writeAdminError(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNoContent)
}

// newAPITokenHandler serves what an API token may read: readHandler's
// tokenRoutes. It is mounted behind withAPIToken, never on its own.
//
// Everything else is a 403, whether the route exists or not. The mux is asked
// for its match first because on its own it would answer another method on an
// open path with a 405, which reads as "wrong method" where the truth is
// "wrong credential", and a closed route with a 404, as if it were not there.
func newAPITokenHandler(rd *read.Service, now func() time.Time) http.Handler {
	mux := http.NewServeMux()
	for _, rt := range (&readHandler{svc: rd, now: now}).tokenRoutes() {
		mux.Handle(rt.pattern, rt.handler)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, pattern := mux.Handler(r); pattern == "" {
			presented, _ := httpx.Bearer(r)
			logAPITokenRefused(r, "route not allowed", presented)
			httpx.WriteError(w, http.StatusForbidden, "not allowed with an API token")
			return
		}
		mux.ServeHTTP(w, r)
	})
}

// withAPIToken serves a request carrying an API token from read, and every
// other request from next, the admin gate.
//
// Such a request is judged by the token alone: a session cookie beside it
// neither rescues a bad token nor opens a closed route, so what a script can do
// does not depend on whose browser it runs in. Any other Authorization header
// goes to next unjudged. So does an admin token that happens to start with
// api_: the operator chose it, and it must not lock them out.
func withAPIToken(a *auth.Authenticator, adminToken string, now func() time.Time, read, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		presented, ok := httpx.Bearer(r)
		if !ok || !strings.HasPrefix(presented, auth.APITokenPrefix) || secret.Match(presented, adminToken) {
			next.ServeHTTP(w, r)
			return
		}

		_, err := a.AuthenticateAPI(r.Context(), presented, now())
		if errors.Is(err, auth.ErrUnauthorized) {
			// The log says which of the two it was, the caller only that it
			// was refused.
			reason := "unknown"
			if errors.Is(err, auth.ErrAPITokenExpired) {
				reason = "expired"
			}
			logAPITokenRefused(r, reason, presented)
			// As RequireAdmin answers, no-store included.
			w.Header().Set("Cache-Control", "no-store")
			httpx.WriteError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		if err != nil {
			httpx.ServerError(w, r, err, "internal error")
			return
		}
		read.ServeHTTP(w, r)
	})
}

// logAPITokenRefused logs a refusal with as much of the secret as the token
// list shows, so the operator can tell which token it was.
func logAPITokenRefused(r *http.Request, reason, presented string) {
	slog.WarnContext(r.Context(), "api token refused", "reason", reason,
		"prefix", auth.ShownAPIPrefix(presented), "ip", clientIP(r))
}
