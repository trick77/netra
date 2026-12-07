package store

import (
	"context"
	"fmt"
	"math"
	"time"

	"github.com/trick77/netra/internal/hub/conditions"
)

// The deviation scans: temperature, process count and load average, judged
// against each subject's own baseline rather than a constant.
//
// WHY THESE READ A SAMPLE TABLE WHEN EVERY OTHER SCAN READS A GAUGE.
// scanHosts has host_current, scanFilesystems has filesystem_current, and both
// are one row per subject that ingest overwrites. Sensors have no such table,
// and host_current carries neither processes_total nor load5 -- it holds ten
// columns chosen for the fleet page, and those are not among them. So the
// current reading comes from a DISTINCT ON over the last few minutes of the
// hypertable instead. Both tables are chunked by day, so the range predicate
// touches exactly one chunk, and the alternative was three more gauge tables
// and the ingest writes to keep them true.
//
// conditions.CurrentWindow is how far back that look goes. The staleness check
// below does not rely on it, because a window is not a judgement about whether
// a subject is still there.

// lastBusySQL is the newest instant in (ts - tail, ts] at which host `host` was
// busy, as a timestamptz SQL expression, NULL for none: a sample where some
// core was at or over conditions.BusyCore. conditions.gated decides from it
// whether a reading is judged as a busy one.
//
// A host with no per-core rows in that window -- an agent that does not send
// them -- is judged on host_samples.cpu_total against the same threshold
// instead. That is coarser: a host-wide average, so one pegged core on a
// many-core host does not count. A host with neither is never busy, and keeps
// the learned band.
//
// `tail` and `threshold` are the placeholders the caller binds to BusyTail and
// BusyCore. Every lookup is a range scan on the (host_id, ts, ...) primary
// keys. Kept in the SELECT list rather than a LATERAL join so that, under the
// fold's ORDER BY ... LIMIT, it is evaluated for the rows returned only.
func lastBusySQL(host, ts, tail, threshold string) string {
	return fmt.Sprintf(`CASE WHEN EXISTS (
		           SELECT 1 FROM cpu_core_samples c
		            WHERE c.host_id = %[1]s
		              AND c.ts >  %[2]s - %[3]s::interval
		              AND c.ts <= %[2]s)
		       THEN (SELECT max(c.ts) FROM cpu_core_samples c
		              WHERE c.host_id = %[1]s
		                AND c.ts >  %[2]s - %[3]s::interval
		                AND c.ts <= %[2]s
		                AND c.busy >= %[4]s)
		       ELSE (SELECT max(hs.ts) FROM host_samples hs
		              WHERE hs.host_id = %[1]s
		                AND hs.ts >  %[2]s - %[3]s::interval
		                AND hs.ts <= %[2]s
		                AND hs.cpu_total >= %[4]s)
		       END`, host, ts, tail, threshold)
}

// loadCPUSQL is the CPU side of one load reading, as two SQL expressions for a
// SELECT list: the ages in seconds before `ts` and the cpu_total less
// cpu_steal of host `host`'s samples in (ts - window, ts], oldest first, NULL
// cpu_total skipped; NULL arrays for none. `window` is the placeholder bound
// to conditions.LoadExplainWindow. loadReading turns them into the judged
// value.
//
// Steal comes off because cpu_total is busy time over every jiffy, steal
// included (collector/cpu.go), and cpu_steal is a share of the same jiffies: a
// task waiting for a CPU the hypervisor gave elsewhere is waiting, and must
// not be explained away as CPU in use.
//
// The fold and scanHostGauges both use it, so the bucket learns exactly what
// the judge compares. In the SELECT list rather than a LATERAL join for the
// reason lastBusySQL gives; two subqueries rather than one 2-D array so pgx
// scans plain []float64. Each is a range scan on the (host_id, ts) key.
func loadCPUSQL(host, ts, window string) string {
	sub := func(col string) string {
		return fmt.Sprintf(`(SELECT array_agg(%[1]s ORDER BY c.ts) FROM host_samples c
		         WHERE c.host_id = %[2]s
		           AND c.ts >  %[3]s - %[4]s::interval
		           AND c.ts <= %[3]s
		           AND c.cpu_total IS NOT NULL)`, col, host, ts, window)
	}
	return sub(fmt.Sprintf("extract(epoch FROM %s - c.ts)::double precision", ts)) +
		",\n\t\t       " + sub("GREATEST(c.cpu_total - COALESCE(c.cpu_steal, 0), 0)")
}

