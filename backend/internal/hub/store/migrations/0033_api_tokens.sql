-- API tokens: a read-only credential for scripts and agents that ask the hub
-- what is wrong.
--
-- Until now BACKEND_ADMIN_TOKEN was the only key to /api/v1, and it also
-- deletes hosts and rotates their tokens. One of these reads and nothing else,
-- and each caller gets its own, so one can be revoked without the others.
-- Being rows rather than derived from the admin token, they survive a rotation
-- of BACKEND_ADMIN_TOKEN.
--
-- token_hash: SHA-256 of the secret, which is shown once and never stored.
--
-- prefix: the first characters of the secret, kept in the clear so an operator
-- can tell which token a script holds.
--
-- expires_at: NULL never expires. An expired row stays, inert, until somebody
-- deletes it: the list should say why a script stopped working.
--
-- last_used_at: NULL was never used. Written at most once a minute.
CREATE TABLE IF NOT EXISTS api_tokens (
    id           INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name         TEXT NOT NULL,
    token_hash   BYTEA NOT NULL UNIQUE,
    prefix       TEXT NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL,
    expires_at   TIMESTAMPTZ,
    last_used_at TIMESTAMPTZ
);
