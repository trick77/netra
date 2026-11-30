package collector

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// dockerSocket is where the Docker API socket is mounted. The agent asks it
// for names and labels ONLY -- every metric comes from cgroup v2, so a host
// that declines to mount the socket still gets numbers.
//
// A var rather than a const, and only so a test can point the presence check
// at a file it created. Nothing in the agent assigns it.
var dockerSocket = "/var/run/docker.sock"

// ErrNoDockerSocket is the socket not being THERE, as opposed to being there
// and not answering. From a failed list call the two look identical and they
// mean opposite things: the first is an operator who chose not to mount it --
// a supported configuration, and the only one in which containers may be
// reported under their raw cgroup id -- and the second is a fault, during
// which reporting a raw id invents a container per cgroup scope that never
// goes away. See the row guard in Collect.
var ErrNoDockerSocket = errors.New("docker socket not mounted")

// dockerBaseURL is what every request is built against. The host part is
// ignored for a unix socket but must be present and valid for net/http to
// build the request at all.
//
// It carries no API version, and the version is not simply left off either.
// A fixed pin is a floor the daemon can raise: a path pinned to v1.41 got
// "400 Bad Request" on every request under Engine 29.0-29.2, which raised the
// minimum API to v1.44 -- and a later 29.x lowered that minimum to v1.40
// again, so no number written here is a stable contract. Omitting the version
// is no better: the daemon then answers in its own newest default shape, and
// a field read here can leave that shape without any error at all, which is
// the silent version of the same failure.
//
// So the version is negotiated per daemon, the way the Docker CLI and SDK do
// it: /_ping reports the daemon's Api-Version, and dockerAPIPrefix asks for
// the lower of that and dockerMaxAPIVersion. A daemon upgraded or downgraded
// under a running agent is re-negotiated on the next call.
//
// A var for the same reason dockerSocket is one: a test points it, and
// dockerClient, at an httptest server and drives the real request path --
// which is otherwise the one part of this file no test can reach. Nothing in
// the agent assigns it.
var dockerBaseURL = "http://docker"

// dockerMaxAPIVersion is the newest daemon API whose shapes the fields read in
// this file have been checked against (Engine 29.10), and the cap on what the
// daemon is asked for. A daemon newer than this is asked for this version
// rather than its own, because past the point someone read, nobody has: the
// whole point of naming a version is that a shape change cannot arrive unread.
const dockerMaxAPIVersion = "1.57"

// dockerAPINegotiated is the version dockerAPIPrefix last settled on, "1.44"
// or the like, and "" until a /_ping has said. Guarded by dockerAPIMu, which
// covers this string alone: collectors call dockerGet concurrently, and holding
// the lock across the ping would serialise every scrape's first request behind
// one daemon round trip.
var (
	dockerAPIMu         sync.Mutex
	dockerAPINegotiated string
)

// dockerAPIPrefix is the "/v1.44" that goes in front of every request path, or
// "" when no version could be negotiated. Unversioned then, which is the
// daemon's own default -- all that is left when it will not name a version.
func dockerAPIPrefix(ctx context.Context) string {
	dockerAPIMu.Lock()
	version := dockerAPINegotiated
	dockerAPIMu.Unlock()

	if version == "" {
		version = dockerPingVersion(ctx)
		if version == "" {
			return ""
		}
		dockerAPIMu.Lock()
		dockerAPINegotiated = version
		dockerAPIMu.Unlock()
	}
	return "/v" + version
}

