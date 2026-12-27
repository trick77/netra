package httpapi

import (
	"cmp"
	"net/http"

	"github.com/trick77/ship/kit/httpx"
)

// adminName is what a caller without a person behind it is called: a session
// minted from the admin token, or the token itself as a bearer.
const adminName = "admin"

// NewMeHandler answers GET /api/v1/me with the name the UI's top bar shows.
// It is mounted behind RequireAdmin, never on its own.
func NewMeHandler(adminToken string) http.Handler {
	sessions := NewSessions(adminToken)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := adminName
		if c, ok := sessions.Read(r); ok && c.Subject != adminTokenSubject {
			// The full name first, as trakk does. Not Claims.Username, which
			// ends at the subject: an opaque id is no name, and "" lets the UI
			// show none.
			name = cmp.Or(c.Name, c.PreferredUsername, c.Email)
		}
		// The answer belongs to the cookie: a cached one would survive a
		// logout and name the previous user.
		w.Header().Set("Cache-Control", "no-store")
		httpx.WriteJSON(w, http.StatusOK, struct {
			Name string `json:"name"`
		}{name})
	})
}
