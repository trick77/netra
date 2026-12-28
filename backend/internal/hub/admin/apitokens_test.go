package admin_test

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/trick77/netra/internal/hub/admin"
	"github.com/trick77/netra/internal/hub/auth"
)

func TestAPITokenLifecycle(t *testing.T) {
	svc, s := newService(t)
	ctx := t.Context()
	now := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)

	if got, err := svc.ListAPITokens(ctx); err != nil || got == nil || len(got) != 0 {
		t.Fatalf("ListAPITokens on an empty hub = %v, %v, want an empty list", got, err)
	}

	first, secret, err := svc.CreateAPIToken(ctx, "  backup script ", 30, now)
	if err != nil {
		t.Fatalf("CreateAPIToken: %v", err)
	}
	if first.Name != "backup script" || first.Prefix != secret[:8] || !first.CreatedAt.Equal(now) ||
		first.LastUsedAt != nil {
		t.Errorf("token = %+v", first)
	}
	if want := now.Add(30 * 24 * time.Hour); first.ExpiresAt == nil || !first.ExpiresAt.Equal(want) {
		t.Errorf("ExpiresAt = %v, want %v", first.ExpiresAt, want)
	}
	if id, err := auth.NewAuthenticator(s.Pool()).AuthenticateAPI(ctx, secret, now); err != nil || id != first.ID {
		t.Errorf("the minted secret authenticates as %d, %v, want %d", id, err, first.ID)
	}

	second, _, err := svc.CreateAPIToken(ctx, "agent", 0, now.Add(time.Hour))
	if err != nil {
		t.Fatalf("CreateAPIToken: %v", err)
	}
	if second.ExpiresAt != nil {
		t.Errorf("a token for ever expires at %v", second.ExpiresAt)
	}

	list, err := svc.ListAPITokens(ctx)
	if err != nil {
		t.Fatalf("ListAPITokens: %v", err)
	}
	if len(list) != 2 || list[0].ID != second.ID || list[1].ID != first.ID {
		t.Fatalf("list = %+v, want the newest first", list)
	}
	if list[1].LastUsedAt == nil || !list[1].LastUsedAt.Equal(now) {
		t.Errorf("LastUsedAt = %v, want %v", list[1].LastUsedAt, now)
	}

	if err := svc.DeleteAPIToken(ctx, first.ID); err != nil {
		t.Fatalf("DeleteAPIToken: %v", err)
	}
	if err := svc.DeleteAPIToken(ctx, first.ID); !errors.Is(err, admin.ErrNotFound) {
		t.Errorf("second DeleteAPIToken = %v, want ErrNotFound", err)
	}
	if _, err := auth.NewAuthenticator(s.Pool()).AuthenticateAPI(ctx, secret, now); !errors.Is(err, auth.ErrUnauthorized) {
		t.Errorf("a revoked token: %v, want ErrUnauthorized", err)
	}
}

func TestCreateAPITokenValidates(t *testing.T) {
	svc, _ := newService(t)
	now := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)

	for _, tc := range []struct {
		what, name string
		days       int
	}{
		{"an empty name", "", 30},
		{"a blank name", " \t ", 30},
		{"a name too long", strings.Repeat("ä", admin.MaxAPITokenName+1), 30},
		{"a lifetime not on offer", "x", 7},
		{"a negative lifetime", "x", -30},
	} {
		if _, secret, err := svc.CreateAPIToken(t.Context(), tc.name, tc.days, now); !errors.Is(err, admin.ErrInvalid) || secret != "" {
			t.Errorf("%s: secret %q, error %v, want ErrInvalid", tc.what, secret, err)
		}
	}
	// Characters, not bytes: 64 umlauts are 128 bytes.
	if _, _, err := svc.CreateAPIToken(t.Context(), strings.Repeat("ä", admin.MaxAPITokenName), 90, now); err != nil {
		t.Errorf("a name of the longest length: %v", err)
	}
	if list, err := svc.ListAPITokens(t.Context()); err != nil || len(list) != 1 {
		t.Errorf("list = %+v, %v, want the one valid token", list, err)
	}
}
