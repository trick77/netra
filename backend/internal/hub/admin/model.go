package admin

import "time"

// Host is one row of the admin host list.
//
// Table: hosts
type Host struct {
	ID       int32
	Hostname string
	// LastSeen is nil when the host has never posted a sample.
	LastSeen *time.Time
	// Intermittent marks a host that is not always on: no silent or sporadic
	// condition is opened on it.
	Intermittent bool
}

// HostUpdate is a partial change to a host. A nil field stays as it is.
//
// Table: hosts
type HostUpdate struct {
	Hostname     *string
	Intermittent *bool
}

// APIToken is one read-only API token as the operator sees it. It carries
// neither the secret, which is not stored, nor its hash, so no listing can
// leak either.
//
// Table: api_tokens
type APIToken struct {
	ID   int32
	Name string
	// Prefix is the start of the secret, enough to recognise it by.
	Prefix    string
	CreatedAt time.Time
	// ExpiresAt is nil for a token that never expires.
	ExpiresAt *time.Time
	// LastUsedAt is nil when the token was never used.
	LastUsedAt *time.Time
}

// Mute is one notification mute.
//
// Table: alert_mutes
type Mute struct {
	ID       int32
	HostID   int32
	Hostname string
	// Kind is empty when the whole host is muted.
	Kind string
	// Subject is nil for every subject of the kind.
	Subject *string
	// ConditionID is set for a mute that lasts until that condition resolves.
	ConditionID *int32
	// Until is nil for a mute that lasts until lifted (or until resolved).
	Until   *time.Time
	Note    string
	Created time.Time
}
