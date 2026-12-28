// Package auth mints and verifies the hub's bearer tokens: the ones its agents
// report with, and the read-only API tokens scripts ask with.
package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/trick77/ship/kit/logging"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// TokenPrefix marks a netra agent token so a leaked one is identifiable.
const TokenPrefix = "nta_"

// APITokenPrefix marks a read-only API token, so a leaked one is identifiable
// and the router can tell it from the admin token without a lookup.
const APITokenPrefix = "api_"

// shownAPIPrefixLen is how much of an API token is stored in the clear and
// logged: APITokenPrefix and four characters more. Enough to tell two tokens
// apart, and no help in guessing the 39 that follow.
const shownAPIPrefixLen = len(APITokenPrefix) + 4

// apiTokenTouchEvery is how old a recorded use must be before it is written
// again. A client polling the hub must not turn every read into a write, and
// nobody needs to know the second a token was last used.
const apiTokenTouchEvery = time.Minute

// ErrUnauthorized is returned for any authentication failure. It is
// deliberately opaque: the caller must not learn whether the host exists.
var ErrUnauthorized = errors.New("unauthorized")

// ErrAPITokenExpired is an ErrUnauthorized that names its reason, for the
// hub's log only: the caller is told no more than for an unknown token.
var ErrAPITokenExpired = fmt.Errorf("%w: api token expired", ErrUnauthorized)

// Mint generates a new agent token, returning the plaintext (shown to the
// operator exactly once) and the hash to store.
func Mint() (string, []byte, error) {
	return mint(TokenPrefix)
}

// MintAPI is Mint for a read-only API token.
func MintAPI() (plain string, hash []byte, err error) {
	return mint(APITokenPrefix)
}

func mint(prefix string) (string, []byte, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", nil, fmt.Errorf("read random: %w", err)
	}
	plain := prefix + base64.RawURLEncoding.EncodeToString(raw)
	return plain, Hash(plain), nil
}

// ShownAPIPrefix is the part of an API token that may be stored in the clear
// and logged. It takes whatever a caller presented, however short.
func ShownAPIPrefix(plain string) string {
	return plain[:min(len(plain), shownAPIPrefixLen)]
}

// Hash reduces a token to the value stored in the database. Tokens are high
// entropy random strings, so a plain SHA-256 is appropriate — a slow KDF
// would only add per-request cost against an unguessable secret.
func Hash(plain string) []byte {
	sum := sha256.Sum256([]byte(plain))
	return sum[:]
}

// Authenticator resolves bearer tokens: an agent's to its host id, an API
// token to its own id.
type Authenticator struct {
	pool *pgxpool.Pool
}

// NewAuthenticator builds an Authenticator over the given pool.
func NewAuthenticator(pool *pgxpool.Pool) *Authenticator {
	return &Authenticator{pool: pool}
}

// Authenticate returns the host id owning the token, or ErrUnauthorized.
func (a *Authenticator) Authenticate(ctx context.Context, bearer string) (int32, error) {
	if bearer == "" {
		return 0, ErrUnauthorized
	}

	want := Hash(bearer)

	var (
		hostID int32
		stored []byte
	)
	err := a.pool.QueryRow(ctx,
		`SELECT host_id, token_hash FROM tokens WHERE token_hash = $1`,
		want).Scan(&hostID, &stored)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, ErrUnauthorized
	}
	if err != nil {
		return 0, fmt.Errorf("lookup token: %w", err)
	}

	// The lookup already matched on equality; the constant-time compare guards
	// against a future change that widens the query.
	if subtle.ConstantTimeCompare(stored, want) != 1 {
		return 0, ErrUnauthorized
	}

	// last_used_at is bookkeeping. A failed write must not deny an agent that
	// presented a valid token, so this logs and carries on.
	if _, err := a.pool.Exec(ctx,
		`UPDATE tokens SET last_used_at = now() WHERE token_hash = $1`, want); err != nil {
		slog.Warn("could not update token last_used_at", logging.Err(err))
	}

	return hostID, nil
}

// AuthenticateAPI returns the id of the API token, or ErrUnauthorized when it
// is unknown or expired at now. A revoked token has no row, so it is unknown;
// every call asks the database, so a revoke holds from the next request on.
func (a *Authenticator) AuthenticateAPI(ctx context.Context, bearer string, now time.Time) (int32, error) {
	if bearer == "" {
		return 0, ErrUnauthorized
	}

	var (
		id              int32
		expires, lastAt *time.Time
	)
	err := a.pool.QueryRow(ctx,
		`SELECT id, expires_at, last_used_at FROM api_tokens WHERE token_hash = $1`,
		Hash(bearer)).Scan(&id, &expires, &lastAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, ErrUnauthorized
	}
	if err != nil {
		return 0, fmt.Errorf("lookup api token: %w", err)
	}
	if expires != nil && !now.Before(*expires) {
		return 0, ErrAPITokenExpired
	}

	if lastAt != nil && now.Sub(*lastAt) < apiTokenTouchEvery {
		return id, nil
	}
	// Bookkeeping, as in Authenticate: a failed write must not deny a valid
	// token. The condition is repeated in the statement for requests that
	// arrive together: all of them read the old value, one of them writes.
	if _, err := a.pool.Exec(ctx, `
		UPDATE api_tokens SET last_used_at = $2
		 WHERE id = $1 AND (last_used_at IS NULL OR last_used_at <= $3)`,
		id, now, now.Add(-apiTokenTouchEvery)); err != nil {
		slog.WarnContext(ctx, "could not update api token last_used_at", "id", id, logging.Err(err))
	}
	return id, nil
}
