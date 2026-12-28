-- A host that is not always on: a laptop, a lab box, a machine that is shut
-- down at night. The operator sets it; the agent cannot know.
--
-- For such a host going quiet is normal, so the hub opens neither `silent` nor
-- `sporadic` on it and logs info `presence` events instead. Everything else is
-- judged as usual. Default false: a host is expected up until someone says not.
ALTER TABLE hosts
    ADD COLUMN IF NOT EXISTS intermittent BOOLEAN NOT NULL DEFAULT false;
