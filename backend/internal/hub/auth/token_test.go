package auth_test

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/trick77/netra/internal/hub/auth"
	"github.com/trick77/netra/internal/hub/store"
)

func TestMintProducesPrefixedTokenAndMatchingHash(t *testing.T) {
	plain, hash, err := auth.Mint()
	if err != nil {
		t.Fatalf("Mint: %v", err)
	}
	if !strings.HasPrefix(plain, "nta_") {
		t.Fatalf("token = %q, want the nta_ prefix", plain)
	}
	if len(hash) != 32 {
		t.Fatalf("len(hash) = %d, want 32", len(hash))
	}
	if !bytes.Equal(hash, auth.Hash(plain)) {
		t.Fatal("Hash(plain) does not match the hash returned by Mint")
	}
}

func TestMintIsUnique(t *testing.T) {
	a, _, err := auth.Mint()
	if err != nil {
		t.Fatalf("Mint: %v", err)
	}
	b, _, err := auth.Mint()
	if err != nil {
		t.Fatalf("Mint: %v", err)
	}
	if a == b {
		t.Fatal("two Mint calls produced the same token")
	}
}

// TestAuthenticateEmpty needs no database: the empty-bearer check short-
// circuits before the pool is touched, which this test also proves by
// passing a nil pool.
func TestAuthenticateEmpty(t *testing.T) {
	a := auth.NewAuthenticator(nil)
	if _, err := a.Authenticate(context.Background(), ""); !errors.Is(err, auth.ErrUnauthorized) {
		t.Fatalf("Authenticate(empty) error = %v, want ErrUnauthorized", err)
	}
}

func TestIntegrationAuthenticateResolvesHostID(t *testing.T) {
	ctx := context.Background()
	s := store.OpenTest(t)
	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	var hostID int32
	if err := s.Pool().QueryRow(ctx,
		`INSERT INTO hosts (hostname) VALUES ('h1') RETURNING id`).Scan(&hostID); err != nil {
		t.Fatalf("insert host: %v", err)
	}

	var hostID2 int32
	if err := s.Pool().QueryRow(ctx,
		`INSERT INTO hosts (hostname) VALUES ('h2') RETURNING id`).Scan(&hostID2); err != nil {
		t.Fatalf("insert second host: %v", err)
	}

	plain, hash, err := auth.Mint()
	if err != nil {
		t.Fatalf("Mint: %v", err)
	}
	if _, err := s.Pool().Exec(ctx,
		`INSERT INTO tokens (host_id, token_hash) VALUES ($1, $2)`, hostID, hash); err != nil {
		t.Fatalf("insert token: %v", err)
	}

	plain2, hash2, err := auth.Mint()
	if err != nil {
		t.Fatalf("Mint: %v", err)
	}
	if _, err := s.Pool().Exec(ctx,
		`INSERT INTO tokens (host_id, token_hash) VALUES ($1, $2)`, hostID2, hash2); err != nil {
		t.Fatalf("insert second token: %v", err)
	}

	a := auth.NewAuthenticator(s.Pool())

	got, err := a.Authenticate(ctx, plain)
	if err != nil {
		t.Fatalf("Authenticate: %v", err)
	}
	if got != hostID {
		t.Fatalf("host id = %d, want %d", got, hostID)
	}

	got2, err := a.Authenticate(ctx, plain2)
	if err != nil {
		t.Fatalf("Authenticate: %v", err)
	}
	if got2 != hostID2 {
		t.Fatalf("host id = %d, want %d", got2, hostID2)
	}
	if got2 == got {
		t.Fatalf("second token resolved to the first host: %d", got2)
	}

	var lastUsedAt *time.Time
	if err := s.Pool().QueryRow(ctx,
		`SELECT last_used_at FROM tokens WHERE token_hash = $1`, hash).Scan(&lastUsedAt); err != nil {
		t.Fatalf("select last_used_at: %v", err)
	}
	if lastUsedAt == nil {
		t.Fatal("last_used_at was not populated after a successful Authenticate")
	}

	if _, err := a.Authenticate(ctx, "nta_wrong"); !errors.Is(err, auth.ErrUnauthorized) {
		t.Fatalf("Authenticate(wrong) error = %v, want ErrUnauthorized", err)
	}
	if _, err := a.Authenticate(ctx, ""); !errors.Is(err, auth.ErrUnauthorized) {
		t.Fatalf("Authenticate(empty) error = %v, want ErrUnauthorized", err)
	}
}

