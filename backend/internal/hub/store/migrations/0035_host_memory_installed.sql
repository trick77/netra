-- The physically present memory, in bytes. memory_total is MemTotal, which is
-- this minus what kernel and firmware reserve: right for a percentage, but no
-- machine is sold with it.
--
-- NULL: not known. The agent predates the field, or its kernel does not say.
ALTER TABLE hosts
    ADD COLUMN IF NOT EXISTS memory_installed BIGINT;

-- Make every agent say it again, as in 0009: one upgraded before the hub has
-- sent the size already, and its stored hash would match forever.
UPDATE hosts SET metadata_hash = NULL;
