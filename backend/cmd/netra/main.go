// Command netra is the monitoring hub: it accepts agent metric batches and
// stores them in TimescaleDB.
package main

import (
	"context"
	"errors"
	"flag"
	"log/slog"
	"net"
	"os"
	"strings"
	"time"
	_ "time/tzdata" // the distroless image ships no zoneinfo; TZ from .env must load anyway

	kitauth "github.com/trick77/ship/kit/auth"
	"github.com/trick77/ship/kit/httpx"
	"github.com/trick77/ship/kit/logging"
	kitrun "github.com/trick77/ship/kit/run"
	"github.com/trick77/ship/kit/version"
	tknotify "github.com/trick77/toolkit/notify"

	"github.com/trick77/netra/internal/hub/auth"
	"github.com/trick77/netra/internal/hub/conditions"
	"github.com/trick77/netra/internal/hub/config"
	"github.com/trick77/netra/internal/hub/dbjobs"
	"github.com/trick77/netra/internal/hub/httpapi"
	"github.com/trick77/netra/internal/hub/notify"
	"github.com/trick77/netra/internal/hub/store"
)

func main() {
	// The container healthcheck: the distroless image has no shell and no
	// wget, so the binary probes itself. Before config.Load, which a probe has
	// no business failing on.
	healthcheck := flag.Bool("healthcheck", false, "probe this hub's /healthz and exit 0 when it answers")
	flag.Parse()
	if *healthcheck {
		// Trimmed as config.Load trims it, so the probe dials what the server bound.
		addr := strings.TrimSpace(os.Getenv("BACKEND_LISTEN_ADDR"))
		if addr == "" {
			addr = ":8080"
		}
		os.Exit(httpx.Healthcheck(httpx.LocalURL(addr, "/healthz")))
	}

	if err := run(); err != nil && !errors.Is(err, context.Canceled) {
		slog.Error("fatal", logging.Err(err))
		os.Exit(1)
	}
	slog.Info("stopped")
}

func setupLogging(level string) error {
	_, err := logging.Setup(logging.Options{
		Level: level, LevelVar: "BACKEND_LOG_LEVEL", Format: logging.ECS, Service: "netra",
	})
	return err
}

// redeliveryTimeout bounds one redelivery on one channel. Shorter than
// tknotify.SendTimeout: every pass starts with a redelivery to each channel
// that is down, and new alerts for the healthy ones wait for it. A first send
// keeps the full SendTimeout, or a slow mail server would fail every one.
const redeliveryTimeout = 10 * time.Second

// singleChannels builds each channel URL's two senders. labels are the full
// set's, so the log and the settings page's test call a channel by the same
// name.
func singleChannels(urls, labels []string) ([]notify.Channel, error) {
	out := make([]notify.Channel, 0, len(urls))
	for i, u := range urls {
		first, err := tknotify.NewChannels([]string{u})
		if err != nil {
			return nil, notify.URLError([]string{u}, err)
		}
		// Its own set: the timeout belongs to the set, not to a send.
		again, err := tknotify.NewChannels([]string{u})
		if err != nil {
			return nil, notify.URLError([]string{u}, err)
		}
		again.SetTimeout(redeliveryTimeout)
		out = append(out, notify.Channel{Label: labels[i], First: first, Redelivery: again})
	}
	return out, nil
}