// dockerPingVersion asks /_ping which API the daemon serves, capped at
// dockerMaxAPIVersion, or "" when the daemon did not say.
//
// The ping is unversioned on purpose: /_ping is the one path Docker serves
// without one, because it is how a client learns which version to ask for.
//
// A failed negotiation is not cached -- dockerAPIPrefix only stores a version
// it got -- so the next scrape pings again. That is what lets an agent that
// started before dockerd answered recover without a restart.
func dockerPingVersion(ctx context.Context) string {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, dockerBaseURL+"/_ping", nil)
	if err != nil {
		return ""
	}

	resp, err := dockerClient.Do(req)
	if err != nil {
		return ""
	}
	// Drain a little so the shared connection returns to the idle pool.
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 512))
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return ""
	}

	version, ok := dockerAPIVersionAtMost(resp.Header.Get("Api-Version"))
	if !ok {
		return ""
	}
	return version
}

// dockerAPIVersionAtMost caps the daemon's version at dockerMaxAPIVersion, and
// reports false when v is not a version at all -- a header from a proxy, or a
// daemon too old to send one.
//
// The comparison is numeric, not lexical: as text "1.9" sorts ABOVE both
// "1.41" and the cap, so a daemon whose newest API is 1.9 would be handed the
// capped 1.57 -- a path it has never had -- and 400 on every request.
func dockerAPIVersionAtMost(v string) (string, bool) {
	major, minor, ok := splitDockerAPIVersion(v)
	if !ok {
		return "", false
	}
	maxMajor, maxMinor, ok := splitDockerAPIVersion(dockerMaxAPIVersion)
	if !ok {
		return "", false
	}
	if major < maxMajor || (major == maxMajor && minor < maxMinor) {
		return fmt.Sprintf("%d.%d", major, minor), true
	}
	return dockerMaxAPIVersion, true
}

// splitDockerAPIVersion splits "1.44" into 1 and 44. Anything that is not
// exactly two dot-separated non-negative integers is not a version.
func splitDockerAPIVersion(v string) (major, minor int, ok bool) {
	maj, min, found := strings.Cut(v, ".")
	if !found {
		return 0, 0, false
	}
	major, err := strconv.Atoi(maj)
	if err != nil || major < 0 {
		return 0, 0, false
	}
	minor, err = strconv.Atoi(min)
	if err != nil || minor < 0 {
		return 0, 0, false
	}
	return major, minor, true
}

// dockerAPIClear forgets the negotiated version, so the next call pings again.
// Every non-200 and every transport error does this: both look the same from
// here as "the path that was right a minute ago no longer is", and a daemon
// restarted at a different version is exactly the case that must not need an
// agent restart. The cost of being wrong is one /_ping.
func dockerAPIClear() {
	dockerAPIMu.Lock()
	dockerAPINegotiated = ""
	dockerAPIMu.Unlock()
}

// dockerContainer is the subset of /containers/json netra reads.
type dockerContainer struct {
	ID     string            `json:"Id"`
	Names  []string          `json:"Names"`
	Image  string            `json:"Image"`
	Labels map[string]string `json:"Labels"`

	// ImageID is the content id ("sha256:...") the Image ref above resolves
	// to. It is the join key into /images/json, which is where the daemon
	// says whether an image was ever pulled -- see localImageRef.
	ImageID string `json:"ImageID"`

	// State is the daemon's own word: "running", "paused", "restarting". It
	// arrives at the top level of the SAME response as the fields above, and
	// was being decoded away for as long as this struct has existed -- the
	// container detail page said state was "never read from Docker" while the
	// answer sat in a body the agent had already parsed.
	//
	// The list defaults to all=false, so "exited" is not reachable here. That
	// is a property of the request, not of this field.
	State string `json:"State"`

	// Status is the human-readable summary -- "Up 4 days", "Up 2 hours
	// (healthy)" -- and its parenthesised suffix is the ONLY place the list
	// endpoint carries health. parseHealth reads it.
	//
	// The alternative is /containers/{id}/json, which reports health as a
	// structured State.Health.Status. That costs one unix-socket round trip
	// per container per scrape to learn a word already present in a string in
	// hand -- the same objection this file makes to /containers/{id}/stats
	// below. Parsing a display string is the price, and parseHealth pays it
	// narrowly: three exact tokens, everything else "none".
	Status string `json:"Status"`

	// HostConfig.NetworkMode answers "is this container on the host's network
	// namespace" directly, which is the only question containerNet needed the
	// namespace links for. It arrives in the SAME response as the fields
	// above -- no extra request, no extra daemon work -- and it is the
	// daemon's own statement rather than an inference from two readlinks.
	//
	// It matters because the inference is not reachable on a stock install:
	// readlink on /proc/<pid>/ns/net goes through ptrace_may_access, and a
	// non-dumpable target requires CAP_SYS_PTRACE even when the uids match.
	// `security_opt: no-new-privileges` makes netra's own targets
	// non-dumpable, so every container read was denied -- measured on a live
	// host, where only --cap-add SYS_PTRACE lifted it.
	HostConfig struct {
		NetworkMode string `json:"NetworkMode"`
	} `json:"HostConfig"`
}

