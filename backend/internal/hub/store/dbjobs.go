package store

import (
	"context"
	"fmt"
	"time"

	"github.com/trick77/netra/internal/hub/dbjobs"
)

// OverdueJobs returns the scheduled jobs whose last success is more than an
// hour later than their schedule asks for. See dbjobs.Store.
//
// Judged on the last success, not on last_run_status: the status is NULL while
// a job runs, and a job the scheduler no longer starts keeps its old 'Success'.
//
// A job that never succeeded has no such moment, so three runs without success
// count instead. Not total_failures, which leaves out runs whose worker
// crashed. One that never ran is not reported: nothing says since when it
// should have. Telemetry is left out: it needs the internet and nothing here
// depends on it.
//
// Only an error since the last success is given as the reason. An older one is
// solved, and naming it would hide that the scheduler has stopped.
func (s *Store) OverdueJobs(ctx context.Context, now time.Time) ([]dbjobs.Job, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT j.job_id, j.proc_name::text,
		       coalesce(j.hypertable_name, '')::text,
		       nullif(st.last_successful_finish, '-infinity'),
		       coalesce(e.err_message, '')
		  FROM timescaledb_information.jobs j
		  JOIN timescaledb_information.job_stats st ON st.job_id = j.job_id
		  LEFT JOIN LATERAL (
		       SELECT err_message FROM timescaledb_information.job_errors
		        WHERE job_id = j.job_id
		          AND start_time > coalesce(st.last_successful_finish, '-infinity')
		        ORDER BY start_time DESC LIMIT 1) e ON true
		 WHERE j.scheduled
		   AND j.proc_name <> 'policy_telemetry'
		   AND CASE WHEN st.last_successful_finish > '-infinity'
		            THEN st.last_successful_finish < $1::timestamptz - j.schedule_interval - interval '1 hour'
		            ELSE st.total_runs - st.total_successes >= 3
		       END
		 ORDER BY j.job_id`, now)
	if err != nil {
		return nil, fmt.Errorf("query overdue jobs: %w", err)
	}
	defer rows.Close()

	var out []dbjobs.Job
	for rows.Next() {
		var j dbjobs.Job
		if err := rows.Scan(&j.ID, &j.Proc, &j.Target, &j.LastSuccess, &j.LastError); err != nil {
			return nil, fmt.Errorf("scan overdue job: %w", err)
		}
		out = append(out, j)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("read overdue jobs: %w", err)
	}
	return out, nil
}