// loadReading is the value the load condition folds and judges for one load5
// reading, and the detail keys that say how it was reached. With a thread
// count and a CPU sample it is the part CPU in use does not explain
// (conditions.UnexplainedLoad), and the detail carries the raw load5 and the
// cores that explained the rest. With no thread count (NULL or 0) it is
// load5 itself and the detail is nil.
//
// ok is false for a thread count with no CPU sample in the window -- the first
// scrape after an agent start, before the CPU collector has a baseline. Raw
// load5 there is not the series the bucket learns: one raw 7 among unexplained
// readings near 0 would open a condition and teach the bucket. The fold skips
// such a reading and the judge leaves the subject unjudged.
//
// The one place both the fold and scanHostGauges compute it, from the columns
// loadCPUSQL returns.
func loadReading(load5 float64, threads *int32, agesS, cpuTotal []float64) (float64, map[string]any, bool) {
	if threads == nil || *threads <= 0 {
		return load5, nil, true
	}
	ages := make([]time.Duration, len(agesS))
	for i, s := range agesS {
		ages[i] = time.Duration(s * float64(time.Second))
	}
	cores, ok := conditions.ExplainedLoad(ages, cpuTotal, int(*threads))
	if !ok {
		return 0, nil, false
	}
	return conditions.UnexplainedLoad(load5, cores), map[string]any{
		"load":      load5,
		"explained": math.Round(cores*10) / 10,
	}, true
}

