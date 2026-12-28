package httpapi

import (
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/trick77/ship/kit/httpx"

	"github.com/trick77/netra/internal/hub/admin"
	"github.com/trick77/netra/internal/hub/read"
)

// maxAdminBodyBytes caps an admin JSON body. The largest is a hostname, which
// DNS bounds at 253 bytes, so anything near this is not a request.
const maxAdminBodyBytes = 4 << 10

type adminHandler struct {
	svc *admin.Service
	// hubURL is https://<PUBLIC_FQDN>, or empty when PUBLIC_FQDN is unset. Empty is passed
	// through as empty rather than as a guess: the UI says so and asks the
	// operator, which is honest, where a wrong hostname in a setup command
	// sends an agent token to whoever owns that name.
	hubURL string
	now    func() time.Time
	notify *notifyTester
}

// NewAdminHandler serves ALL of spec 8's /api/v1: the admin operations here,
// and the read endpoints readHandler registers on the same mux.
//
// One mux for both halves is not tidiness. NewRouter mounts "/api/v1/" once,
// and http.ServeMux panics at startup on a duplicate pattern -- so a separate
// read mount, or a second "GET /api/v1/hosts" beside the one below, would
// take the hub down on boot rather than at request time.
//
// It is mounted behind RequireAdmin, never on its own.
//
// channels may be nil: notifications are off, and the test endpoint says so.
func NewAdminHandler(svc *admin.Service, rd *read.Service, now func() time.Time, hubURL string,
	channels NotifyChannels) http.Handler {
	h := &adminHandler{svc: svc, hubURL: hubURL, now: now,
		notify: &notifyTester{channels: channels, hubURL: hubURL, now: now}}

	mux := http.NewServeMux()
	// The SPA cannot know the address agents post to: the browser reaches
	// this hub on loopback, so its own location says nothing about the name
	// agents use. https://<PUBLIC_FQDN> is that name, and the host admin page needs
	// it to render a setup command an operator can paste.
	//
	// An unset value comes back as "" and the page renders no command at all,
	// which is the whole reason this endpoint exists rather than letting the
	// SPA fall back to something. It fell back to a hardcoded placeholder
	// once, and the resulting command was complete, runnable and wrong.
	mux.Handle("GET /api/v1/config", http.HandlerFunc(h.config))
	mux.Handle("POST /api/v1/hosts", http.HandlerFunc(h.create))
	mux.Handle("PATCH /api/v1/hosts/{id}", http.HandlerFunc(h.update))
	mux.Handle("POST /api/v1/hosts/{id}/token", http.HandlerFunc(h.rotate))
	mux.Handle("DELETE /api/v1/hosts/{id}", http.HandlerFunc(h.delete))
	mux.Handle("DELETE /api/v1/hosts/{id}/containers/{containerID}",
		http.HandlerFunc(h.deleteContainer))
	mux.Handle("GET /api/v1/mutes", http.HandlerFunc(h.listMutes))
	mux.Handle("POST /api/v1/mutes", http.HandlerFunc(h.createMute))
	mux.Handle("DELETE /api/v1/mutes/{id}", http.HandlerFunc(h.deleteMute))
	mux.Handle("GET /api/v1/settings/tokens", http.HandlerFunc(h.listAPITokens))
	mux.Handle("POST /api/v1/settings/tokens", http.HandlerFunc(h.createAPIToken))
	mux.Handle("DELETE /api/v1/settings/tokens/{id}", http.HandlerFunc(h.deleteAPIToken))
	// Registered with or without channels, so a 404 can only mean a hub too
	// old to have it.
	mux.Handle("POST /api/v1/notify/test", http.HandlerFunc(h.notify.test))

	(&readHandler{svc: rd, now: now}).register(mux)
	return mux
}

// hostJSON is the wire shape of a host. last_seen is a pointer so a host that
// has never posted renders as null rather than as a zero time reading as 1970.
type hostJSON struct {
	ID           int32      `json:"id"`
	Hostname     string     `json:"hostname"`
	LastSeen     *time.Time `json:"last_seen"`
	Intermittent bool       `json:"intermittent"`
}

func (h *adminHandler) create(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Hostname string `json:"hostname"`
	}
	if !httpx.DecodeJSONWith(w, r, &req, maxAdminBodyBytes,
		httpx.DecodeOptions{BadRequest: "malformed JSON body"}) {
		return
	}

	host, token, err := h.svc.CreateHost(r.Context(), req.Hostname)
	if err != nil {
		writeAdminError(w, r, err)
		return
	}

	// The only moment this plaintext exists outside the agent that will use
	// it. It is not stored, not logged, and not readable back.
	httpx.WriteJSON(w, http.StatusCreated, struct {
		hostJSON
		Token string `json:"token"`
	}{
		hostJSON: hostJSON{ID: host.ID, Hostname: host.Hostname, Intermittent: host.Intermittent},
		Token:    token,
	})
}

