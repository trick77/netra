package read

import (
	"context"
	"fmt"
	"time"

	"github.com/trick77/netra/internal/hub/conditions"
)

// ConditionsResponse is the conditions endpoint's whole body: what is wrong
// now, and the vocabulary for talking about it.
type ConditionsResponse struct {
	Conditions []Condition           `json:"conditions"`
	Kinds      []conditions.KindInfo `json:"kinds"`
}

// Conditions is every condition currently open, fleet-wide.
//
// EVERY one, with no server-side filter, and that is a decision rather than an
// omission. The counts line above the host list states how many hosts carry
// each kind, so it needs the whole set in order to count -- a ?attn= subset
// cannot produce its own counts. It is cheap because open rows are bounded by
// what is actually wrong rather than by fleet size, and the query rides
// host_conditions_open_key, which covers exactly the unresolved rows.
func (s *Service) Conditions(ctx context.Context, _ time.Time) (ConditionsResponse, error) {
	// The subject's own last reading, joined per kind, because staleness is not
	// one question. A mount is measured on every scrape tick; a drive is
	// measured on whatever AGENT_SMART_INTERVAL the operator set. Kinds whose
	// subject IS the host -- stuck tasks aside, which a restarted agent stays
	// quiet about while the host reports on -- have no join and no measured_ts: their measurement is
	// last_seen, and the silent condition already states it.
	rows, err := s.pool.Query(ctx, `
		SELECT c.id, c.host_id, h.hostname, c.kind, c.subject, c.severity,
		       c.opened_ts, c.opened_at_least, c.detail,
		       CASE c.kind
		         WHEN 'disk'  THEN fc.ts
		         WHEN 'drive' THEN d.last_seen
		         WHEN 'array' THEN md.ts
		         -- From the condition's OWN detail, not from a join. The
		         -- reading's timestamp is refreshed on every pass that finds
		         -- the subject still bad, and frozen on a pass that could not
		         -- judge it -- which is exactly "when was this last actually
		         -- measured". A join to the newest sensor_sample would answer
		         -- the same question by scanning a hypertable once per open
		         -- row, on every fleet page load.
		         WHEN 'temperature' THEN (c.detail ->> 'measured_ts')::timestamptz
		         WHEN 'stuck-tasks' THEN st.ts
		       END AS measured_ts,
		       hc.last_seen
		  FROM host_conditions c
		  JOIN hosts h ON h.id = c.host_id
		  LEFT JOIN host_current hc ON hc.host_id = c.host_id
		  LEFT JOIN filesystems f
		         ON c.kind = 'disk' AND f.host_id = c.host_id AND f.label = c.subject
		  LEFT JOIN filesystem_current fc
		         ON fc.host_id = f.host_id AND fc.fs_id = f.id
		  LEFT JOIN devices d
		         ON c.kind = 'drive' AND d.host_id = c.host_id AND d.device = c.subject
		  LEFT JOIN md_arrays md
		         ON c.kind = 'array' AND md.host_id = c.host_id AND md.name = c.subject
		  LEFT JOIN stuck_tasks st
		         ON c.kind = 'stuck-tasks' AND st.host_id = c.host_id
		 WHERE c.resolved_ts IS NULL
		 ORDER BY c.host_id, c.kind, c.subject`)
	if err != nil {
		return ConditionsResponse{}, fmt.Errorf("query conditions: %w", err)
	}
	defer rows.Close()

	out := ConditionsResponse{Conditions: []Condition{}, Kinds: conditions.Catalogue()}
	for rows.Next() {
		var c Condition
		var measured, lastSeen *time.Time
		if err := rows.Scan(&c.ID, &c.HostID, &c.Hostname, &c.Kind, &c.Subject,
			&c.Severity, &c.OpenedTS, &c.OpenedAtLeast, &c.Detail,
			&measured, &lastSeen); err != nil {
			return ConditionsResponse{}, fmt.Errorf("scan condition: %w", err)
		}
		c.MeasuredTS = measured
		c.Stale = subjectIsStale(c.Kind, measured, lastSeen)
		out.Conditions = append(out.Conditions, c)
	}
	if err := rows.Err(); err != nil {
		return ConditionsResponse{}, fmt.Errorf("read conditions: %w", err)
	}
	return out, nil
}

// ConditionHistoryQuery is a parsed /api/v1/conditions/history request. A zero
// HostID means every host, zero times the default window, and an empty Kind or
// Severity no filter. Severity is a threshold, as on EventQuery.
type ConditionHistoryQuery struct {
	HostID   int32
	Since    time.Time
	Until    time.Time
	Severity string
	Kind     string
	Limit    int
}

// conditionRetention is how long a resolved condition is kept:
// netra_prune_conditions deletes it 90 days after it cleared (0016). A window
// reaching further back would come back silently incomplete, so it is refused.
const conditionRetention = 90 * 24 * time.Hour

