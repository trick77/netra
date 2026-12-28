package admin

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/trick77/netra/internal/hub/auth"
)

// MaxAPITokenName bounds an API token's name, in characters.
const MaxAPITokenName = 64

// CreateAPIToken mints a read-only API token and returns it with its secret,
// which exists nowhere else afterwards. expiresInDays is 0 for never.
func (s *Service) CreateAPIToken(ctx context.Context, name string, expiresInDays int, now time.Time) (
	token APIToken, secret string, err error) {
	name = strings.TrimSpace(name)
	if n := utf8.RuneCountInString(name); n < 1 || n > MaxAPITokenName {
		return APIToken{}, "", fmt.Errorf("%w: name must be 1 to %d characters", ErrInvalid, MaxAPITokenName)
	}
	var expires *time.Time
	switch expiresInDays {
	case 0:
	case 30, 90:
		at := now.Add(time.Duration(expiresInDays) * 24 * time.Hour)
		expires = &at
	default:
		return APIToken{}, "", fmt.Errorf("%w: expiresInDays must be 0 (never), 30 or 90", ErrInvalid)
	}

	secret, hash, err := auth.MintAPI()
	if err != nil {
		return APIToken{}, "", fmt.Errorf("mint api token: %w", err)
	}
	err = s.pool.QueryRow(ctx, `
		INSERT INTO api_tokens (name, token_hash, prefix, created_at, expires_at)
		VALUES ($1, $2, $3, $4, $5)
		RETURNING id, name, prefix, created_at, expires_at, last_used_at`,
		name, hash, auth.ShownAPIPrefix(secret), now, expires).
		Scan(&token.ID, &token.Name, &token.Prefix, &token.CreatedAt, &token.ExpiresAt, &token.LastUsedAt)
	if err != nil {
		return APIToken{}, "", fmt.Errorf("insert api token: %w", err)
	}
	slog.InfoContext(ctx, "api token created", "id", token.ID, "name", token.Name, "prefix", token.Prefix)
	return token, secret, nil
}

// ListAPITokens returns every API token, newest first, expired ones included.
func (s *Service) ListAPITokens(ctx context.Context) ([]APIToken, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, name, prefix, created_at, expires_at, last_used_at
		  FROM api_tokens
		 ORDER BY created_at DESC, id DESC`)
	if err != nil {
		return nil, fmt.Errorf("query api tokens: %w", err)
	}
	defer rows.Close()

	out := []APIToken{}
	for rows.Next() {
		var t APIToken
		if err := rows.Scan(&t.ID, &t.Name, &t.Prefix, &t.CreatedAt, &t.ExpiresAt, &t.LastUsedAt); err != nil {
			return nil, fmt.Errorf("scan api token: %w", err)
		}
		out = append(out, t)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("read api tokens: %w", err)
	}
	return out, nil
}

// DeleteAPIToken revokes an API token. Nothing caches one, so its next request
// is refused.
func (s *Service) DeleteAPIToken(ctx context.Context, id int32) error {
	// RETURNING, because once the row is gone the log line is the only place
	// that still says which token this was.
	var name, prefix string
	err := s.pool.QueryRow(ctx,
		`DELETE FROM api_tokens WHERE id = $1 RETURNING name, prefix`, id).Scan(&name, &prefix)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return fmt.Errorf("delete api token: %w", err)
	}
	slog.InfoContext(ctx, "api token revoked", "id", id, "name", name, "prefix", prefix)
	return nil
}
