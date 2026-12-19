-- The threads hanging on each host now, from the agent's StuckTaskSnapshot.
--
-- One row per host, replaced by every snapshot and no history: the stuck-tasks
-- condition and its events keep when it began and ended. A row with count 0 is
-- a host that was looked at and has none; no row is one whose agent cannot say.
--
-- since is when the longest-stuck of them stopped running, NULL with count 0.
-- tasks is jsonb because nothing queries a task, and names only the longest
-- stuck: [{"pid":812,"tid":815,"name":"io-worker"}, ...].
CREATE TABLE IF NOT EXISTS stuck_tasks (
    host_id INTEGER     PRIMARY KEY REFERENCES hosts (id) ON DELETE CASCADE,
    ts      TIMESTAMPTZ NOT NULL,
    count   INTEGER     NOT NULL,
    since   TIMESTAMPTZ,
    tasks   JSONB       NOT NULL DEFAULT '[]'
);
