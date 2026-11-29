-- One row per md sync (check, repair, resync, recover, reshape), written by
-- ApplyMdSnapshot as sync_action changes.
--
-- md_arrays keeps the level and no history, and the mdraid events carry the
-- transitions without the figures: a check's mismatch count exists only at
-- the scrape after it ends, and the kernel resets it when the next one
-- starts. This keeps that count, so the Arrays table can draw it over months
-- and say when the last check ran and whether it finished.
--
-- started_at is the first scrape that saw the sync, so up to one scrape late.
-- done/total/speed_kib are the latest reading (taken at read_at) while it
-- runs, the last one once it ended: whether it finished is judged from them
-- and from how long before the end that reading was (completed). Both
-- completed and mismatch_cnt stay NULL while it runs.
--
-- A check run in slices (Debian's mdcheck: a few hours a night, resumed from
-- sync_min) is ONE row: a check or repair that starts where the array's last
-- unfinished one of the same kind stopped reopens that row. The kernel zeroes
-- mismatch_cnt at every start, so each slice's count is added to carried,
-- and active_s adds up the time md actually spent, slice by slice from
-- resumed_at.
CREATE TABLE IF NOT EXISTS md_syncs (
    host_id      INTEGER     NOT NULL REFERENCES hosts (id) ON DELETE CASCADE,
    name         TEXT        NOT NULL,
    action       TEXT        NOT NULL,
    started_at   TIMESTAMPTZ NOT NULL,
    ended_at     TIMESTAMPTZ,
    resumed_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    active_s     BIGINT      NOT NULL DEFAULT 0,
    read_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    done         BIGINT,
    total        BIGINT,
    speed_kib    BIGINT,
    completed    BOOLEAN,
    carried      BIGINT      NOT NULL DEFAULT 0,
    mismatch_cnt BIGINT,
    PRIMARY KEY (host_id, name, started_at)
);

-- At most one open sync per array: md runs one at a time.
CREATE UNIQUE INDEX IF NOT EXISTS md_syncs_open_idx
    ON md_syncs (host_id, name) WHERE ended_at IS NULL;

-- A check a month is a dozen rows a year per array, but a sync md keeps
-- pausing (frozen, then resumed) writes one per resume. 400 days: the
-- longest range the page offers is 12 months, and its step needs the check
-- before the window as well.
CREATE OR REPLACE PROCEDURE netra_prune_md_syncs(job_id INTEGER, config JSONB)
LANGUAGE plpgsql AS $$
DECLARE
    horizon INTERVAL := coalesce((config ->> 'retention')::INTERVAL, INTERVAL '400 days');
BEGIN
    DELETE FROM md_syncs WHERE ended_at < now() - horizon;
    COMMIT;
END;
$$;

-- add_job has no if_not_exists; the same DO-block guard 0001 and 0006 use.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM timescaledb_information.jobs
         WHERE proc_name = 'netra_prune_md_syncs'
    ) THEN
        PERFORM add_job('netra_prune_md_syncs', INTERVAL '1 day',
                        config => '{"retention": "400 days"}'::jsonb);
    END IF;
END;
$$;
