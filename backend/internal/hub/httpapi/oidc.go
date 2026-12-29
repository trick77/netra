package httpapi

import (
	"context"
	"log/slog"
	"sync/atomic"
	"time"

	kitauth "github.com/trick77/ship/kit/auth"
	"github.com/trick77/ship/kit/logging"
)

const (
	// oidcAttemptTimeout bounds one discovery: an issuer that drops packets
	// instead of refusing them would otherwise hang the first attempt forever.
	oidcAttemptTimeout = 15 * time.Second
	oidcRetryMin       = 30 * time.Second
	oidcRetryMax       = 5 * time.Minute
)

// LazyOIDC is browser sign-in whose provider may be unreachable when the hub
// starts: discovery runs in the background, so ingest and alerting never wait
// for it. A nil *LazyOIDC means sign-in is not configured.
type LazyOIDC struct {
	create   func(context.Context) (*kitauth.OIDC, error)
	log      *slog.Logger
	retryMin time.Duration // a field so tests need not wait 30 s
	svc      atomic.Pointer[kitauth.OIDC]
}

// NewLazyOIDC returns a LazyOIDC that has not discovered anything yet; Run
// does. create performs one discovery under its context's deadline.
func NewLazyOIDC(log *slog.Logger, create func(context.Context) (*kitauth.OIDC, error)) *LazyOIDC {
	return &LazyOIDC{create: create, log: log, retryMin: oidcRetryMin}
}

// Get returns the discovered provider, nil until discovery has succeeded.
func (l *LazyOIDC) Get() *kitauth.OIDC {
	if l == nil {
		return nil
	}
	return l.svc.Load()
}

// Run attempts discovery until it succeeds or ctx ends.
func (l *LazyOIDC) Run(ctx context.Context) {
	if l == nil {
		return
	}
	for wait := l.retryMin; ; wait = min(wait*2, oidcRetryMax) {
		svc, err := l.attempt(ctx)
		if err == nil {
			l.svc.Store(svc)
			l.log.Info("browser sign-in enabled")
			return
		}
		if ctx.Err() != nil {
			return // shutdown, not a provider failure
		}
		l.log.Warn("OIDC discovery failed, browser sign-in unavailable", "retry_in", wait.String(), logging.Err(err))

		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

func (l *LazyOIDC) attempt(ctx context.Context) (*kitauth.OIDC, error) {
	ctx, cancel := context.WithTimeout(ctx, oidcAttemptTimeout)
	defer cancel()
	return l.create(ctx)
}
