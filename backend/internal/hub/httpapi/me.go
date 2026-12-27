package httpapi

import (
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
			// The full name first, as trakk does: a provider may send it
			// without a username or email, and Username then answers with the
			// opaque subject.
			name = c.Name
			if name == "" {
				name = c.Username()
			}
		}
		// The answer belongs to the cookie: a cached one would survive a
		// logout and name the previous user.
		w.Header().Set("Cache-Control", "no-store")
		httpx.WriteJSON(w, http.StatusOK, struct {
			Name string `json:"name"`
		}{name})
	})
}