func TestMintAPIProducesPrefixedTokenAndMatchingHash(t *testing.T) {
	plain, hash, err := auth.MintAPI()
	if err != nil {
		t.Fatalf("MintAPI: %v", err)
	}
	if !strings.HasPrefix(plain, "api_") || len(plain) != len("api_")+43 {
		t.Fatalf("token = %q, want api_ and 43 characters", plain)
	}
	if !bytes.Equal(hash, auth.Hash(plain)) {
		t.Fatal("Hash(plain) does not match the hash returned by MintAPI")
	}
	if got := auth.ShownAPIPrefix(plain); got != plain[:8] {
		t.Errorf("ShownAPIPrefix = %q, want %q", got, plain[:8])
	}
	// What a caller presents can be shorter than what is shown.
	if got := auth.ShownAPIPrefix("api_x"); got != "api_x" {
		t.Errorf("ShownAPIPrefix(api_x) = %q, want it unchanged", got)
	}
}

// apiTokenFixture stores one API token and returns the store it is in.
func apiTokenFixture(t *testing.T, expires *time.Time) (s *store.Store, plain string, id int32) {
	t.Helper()
	s = store.OpenTest(t)
	if err := s.Migrate(t.Context()); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	plain, hash, err := auth.MintAPI()
	if err != nil {
		t.Fatalf("MintAPI: %v", err)
	}
	if err := s.Pool().QueryRow(t.Context(), `
		INSERT INTO api_tokens (name, token_hash, prefix, created_at, expires_at)
		VALUES ('t', $1, $2, $3, $4) RETURNING id`,
		hash, auth.ShownAPIPrefix(plain), apiTokenEpoch, expires).Scan(&id); err != nil {
		t.Fatalf("insert api token: %v", err)
	}
	return s, plain, id
}

var apiTokenEpoch = time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)

func TestIntegrationAuthenticateAPI(t *testing.T) {
	expires := apiTokenEpoch.Add(time.Hour)
	s, plain, id := apiTokenFixture(t, &expires)
	a := auth.NewAuthenticator(s.Pool())

	got, err := a.AuthenticateAPI(t.Context(), plain, expires.Add(-time.Second))
	if err != nil || got != id {
		t.Fatalf("just before its expiry = %d, %v, want %d", got, err, id)
	}
	_, err = a.AuthenticateAPI(t.Context(), plain, expires)
	if !errors.Is(err, auth.ErrUnauthorized) || !errors.Is(err, auth.ErrAPITokenExpired) {
		t.Errorf("at its expiry: %v, want ErrAPITokenExpired, an ErrUnauthorized", err)
	}
	for _, bearer := range []string{"", "api_", "api_wrong"} {
		_, err := a.AuthenticateAPI(t.Context(), bearer, apiTokenEpoch)
		if !errors.Is(err, auth.ErrUnauthorized) || errors.Is(err, auth.ErrAPITokenExpired) {
			t.Errorf("%q: %v, want a plain ErrUnauthorized", bearer, err)
		}
	}

	// A database that cannot answer is no verdict on the token.
	s.Pool().Close()
	if _, err := a.AuthenticateAPI(t.Context(), plain, apiTokenEpoch); err == nil || errors.Is(err, auth.ErrUnauthorized) {
		t.Errorf("without a database: %v, want an error other than ErrUnauthorized", err)
	}
}

func TestIntegrationAuthenticateAPIRecordsUseOncePerMinute(t *testing.T) {
	s, plain, id := apiTokenFixture(t, nil)
	a := auth.NewAuthenticator(s.Pool())

	for _, step := range []struct{ at, want time.Duration }{
		{0, 0},
		{time.Second, 0},
		{time.Minute - time.Second, 0},
		{time.Minute, time.Minute},
		{time.Minute + time.Second, time.Minute},
	} {
		if _, err := a.AuthenticateAPI(t.Context(), plain, apiTokenEpoch.Add(step.at)); err != nil {
			t.Fatalf("at +%v: %v", step.at, err)
		}
		var used *time.Time
		if err := s.Pool().QueryRow(t.Context(),
			`SELECT last_used_at FROM api_tokens WHERE id = $1`, id).Scan(&used); err != nil {
			t.Fatalf("select last_used_at: %v", err)
		}
		if want := apiTokenEpoch.Add(step.want); used == nil || !used.Equal(want) {
			t.Errorf("used at +%v: last_used_at = %v, want %v", step.at, used, want)
		}
	}
}

// A use that cannot be recorded is no reason to turn a valid token away.
func TestIntegrationAuthenticateAPIAdmitsWhenTheUseCannotBeRecorded(t *testing.T) {
	s, plain, id := apiTokenFixture(t, nil)
	if _, err := s.Pool().Exec(t.Context(),
		`ALTER TABLE api_tokens ADD CONSTRAINT never_used CHECK (last_used_at IS NULL)`); err != nil {
		t.Fatalf("add constraint: %v", err)
	}
	got, err := auth.NewAuthenticator(s.Pool()).AuthenticateAPI(t.Context(), plain, apiTokenEpoch)
	if err != nil || got != id {
		t.Errorf("AuthenticateAPI = %d, %v, want %d", got, err, id)
	}
}