// scanSensors raises the temperature condition.
//
// EVERY KNOWN SENSOR IS ENUMERATED, not only the ones with a current reading,
// and that is the same decision scanFilesystems documents at length. A sensor
// absent from Seen while its host is reporting resolves as VANISHED -- at once,
// with no hysteresis, destroying the onset. A sensors collector that failed for
// one pass, or an agent whose hwmon read wedged, looks exactly like a drive
// that was pulled. So a sensor with no current reading is UNJUDGED and its
// condition is left alone, which takes the same trade scanFilesystems takes:
// a genuinely removed sensor leaves a stale condition open until someone
// dismisses it, rather than a wedged one being silently called recovered. The
// first is visible and wrong; the second is invisible and is a lie.
func (s *Store) scanSensors(ctx context.Context, scan *conditions.Scan,
	open map[conditions.Key]bool) error {
	rows, err := s.pool.Query(ctx, `
		WITH latest AS (
			SELECT DISTINCT ON (host_id, sensor_id)
			       host_id, sensor_id, temp, ts
			  FROM sensor_samples
			 WHERE ts >= now() - $1::interval
			   AND temp IS NOT NULL
			 ORDER BY host_id, sensor_id, ts DESC
		)
		SELECT sen.host_id,
		       netra_sensor_subject(sen.chip, sen.label, sen.instance),
		       sen.chip,
		       sen.limit_high, sen.limit_high_crit,
		       l.temp, l.ts,
		       eh.slow, e.fast, eh.var, e.first_ts, e.updated_ts,
		       eh.weight, eh.exc, e.excursion_since,
		       `+lastBusySQL("l.host_id", "l.ts", "$3", "$4")+`
		  FROM sensors sen
		  LEFT JOIN latest l
		         ON l.sensor_id = sen.id AND l.host_id = sen.host_id
		  LEFT JOIN metric_ewma e
		         ON e.host_id = sen.host_id
		        AND e.kind    = $2
		        AND e.subject = netra_sensor_subject(sen.chip, sen.label, sen.instance)
		  -- Only the bucket for the hour the current reading was taken in,
		  -- which is the only one this pass judges against. AT TIME ZONE 'UTC'
		  -- rather than a bare EXTRACT, because EXTRACT on a timestamptz reads
		  -- the session's TimeZone and the fold stamps the hour in UTC -- a
		  -- server running in CET would otherwise look up a bucket two hours
		  -- from the one that was written.
		  LEFT JOIN metric_ewma_hour eh
		         ON eh.host_id = e.host_id
		        AND eh.kind    = e.kind
		        AND eh.subject = e.subject
		        AND eh.hour    = EXTRACT(HOUR FROM l.ts AT TIME ZONE 'UTC')::smallint
		 WHERE sen.kind = 'temperature'`,
		conditions.CurrentWindow, conditions.KindTemperature,
		conditions.BusyTail, conditions.BusyCore)
	if err != nil {
		return fmt.Errorf("query sensors: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var hostID int32
		var subject, chip string
		var limitHigh, limitCrit, temp, slow, fast, variance, weight, exc *float64
		var readingTS, firstTS, updatedTS, excursion *time.Time
		var lastBusy *time.Time

		if err := rows.Scan(&hostID, &subject, &chip, &limitHigh, &limitCrit,
			&temp, &readingTS, &slow, &fast, &variance, &firstTS, &updatedTS,
			&weight, &exc, &excursion, &lastBusy); err != nil {
			return fmt.Errorf("scan sensor: %w", err)
		}

		key := conditions.Key{HostID: hostID, Kind: conditions.KindTemperature, Subject: subject}

		conditions.JudgeDeviation(scan, key, conditions.DeviationInput{
			Value:     temp,
			ReadingTS: readingTS,
			State:     ewmaOf(hourOf(readingTS), slow, fast, variance, weight, exc, firstTS, updatedTS, excursion),
			IsOpen:    open[key],
			Rule:      conditions.RuleFor(conditions.KindTemperature, chip),
			Limits:    conditions.Limits{High: limitHigh, HighCrit: limitCrit},
			LastBusy:  deref(lastBusy),
			Detail:    map[string]any{"chip": chip},
		})
	}
	return rows.Err()
}

// scanHostGauges raises the processes and load conditions.
//
// One query for both, because they come from the same row and the same
// staleness question answers for each. They are still two independent
// judgements: a kernel that reports a process count and no load average must
// have the first judged and the second left alone, never both suppressed
// because one column was NULL.
func (s *Store) scanHostGauges(ctx context.Context, scan *conditions.Scan,
	open map[conditions.Key]bool) error {
	rows, err := s.pool.Query(ctx, `
		WITH latest AS (
			SELECT DISTINCT ON (host_id)
			       host_id, processes_total, load5, ts
			  FROM host_samples
			 WHERE ts >= now() - $1::interval
			 ORDER BY host_id, ts DESC
		)
		SELECT h.id,
		       l.processes_total, l.load5, l.ts,
		       ehp.slow, ep.fast, ehp.var, ep.first_ts, ep.updated_ts,
		       ehp.weight, ehp.exc, ep.excursion_since,
		       ehl.slow, el.fast, ehl.var, el.first_ts, el.updated_ts,
		       ehl.weight, ehl.exc, el.excursion_since,
		       md.syncing,
		       h.threads,
		       `+loadCPUSQL("l.host_id", "l.ts", "$4")+`
		  FROM hosts h
		  LEFT JOIN latest l ON l.host_id = h.id
		  -- The md arrays at work right now. A check or a rebuild parks
		  -- threads in uninterruptible I/O wait, which Linux counts into the
		  -- load average, so a monthly scrub opens a load condition on the
		  -- quietest CPU. Said beside the load, not instead of it: the load is
		  -- still real. Only a fresh snapshot counts, so a host that stopped
		  -- reporting mid-check does not claim one forever.
		  LEFT JOIN LATERAL (
		       SELECT array_agg(m.name || ' ' || m.sync_action ORDER BY m.name) AS syncing
		         FROM md_arrays m
		        WHERE m.host_id = h.id
		          AND m.sync_action NOT IN ('', 'idle', 'frozen')
		          AND m.ts >= now() - $1::interval
		  ) md ON TRUE
		  LEFT JOIN metric_ewma ep
		         ON ep.host_id = h.id AND ep.kind = $2 AND ep.subject = ''
		  LEFT JOIN metric_ewma el
		         ON el.host_id = h.id AND el.kind = $3 AND el.subject = ''
		  -- See the note in scanSensors on AT TIME ZONE 'UTC'.
		  LEFT JOIN metric_ewma_hour ehp
		         ON ehp.host_id = h.id AND ehp.kind = $2 AND ehp.subject = ''
		        AND ehp.hour = EXTRACT(HOUR FROM l.ts AT TIME ZONE 'UTC')::smallint
		  LEFT JOIN metric_ewma_hour ehl
		         ON ehl.host_id = h.id AND ehl.kind = $3 AND ehl.subject = ''
		        AND ehl.hour = EXTRACT(HOUR FROM l.ts AT TIME ZONE 'UTC')::smallint`,
		conditions.CurrentWindow, conditions.KindProcesses, conditions.KindLoad,
		conditions.LoadExplainWindow)
	if err != nil {
		return fmt.Errorf("query host gauges: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var hostID int32
		var procs *int
		var load *float64
		var readingTS *time.Time
		var pSlow, pFast, pVar, pWeight, pExc, lSlow, lFast, lVar, lWeight, lExc *float64
		var pFirst, pUpdated, pExcursion *time.Time
		var lFirst, lUpdated, lExcursion *time.Time
		var mdSyncing []string
		var threads *int32
		var cpuAges, cpuTotal []float64

		if err := rows.Scan(&hostID, &procs, &load, &readingTS,
			&pSlow, &pFast, &pVar, &pFirst, &pUpdated, &pWeight, &pExc, &pExcursion,
			&lSlow, &lFast, &lVar, &lFirst, &lUpdated, &lWeight, &lExc, &lExcursion,
			&mdSyncing, &threads, &cpuAges, &cpuTotal); err != nil {
			return fmt.Errorf("scan host gauge: %w", err)
		}

		var procValue *float64
		if procs != nil {
			v := float64(*procs)
			procValue = &v
		}

		procKey := conditions.Key{HostID: hostID, Kind: conditions.KindProcesses}
		conditions.JudgeDeviation(scan, procKey, conditions.DeviationInput{
			Value:     procValue,
			ReadingTS: readingTS,
			State:     ewmaOf(hourOf(readingTS), pSlow, pFast, pVar, pWeight, pExc, pFirst, pUpdated, pExcursion),
			IsOpen:    open[procKey],
			Rule:      conditions.RuleFor(conditions.KindProcesses, ""),
		})

		// Load is judged on the part CPU in use does not explain, computed
		// exactly as the fold computed it (loadReading). A reading with no CPU
		// side yet passes no value: unjudged, as the fold skipped it.
		detail := mdSyncDetail(mdSyncing)
		var loadValue *float64
		if load != nil {
			v, explained, ok := loadReading(*load, threads, cpuAges, cpuTotal)
			if ok {
				loadValue = &v
			}
			if explained != nil {
				if detail == nil {
					detail = map[string]any{}
				}
				for k, x := range explained {
					detail[k] = x
				}
			}
		}

		loadKey := conditions.Key{HostID: hostID, Kind: conditions.KindLoad}
		conditions.JudgeDeviation(scan, loadKey, conditions.DeviationInput{
			Value:     loadValue,
			ReadingTS: readingTS,
			State:     ewmaOf(hourOf(readingTS), lSlow, lFast, lVar, lWeight, lExc, lFirst, lUpdated, lExcursion),
			IsOpen:    open[loadKey],
			Rule:      conditions.RuleFor(conditions.KindLoad, ""),
			Detail:    detail,
		})
	}
	return rows.Err()
}

// mdSyncDetail is the load condition's md_sync key: the arrays at work, as
// "md1 check". nil when none is, so the detail carries no empty list.
func mdSyncDetail(syncing []string) map[string]any {
	if len(syncing) == 0 {
		return nil
	}
	return map[string]any{"md_sync": syncing}
}

// ewmaOf rebuilds one subject's state from its LEFT JOINed columns.
//
// The first five are NULL together or none are -- they come from one row -- so a
// single nil check covers them, and a subject with no row comes back as the zero
// EWMA, which reports Seeded() false and is handled as "not watched yet".
//
// excursion is the exception: it is nullable IN the row, because a subject
// sitting inside its band has no excursion to record. It also has to be read
// and passed here, which is easy to leave out and silent when you do -- the
// suppression in conditions.JudgeDeviation is measured from it, so a zero value makes
// every departure look either brand new or infinitely old depending on which
// way the comparison falls. The CI failure that found this had both.
func ewmaOf(hour int, slow, fast, variance, weight, exc *float64,
	firstTS, updatedTS, excursion *time.Time) conditions.EWMA {
	if fast == nil || firstTS == nil || updatedTS == nil {
		return conditions.EWMA{}
	}
	e := conditions.EWMA{
		Fast: *fast, FirstTS: *firstTS, UpdatedTS: *updatedTS,
	}
	// The excursion is per subject, so it is carried even when the hour's
	// bucket is not: a CPU judged under load needs no bucket, and without its
	// clock it could never pass OpenFor.
	if excursion != nil {
		e.ExcursionSince = *excursion
	}
	if slow == nil || variance == nil || weight == nil || exc == nil {
		// The subject is watched but this HOUR is not: a state seeded less than
		// a day ago has most of its buckets empty. Returned with the
		// per-subject half intact so the span gate still sees the real history,
		// and with the bucket unseeded so conditions.JudgeDeviation files it unjudged --
		// not healthy, because nothing is known about this hour yet.
		return e
	}
	// Only the bucket for the reading's own hour is read back, because only
	// that one is judged against. Its index is not stored on the bucket, so the
	// caller passes it and the slot is filled directly.
	if hour >= 0 && hour < conditions.Buckets {
		e.Hour[hour] = conditions.Bucket{Slow: *slow, Var: *variance, Weight: *weight, Exc: *exc}
	}
	return e
}

// deref is a nullable timestamp as the zero time for NULL.
func deref(ts *time.Time) time.Time {
	if ts == nil {
		return time.Time{}
	}
	return *ts
}

// hourOf is the bucket index for a reading, or -1 when there is no reading.
//
// -1 rather than 0, because 0 is midnight: a subject that did not report would
// otherwise be given midnight's bucket and judged against it. conditions.JudgeDeviation
// files a subject with no reading as unjudged before the bucket is consulted, so
// this only has to be a value that cannot be mistaken for an hour.
func hourOf(ts *time.Time) int {
	if ts == nil {
		return -1
	}
	return conditions.HourOf(*ts)
}
