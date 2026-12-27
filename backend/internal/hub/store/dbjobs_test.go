package store

import (
	"testing"
	"time"

	"github.com/trick77/ship/kit/waittest"

	"github.com/trick77/netra/internal/hub/dbjobs"
)

// Real runs by the real scheduler: the columns this reads are written by it
// alone.
func TestIntegrationOverdueJobs(t *testing.T) {
	s := OpenTest(t)
	ctx := t.Context()

	var good, bad, idle int32
	if _, err := s.pool.Exec(ctx, `
		CREATE PROCEDURE job_good(job_id int, config jsonb) LANGUAGE plpgsql AS $$ BEGIN END $$;
		CREATE PROCEDURE job_bad(job_id int, config jsonb) LANGUAGE plpgsql AS
			$$ BEGIN RAISE EXCEPTION 'broken by the test'; END $$;
		CREATE SEQUENCE flaky_runs;
		CREATE PROCEDURE job_flaky(job_id int, config jsonb) LANGUAGE plpgsql AS
			$$ BEGIN IF nextval('flaky_runs') = 1 THEN RAISE EXCEPTION 'solved since'; END IF; END $$`); err != nil {
		t.Fatal(err)
	}
	var flaky int32
	if err := s.pool.QueryRow(ctx, `SELECT add_job('job_flaky', INTERVAL '1 second')`).Scan(&flaky); err != nil {
		t.Fatal(err)
	}
	if err := s.pool.QueryRow(ctx, `
		SELECT add_job('job_good', INTERVAL '1 day'),
		       add_job('job_bad', INTERVAL '1 second'),
		       add_job('job_good', INTERVAL '1 day', initial_start => now() + INTERVAL '10 days')`).
		Scan(&good, &bad, &idle); err != nil {
		t.Fatal(err)
	}
	// One real rollup, for the name a reader knows it by.
	var rollup int32
	if err := s.pool.QueryRow(ctx, `
		SELECT (alter_job(job_id, scheduled => true, next_start => now())).job_id
		  FROM timescaledb_information.jobs
		 WHERE hypertable_name = 'host_samples_5m'
		   AND proc_name = 'policy_refresh_continuous_aggregate'`).Scan(&rollup); err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `SELECT _timescaledb_functions.start_background_workers()`); err != nil {
		t.Fatal(err)
	}

	waittest.For(t, "the scheduler to run the jobs", func() bool {
		var done bool
		if err := s.pool.QueryRow(ctx, `
			SELECT count(*) FILTER (WHERE job_id IN ($1, $2) AND total_successes > 0) = 2
			   AND count(*) FILTER (WHERE job_id = $3 AND total_failures >= 3) = 1
			   AND count(*) FILTER (WHERE job_id = $4 AND total_failures > 0 AND total_successes > 0) = 1
			  FROM timescaledb_information.job_stats`, good, rollup, bad, flaky).Scan(&done); err != nil {
			t.Fatal(err)
		}
		return done
	})

	at := func(now time.Time) map[int32]dbjobs.Job {
		t.Helper()
		jobs, err := s.OverdueJobs(ctx, now)
		if err != nil {
			t.Fatal(err)
		}
		got := map[int32]dbjobs.Job{}
		for _, j := range jobs {
			got[j.ID] = j
		}
		return got
	}

	now := time.Now()
	got := at(now)
	if len(got) != 1 || got[bad].Proc != "job_bad" || got[bad].LastSuccess != nil ||
		got[bad].LastError != "broken by the test" {
		t.Fatalf("now = %+v, want only the job that never succeeded", got)
	}

	// Two hours on, the five-minute rollup is late and the daily job is not.
	got = at(now.Add(2 * time.Hour))
	if len(got) != 3 || got[rollup].Target != "host_samples_5m" || got[rollup].LastSuccess == nil {
		t.Fatalf("in 2 h = %+v, want the rollup and the flaky job too", got)
	}
	if j := got[flaky]; j.LastSuccess == nil || j.LastError != "" {
		t.Errorf("flaky job = %+v, want no error from before its last success", j)
	}

	got = at(now.Add(26 * time.Hour))
	if _, late := got[good]; !late {
		t.Errorf("in 26 h = %+v, want the daily job too", got)
	}
	if _, late := got[idle]; late {
		t.Errorf("in 26 h = %+v, a job that never ran is not overdue", got)
	}
}