func (h *adminHandler) update(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}

	var req struct {
		Hostname     *string `json:"hostname"`
		Intermittent *bool   `json:"intermittent"`
	}
	if !httpx.DecodeJSONWith(w, r, &req, maxAdminBodyBytes,
		httpx.DecodeOptions{BadRequest: "malformed JSON body"}) {
		return
	}

	host, err := h.svc.UpdateHost(r.Context(), id,
		admin.HostUpdate{Hostname: req.Hostname, Intermittent: req.Intermittent})
	if err != nil {
		writeAdminError(w, r, err)
		return
	}

	// Not hostJSON: its last_seen would always be null here, which reads as a
	// host that never reported.
	httpx.WriteJSON(w, http.StatusOK, struct {
		ID           int32  `json:"id"`
		Hostname     string `json:"hostname"`
		Intermittent bool   `json:"intermittent"`
	}{host.ID, host.Hostname, host.Intermittent})
}

func (h *adminHandler) rotate(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}

	_, token, err := h.svc.RotateToken(r.Context(), id)
	if err != nil {
		writeAdminError(w, r, err)
		return
	}

	httpx.WriteJSON(w, http.StatusOK, map[string]any{"id": id, "token": token})
}

func (h *adminHandler) delete(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}

	if err := h.svc.DeleteHost(r.Context(), id); err != nil {
		writeAdminError(w, r, err)
		return
	}

	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNoContent)
}

// deleteContainer purges one container from a host's inventory, samples and
// all.
//
// A DELETE rather than a flag, because there is nothing to flag: the agent
// reports what is RUNNING, so a container that was removed is simply absent
// from every scrape after it, exactly like one that is stopped or one whose
// host is offline. The UI marks a row gone from its last_seen and offers this
// to the operator, who is the only party that knows which of the three it was.
func (h *adminHandler) deleteContainer(w http.ResponseWriter, r *http.Request) {
	hostID, ok := pathID(w, r)
	if !ok {
		return
	}
	containerID, ok := parseID(r.PathValue("containerID"))
	if !ok {
		httpx.WriteError(w, http.StatusBadRequest, "container id must be an integer")
		return
	}

	if err := h.svc.DeleteContainer(r.Context(), hostID, containerID); err != nil {
		writeAdminError(w, r, err)
		return
	}

	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNoContent)
}

// parseID parses a path id. It is shared with the UI, which reports a bad one
// as HTML rather than JSON.
func parseID(raw string) (int32, bool) {
	id, err := strconv.ParseInt(raw, 10, 32)
	if err != nil {
		return 0, false
	}
	return int32(id), true
}

// pathID parses the {id} path value, answering 400 and reporting false when
// it is not an integer.
func pathID(w http.ResponseWriter, r *http.Request) (int32, bool) {
	id, ok := parseID(r.PathValue("id"))
	if !ok {
		httpx.WriteError(w, http.StatusBadRequest, "id must be an integer")
		return 0, false
	}
	return id, true
}

// writeAdminError maps a service error to a status. Only the two sentinel
// errors reach the client as a message; anything else is logged and answered
// with a bare 500, so an internal detail never leaves the process.
func writeAdminError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, admin.ErrNotFound):
		httpx.WriteError(w, http.StatusNotFound, "not found")
	case errors.Is(err, admin.ErrInvalid):
		httpx.WriteError(w, http.StatusBadRequest, err.Error())
	case errors.Is(err, admin.ErrConflict):
		httpx.WriteError(w, http.StatusConflict, err.Error())
	default:
		httpx.ServerError(w, r, err, "internal error")
	}
}

// config also names the notification channels (empty: off), so the settings
// page can say what is configured without sending anything.
func (h *adminHandler) config(w http.ResponseWriter, _ *http.Request) {
	httpx.WriteJSON(w, http.StatusOK, struct {
		HubURL         string   `json:"hub_url"`
		NotifyChannels []string `json:"notify_channels"`
		// How long a test may take, so the page does not hard-code it.
		NotifyTimeoutS int `json:"notify_timeout_s"`
	}{h.hubURL, h.notify.labels(), h.notify.timeoutSeconds()})
}