// SystemDockerContainers is the production ContainerLister.
//
// It reads names, images, labels, state and health. It deliberately does NOT
// read stats: the /containers/{id}/stats endpoint streams, costs the daemon real
// work per container, and reports the same numbers cgroup v2 already has --
// which is why the socket stays an enrichment rather than a dependency.
// dockerClient is built ONCE and reused for the life of the process.
//
// It used to be constructed inside SystemDockerContainers, which leaked a file
// descriptor per scrape. The response body is fully decoded, so the unix-socket
// connection goes back into that call's own idle pool -- and a hand-built
// http.Transport has IdleConnTimeout zero, meaning never reaped. Nothing closed
// the transport either, so every scrape stranded one connection to
// /var/run/docker.sock for the life of the agent: 1440 a day, on exactly the
// hosts the container collector exists for.
//
// One shared client keeps a single connection alive and reuses it, which is
// also what the daemon would prefer.
var dockerClient = &http.Client{
	Timeout: 5 * time.Second,
	Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", dockerSocket)
		},
	},
}

// Health values, as Docker itself words them. "none" is the one worth naming:
// it is `docker ps --filter health=none`, an image that defines no HEALTHCHECK,
// and it is a MEASUREMENT -- the agent looked and there is nothing to report.
// The absence of any value is the different fact that the agent could not look,
// and it travels as an unset proto field rather than as a fifth constant.
const (
	HealthHealthy   = "healthy"
	HealthUnhealthy = "unhealthy"
	HealthStarting  = "starting"
	HealthNone      = "none"
)

// parseHealth reads the health suffix out of a /containers/json Status string.
//
// Docker builds Status for people, not for parsers: "Up 4 days", "Up 2 hours
// (healthy)", "Up 3 seconds (health: starting)", "Up 2 hours (Paused)". The
// suffix is present only when the image defines a HEALTHCHECK, and it is the
// only health the list endpoint carries.
//
// So the match is exact and closed: three known spellings, and anything else --
// including "(Paused)", which is a state and not a health -- is HealthNone.
// Guessing from an unrecognised suffix would put a word on a status badge that
// Docker never said, which is the failure the whole card exists to avoid.
func parseHealth(status string) string {
	switch {
	case strings.Contains(status, "(healthy)"):
		return HealthHealthy
	case strings.Contains(status, "(unhealthy)"):
		return HealthUnhealthy
	case strings.Contains(status, "(health: starting)"):
		return HealthStarting
	default:
		return HealthNone
	}
}

// dockerInspect is the subset of /containers/{id}/json netra reads.
//
// Two fields, and neither is carried by the list endpoint -- which is the whole
// reason the inspect call is rationed; see the inspect cache in
// containerinspect.go, not this function.
//
// StartedAt costs NOTHING to add. The response was already fetched in full and
// decoded away to read one integer out of it, so a container's true start time
// is a struct tag, not a request.
type dockerInspect struct {
	RestartCount uint64 `json:"RestartCount"`
	State        struct {
		// RFC3339Nano, Docker's own format. Kept as a STRING rather than
		// decoded into time.Time so an unparseable or missing value costs only
		// the start time: a decode error here would discard the RestartCount
		// beside it, and the two are meant to fail together only when the
		// daemon refuses the whole call.
		StartedAt string `json:"StartedAt"`
	} `json:"State"`
}