// ConditionHistory is every condition that was open at some point in the
// window, resolved ones included, newest onset first.
//
// Overlap rather than onset: a disk that filled up last week and drained this
// morning was wrong today, and filtering on opened_ts would leave it out.
func (s *Service) ConditionHistory(ctx context.Context, q ConditionHistoryQuery, now time.Time) (ConditionHistoryResponse, error) {
	if q.HostID != 0 {
		if err := s.hostExists(ctx, q.HostID); err != nil {
			return ConditionHistoryResponse{}, err
		}
	}

	since, until, err := eventWindow(q.Since, q.Until, now)
	if err != nil {
		return ConditionHistoryResponse{}, err
	}
	if since.Before(now.Add(-conditionRetention)) {
		return ConditionHistoryResponse{}, fmt.Errorf(
			"%w: since is too far back, condition history is kept 90 days", ErrInvalid)
	}
	severities, err := severitiesFrom(q.Severity)
	if err != nil {
		return ConditionHistoryResponse{}, err
	}

	// NULL means "no filter", as in Events.
	var hostFilter *int32
	if q.HostID != 0 {
		hostFilter = &q.HostID
	}
	var kindFilter *string
	if q.Kind != "" {
		kindFilter = &q.Kind
	}

	rows, err := s.pool.Query(ctx, `
		SELECT c.id, c.host_id, coalesce(h.hostname, ''), c.kind, c.subject, c.severity,
		       c.opened_ts, c.opened_at_least, c.resolved_ts, c.resolved_reason, c.detail
		  FROM host_conditions c
		  JOIN hosts h ON h.id = c.host_id
		 WHERE c.opened_ts <= $2
		   AND (c.resolved_ts IS NULL OR c.resolved_ts >= $1)
		   AND ($3::integer IS NULL OR c.host_id = $3)
		   AND ($4::text IS NULL OR c.kind = $4)
		   AND ($5::text[] IS NULL OR c.severity = ANY($5))
		 ORDER BY c.opened_ts DESC, c.id DESC
		 LIMIT $6`, since, until, hostFilter, kindFilter, severities, eventLimit(q.Limit))
	if err != nil {
		return ConditionHistoryResponse{}, fmt.Errorf("query condition history: %w", err)
	}
	defer rows.Close()

	out := ConditionHistoryResponse{
		Conditions: []ConditionRecord{}, Since: since.UTC(), Until: until.UTC(),
	}
	for rows.Next() {
		var c ConditionRecord
		if err := rows.Scan(&c.ID, &c.HostID, &c.Hostname, &c.Kind, &c.Subject, &c.Severity,
			&c.OpenedTS, &c.OpenedAtLeast, &c.ResolvedTS, &c.ResolvedReason, &c.Detail); err != nil {
			return ConditionHistoryResponse{}, fmt.Errorf("scan condition record: %w", err)
		}
		out.Conditions = append(out.Conditions, c)
	}
	if err := rows.Err(); err != nil {
		return ConditionHistoryResponse{}, fmt.Errorf("read condition history: %w", err)
	}
	return out, nil
}

// subjectIsStale applies the same window the scan applies, against the host's
// OWN last_seen rather than the wall clock.
//
// The comparison has to match the scan's or the page and the engine disagree
// about which readings are current -- and the host's clock is the reference for
// the reason conditions.DriveIsCurrent gives: an agent with a skewed clock
// would otherwise lose its whole inventory to a fact about its NTP config.
//
// A subject with no reading at all is NOT stale. It is a condition whose kind
// has no subject to measure, or one whose subject row has not landed yet;
// neither is "measured, long ago", and marking it would put "not measured
// since" on a row that never claimed a measurement.
func subjectIsStale(kind string, measured, lastSeen *time.Time) bool {
	if measured == nil || lastSeen == nil {
		return false
	}
	switch kind {
	case conditions.KindDisk, conditions.KindArray, conditions.KindStuckTasks:
		return lastSeen.Sub(*measured) > conditions.StaleAfter
	case conditions.KindDrive:
		return lastSeen.Sub(*measured) > conditions.DriveStaleAfter
	default:
		// Temperature, on the window scanSensors reads its current reading
		// from: a reading older than that is the same "measured, long ago" a
		// stale mount is, and one inside it is what the scan just judged.
		//
		// Without this the row keeps quoting a temperature as though it were
		// current. scanSensors deliberately marks a sensor that stopped
		// reporting UNJUDGED rather than vanished -- a collector that failed
		// for one pass looks exactly like a drive that was pulled -- so the
		// condition stays open and the fleet page goes on printing the last
		// number anybody saw, with nothing saying how old it is.
		//
		// `processes` and `load` are NOT here, for the reason the comment on
		// the query gives: their subject IS the host, so their staleness is
		// the host's own silence and the `silent` condition already says it in
		// full. A second "not measured since" on the load row underneath would
		// be the same fact twice.
		if kind == conditions.KindTemperature {
			return lastSeen.Sub(*measured) > conditions.CurrentWindow
		}
		return false
	}
}