func run() error {
	// At the default level first, so a refused config is logged in the same
	// format as everything after it.
	if err := setupLogging(""); err != nil {
		return err
	}
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	if err := setupLogging(cfg.LogLevel); err != nil {
		return err
	}

	slog.Info("starting netra hub",
		"version", version.String(),
		"listen", cfg.ListenAddr)
	for _, name := range config.StaleVariables() {
		slog.Warn("variable is no longer read", "name", name, "replacement", "PUBLIC_FQDN")
	}

	// SIGINT/SIGTERM end the whole run, startup included: a stop while
	// Migrate waits on another replica's lock unwinds through the defers instead
	// of killing the process mid-way.
	ctx, stop := kitrun.Context(context.Background())
	defer stop()

	s, err := store.Open(ctx, cfg.DatabaseDSN)
	if err != nil {
		return err
	}
	defer s.Close()

	if err := s.Migrate(ctx); err != nil {
		return err
	}

	// Browser sign-in, when configured. Discovery is a network call and runs in
	// the background, retried until it succeeds: exiting because the provider is
	// down would take ingest and alerting down with it. Until then the sign-in
	// routes answer 503 and the admin token is the way in. A bad configuration
	// has already stopped the start in config.Load.
	var oidcSvc *httpapi.LazyOIDC
	if cfg.OIDC.Enabled() {
		log := slog.With("area", "login", "issuer", cfg.OIDC.Issuer, "redirect", cfg.RedirectURL())
		oidcSvc = httpapi.NewLazyOIDC(log, func(ctx context.Context) (*kitauth.OIDC, error) {
			return kitauth.NewOIDC(ctx, kitauth.OIDCConfig{
				Issuer:       cfg.OIDC.Issuer,
				ClientID:     cfg.OIDC.ClientID,
				ClientSecret: cfg.OIDC.ClientSecret,
				RedirectURL:  cfg.RedirectURL(),
				// No "groups": netra has one role, so the claim would be requested
				// and then ignored.
				Scopes:       []string{"openid", "profile", "email"},
				CookiePrefix: "netra_",
				Secure:       true,
			})
		})
		go oidcSvc.Run(ctx)
	}

	// The hub's first background loop, and the reason it has to be one: every
	// other condition is a reading in the data, but `silent` is the ABSENCE of
	// data. No ingest happens for a host that has stopped talking, so nothing
	// driven by ingest would ever notice.
	//
	// Started before the listener rather than after, so the warm-up clock
	// begins at the earliest honest moment. That clock is what stops a hub
	// restart recording one outage of its own as an outage of every host it
	// monitors -- see warmUp in the conditions package.
	//
	// One instance is assumed. A second hub against the same database would
	// evaluate in parallel; the writes are idempotent (ON CONFLICT DO NOTHING
	// against the partial unique index, and a resolve that guards on
	// resolved_ts IS NULL), so the outcome is correct rather than corrupt, but
	// nothing here elects a leader.
	// Its own context, cancelled before the pool closes.
	//
	// The process context's cancel is deferred above the store's Close, and
	// defers run last-in-first-out, so on the error path the pool would shut
	// while the evaluator was still querying it. Harmless -- the process is
	// leaving either way -- but it logs failures that describe the shutdown
	// rather than anything wrong.
	evalCtx, stopEval := context.WithCancel(ctx)
	defer stopEval()
	go conditions.New(s, time.Now()).Run(evalCtx)

	// Notifications, when channels are configured. A bad channel URL stops
	// the start: finding out at the first disk failure that the mail never
	// worked is the one outcome this exists to prevent.
	// The settings page's test: nil when off (a nil *Channels would read as
	// off too, its methods are nil-safe).
	var testChannels httpapi.NotifyChannels
	// Same for the database job watcher, which then only logs.
	var jobSender dbjobs.Sender
	if cfg.Notify.Enabled() {
		channels, err := tknotify.NewChannels(cfg.Notify.URLs)
		if err != nil {
			return notify.URLError(cfg.Notify.URLs, err)
		}
		testChannels = channels
		jobSender = channels
		notifier := notify.New(s, channels, cfg.HubURL, cfg.Notify.Repeat)
		single, err := singleChannels(cfg.Notify.URLs, channels.Labels())
		if err != nil {
			return err
		}
		notifier.RedeliverThrough(single)
		// Before the listener, so events an agent replays after this restart
		// are not mistaken for ones the previous process announced. A failure
		// is retried by the notifier's own tick.
		if err := notifier.Prime(ctx); err != nil {
			slog.Error("prime failed", "area", "notify", logging.Err(err))
		}
		go notifier.Run(evalCtx)
		slog.Info("notifications enabled", "channels", len(cfg.Notify.URLs), "repeat", cfg.Notify.Repeat)
	}
	go dbjobs.New(s, jobSender, cfg.Notify.Repeat).Run(evalCtx)

	srv := httpx.NewServer(cfg.ListenAddr,
		httpapi.NewRouter(auth.NewAuthenticator(s.Pool()), s, cfg, oidcSvc, testChannels))
	return httpx.ServeReady(ctx, srv, 15*time.Second, func(net.Addr) {
		slog.Info("started", "listen", cfg.ListenAddr)
	})
}