// SystemDockerInspect is the production ContainerInspector.
//
// It reuses the package's one dockerClient rather than building a transport per
// call, for the reason spelled out above it: a hand-built http.Transport has
// IdleConnTimeout zero, and this function runs on far more scrapes than
// SystemDockerContainers has containers.
func SystemDockerInspect(ctx context.Context, id string) (ContainerStatus, error) {
	resp, err := dockerGet(ctx, "/containers/"+url.PathEscape(id)+"/json")
	if err != nil {
		return ContainerStatus{}, fmt.Errorf("inspect container: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	return decodeInspect(resp.Body)
}

// dockerGet is the one place a request to the daemon is built, sent and
// status-checked. Three callers -- the list, the image list and inspect --
// used to carry a copy each, and every copy was the part no unit test reaches
// (it needs a socket). One copy keeps that untestable surface at one function,
// and keeps the three from drifting in how they word a non-200.
//
// A non-200 carries the daemon's own message where it sent one: the status
// line alone is what turned a raised API floor -- "client version 1.41 is too
// old. Minimum supported API version is 1.44" -- into a bare 400 in a log.
// Either way the negotiated version is forgotten, so the next call re-asks.
//
// The caller closes the body.
func dockerGet(ctx context.Context, path string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(
		ctx, http.MethodGet, dockerBaseURL+dockerAPIPrefix(ctx)+path, nil)
	if err != nil {
		return nil, fmt.Errorf("build docker request: %w", err)
	}

	resp, err := dockerClient.Do(req)
	if err != nil {
		dockerAPIClear()
		return nil, fmt.Errorf("query docker: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		msg := dockerErrorMessage(resp.Body)
		_ = resp.Body.Close()
		dockerAPIClear()
		if msg != "" {
			return nil, fmt.Errorf("docker returned %s: %s", resp.Status, msg)
		}
		return nil, fmt.Errorf("docker returned %s", resp.Status)
	}
	return resp, nil
}

// dockerErrorMessage is the daemon's own explanation of a non-200, or "" when
// it sent none worth printing.
//
// Two shapes arrive here, and either one is the diagnosis. The API's own is
// {"message": "..."} -- the sentence that names a raised API floor is one of
// these -- and a refusal from something in front of the daemon, a socket shim
// or a proxy, is plain text. JSON is tried first and the raw body second,
// because a message inside JSON is already prose while a body that is not JSON
// is only prose once it is trimmed.
//
// Bounded at 4096 bytes: an error body is a sentence, and a huge one or one
// that never ends must not stall a scrape. The fallback is then cut to 200
// bytes with its newlines folded to spaces, so it stays one readable line in
// a log rather than whatever the peer felt like sending.
func dockerErrorMessage(body io.Reader) string {
	raw, _ := io.ReadAll(io.LimitReader(body, 4096))

	var e struct {
		Message string `json:"message"`
	}
	if err := json.Unmarshal(raw, &e); err == nil && e.Message != "" {
		return e.Message
	}

	text := strings.Join(strings.Fields(string(raw)), " ")
	if len(text) > 200 {
		text = text[:200]
	}
	return text
}

// decodeInspect turns one /containers/{id}/json body into a ContainerStatus.
//
// Split from the request above so the part with decisions in it -- which JSON
// keys are read, and what a missing or unusable StartedAt does to the
// RestartCount beside it -- can be tested without a daemon or an httptest
// server. What is left in SystemDockerInspect is transport: build, send, check
// the status. That is the only part a unit test could not reach anyway, and
// keeping it thin is what stops a signature change turning the whole function
// into uncovered new lines.
func decodeInspect(r io.Reader) (ContainerStatus, error) {
	var out dockerInspect
	if err := json.NewDecoder(r).Decode(&out); err != nil {
		return ContainerStatus{}, fmt.Errorf("decode docker inspect response: %w", err)
	}
	return ContainerStatus{
		RestartCount: out.RestartCount,
		StartedAt:    parseStartedAt(out.State.StartedAt),
	}, nil
}

// parseStartedAt turns Docker's State.StartedAt into an instant, or the zero
// time when there is not one to be had.
//
// Three things all mean "no start time", and all three must reach the caller as
// the zero value rather than as an error: an empty string (an older daemon, or
// a response shape without the State object), a value that will not parse, and
// Docker's own zero time "0001-01-01T00:00:00Z", which is what it reports for a
// container that has never run.
//
// Only the first two need a branch. Docker's zero time parses cleanly into
// Go's OWN zero Time, so it arrives at the caller already answering IsZero and
// needs no special case -- which is worth stating, because the absence of a
// check for it looks like an oversight and is not.
func parseStartedAt(s string) time.Time {
	if s == "" {
		return time.Time{}
	}
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return time.Time{}
	}
	return t.UTC()
}

// SystemDockerContainers returns container metadata from the Docker socket,
// or an error when the socket is not mounted or dockerd does not answer. It is
// the production ContainerMetaSource; tests substitute their own.
func SystemDockerContainers(ctx context.Context) ([]ContainerMeta, error) {
	// Stat, deliberately, and NOT a connect probe. setup-agent.sh bind-mounts
	// the socket FILE, which pins the inode inside this container, so the stat
	// still succeeds after dockerd unlinks and recreates the host socket on a
	// restart -- the dial below then fails and the caller treats it as the
	// fault it is. A connect probe would report that restart as "no socket
	// mounted" and re-open the path that keys containers by their raw id.
	if _, err := os.Stat(dockerSocket); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrNoDockerSocket, err)
	}

	resp, err := dockerGet(ctx, "/containers/json")
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()

	var containers []dockerContainer
	if err := json.NewDecoder(resp.Body).Decode(&containers); err != nil {
		return nil, fmt.Errorf("decode docker response: %w", err)
	}

	// A second call: which of the images those containers run were ever
	// pulled. Its failure is NOT the list's failure -- names, labels, state
	// and health are all in hand already -- so a daemon that answers the list
	// but not the image list costs only the local/ rewrite: pulled stays nil
	// and pulledImage answers "pulled" for everything, which changes nothing.
	var pulled map[string]bool
	if imgResp, err := dockerGet(ctx, "/images/json"); err == nil {
		pulled, _ = decodeImages(imgResp.Body)
		_ = imgResp.Body.Close()
	}

	return containerMetas(containers, pulled), nil
}

// containerMetas turns the two decoded responses into the rows the collector
// reports. Split from the requests above for the reason decodeInspect is: the
// decisions -- which name is taken, which image string is sent, what makes a
// container the agent -- are all here, and none of them needs a daemon.
func containerMetas(containers []dockerContainer, pulled map[string]bool) []ContainerMeta {
	out := make([]ContainerMeta, 0, len(containers))
	for _, c := range containers {
		name := ""
		if len(c.Names) > 0 {
			// Docker returns names with a leading slash.
			name = strings.TrimPrefix(c.Names[0], "/")
		}
		out = append(out, ContainerMeta{
			ID:      c.ID,
			Name:    name,
			Image:   localImageRef(c.Image, pulledImage(pulled, c.ImageID)),
			Project: c.Labels["com.docker.compose.project"],
			Service: c.Labels["com.docker.compose.service"],
			State:   c.State,
			Health:  parseHealth(c.Status),
			// The whole map, not just the two compose keys above. Those two
			// survived only folded into container_key, and only when BOTH were
			// set -- so a container started outside compose carried no label
			// anywhere, while the UI said labels "survive".
			//
			// Nil, not an empty map, when the daemon reports no Labels key, so
			// "looked and found none" stays distinguishable from "never
			// looked" all the way to the wire.
			Labels: c.Labels,
			// So the hub can exclude the agent from "what is running here"
			// without every UI hard-coding an image name.
			IsAgent:     strings.Contains(c.Image, "netra-agent"),
			NetworkMode: c.HostConfig.NetworkMode,
		})
	}

	return out
}

// dockerImage is the subset of /images/json netra reads.
type dockerImage struct {
	ID string `json:"Id"`
	// RepoDigests is the registry's name for the content: "nginx@sha256:..."
	// on anything ever pulled or pushed. An image built on this host, or
	// loaded from a tarball, has none -- and that absence is the only
	// evidence the daemon offers that an image is local.
	RepoDigests []string `json:"RepoDigests"`
}

// decodeImages turns one /images/json body into "was this image id ever
// pulled". Split from the request for the reason decodeInspect is.
func decodeImages(r io.Reader) (map[string]bool, error) {
	var images []dockerImage
	if err := json.NewDecoder(r).Decode(&images); err != nil {
		return nil, fmt.Errorf("decode docker images response: %w", err)
	}
	out := make(map[string]bool, len(images))
	for _, img := range images {
		out[img.ID] = len(img.RepoDigests) > 0
	}
	return out, nil
}

// pulledImage answers for one container's image id, and answers TRUE when
// nobody could look: a nil map (the image list failed), an id the list did
// not carry, or a daemon too old to send ImageID. "Pulled" is the answer that
// changes nothing, and an unknown must never invent a local/ prefix.
func pulledImage(pulled map[string]bool, imageID string) bool {
	if pulled == nil || imageID == "" {
		return true
	}
	known, ok := pulled[imageID]
	return !ok || known
}

// localImageRef is what the UI prints for an image that did not come from a
// registry anyone else can reach.
//
// Docker's own reference grammar puts no registry on a Hub image -- "nginx:1.27"
// and "timescale/timescaledb:latest-pg17" are docker.io refs -- so the ABSENCE
// of a host in the string says nothing about where the image came from. What
// does is the daemon's RepoDigests (see dockerImage): an image with none was
// built or loaded here. That image, and one pulled from a registry on this
// host's loopback, both come out as "local/<name>:<tag>", any registry host
// stripped, so a fleet list reads "local/shop-worker:latest" beside
// "ghcr.io/x/y:1" and the reader knows which one no other host could pull.
//
// A bare content id is left alone: a container whose image was untagged out
// from under it names "sha256:..." and there is no name to prefix.
func localImageRef(ref string, pulled bool) string {
	if strings.HasPrefix(ref, "sha256:") {
		return ref
	}
	host, rest := registryHost(ref)
	if pulled && !loopbackRegistry(host) {
		return ref
	}
	return "local/" + rest
}

// registryHost splits a reference into its registry component and the rest,
// by Docker's rule: the first path segment is a host only if it contains a
// "." or a ":" or is exactly "localhost". "koenkk/zigbee2mqtt:latest" has no
// host -- "koenkk" is a Hub namespace -- and comes back whole with host "".
func registryHost(ref string) (host, rest string) {
	i := strings.IndexByte(ref, '/')
	if i < 0 {
		return "", ref
	}
	first := ref[:i]
	if first != "localhost" && !strings.ContainsAny(first, ".:") {
		return "", ref
	}
	return first, ref[i+1:]
}

// loopbackRegistry reports whether a registry host names this machine:
// localhost, 127.0.0.1 or [::1], with or without a port.
func loopbackRegistry(host string) bool {
	h := host
	if i := strings.LastIndexByte(h, ':'); i >= 0 && !strings.HasSuffix(h, "]") {
		h = h[:i]
	}
	h = strings.Trim(h, "[]")
	return h == "localhost" || h == "127.0.0.1" || h == "::1"
}
