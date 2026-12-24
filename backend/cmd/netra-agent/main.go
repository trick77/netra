// Command netra-agent collects host metrics and pushes them to a netra hub.
package main

import (
	"context"
	"errors"
	"log/slog"
	"os"
	_ "time/tzdata" // the alpine image ships no zoneinfo; TZ from .env must load anyway

	"github.com/trick77/netra/internal/agent/client"
	"github.com/trick77/netra/internal/agent/collector"
	"github.com/trick77/netra/internal/agent/config"
	"github.com/trick77/ship/kit/logging"
	kitrun "github.com/trick77/ship/kit/run"
	"github.com/trick77/ship/kit/version"
)

func main() {
	if err := run(); err != nil && !errors.Is(err, context.Canceled) {
		slog.Error("fatal", logging.Err(err))
		os.Exit(1)
	}
	slog.Info("stopped")
}

func setupLogging(level string) error {
	_, err := logging.Setup(logging.Options{
		Level: level, LevelVar: "AGENT_LOG_LEVEL", Format: logging.ECS, Service: "netra-agent",
	})
	return err
}

func run() error {
	// At the default level first: config.Load itself warns, and a refused
	// config is logged in the same format as everything after it.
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

	slog.Info("starting netra agent",
		"version", version.String(),
		"url", cfg.HubURL,
		"interval", config.ScrapeInterval)

	ctx, stop := kitrun.Context(context.Background())
	defer stop()

	// No cadence is threaded through here. The scrape loop runs every
	// collector on every tick at config.ScrapeInterval, and the two that must
	// run less often gate themselves: Smart against cfg.SmartInterval below,
	// Packages against its database's mtime with a daily floor. Handing each
	// constructor an interval that nothing read described a schedule that did
	// not exist.
	procs := collector.NewProcs(cfg.ProcRoot, cfg.PidHost)
	collectors := []collector.Collector{
		collector.NewCPU(cfg.ProcRoot),
		collector.NewPerCoreCPU(cfg.ProcRoot),
		collector.NewMemory(cfg.ProcRoot),
		collector.NewLoad(cfg.ProcRoot),
		collector.NewKernelStat(cfg.ProcRoot),
		collector.NewVMStat(cfg.ProcRoot),
		collector.NewLimits(cfg.ProcRoot),
		procs,
		collector.NewStuckTasks(cfg.ProcRoot, procs),
		collector.NewNetstat(cfg.ProcRoot),
		collector.NewUsers(collector.LogindSessions, cfg.UtmpPath),

		// Group 1: no privileges, no dependencies.
		collector.NewDiskIO(cfg.ProcRoot),
		collector.NewSensors(cfg.SysRoot, cfg.SensorsTimeout),
		collector.NewMdraid(cfg.SysRoot),

		// Group 3b: needs a device grant. The kernel ring buffer is where the
		// events an operator acts on actually live -- disk and filesystem
		// errors, OOM kills, MCEs -- and without it the event log is whatever
		// mdraid, dpkg and systemd happen to say. Reports a capability and
		// stays quiet when the device is not granted.
		collector.NewKmsg("/dev/kmsg", cfg.ProcRoot),

		// Group 2: needs network_mode: host to see the host's interfaces
		// rather than the container's.
		collector.NewNetwork(cfg.ProcRoot),
		collector.NewAddresses(collector.SystemIfaces),

		// Group 3: needs a mount.
		withDockerInspect(collector.NewContainers(cfg.CgroupRoot, cfg.ProcRoot, collector.SystemDockerContainers, cfg.PidHost)),
		collector.NewFilesystems(cfg.ProcRoot, cfg.FsMounts, collector.SystemStatfs),
		collector.NewSystemd(collector.SystemUnits),
		collector.NewPackages(cfg.DpkgStatus, cfg.ApkInstalled),

		// Group 4: privileged, opt-in. SMART gates itself to cfg.SmartInterval
		// internally -- the scrape loop runs every collector on every tick, and
		// waking sleeping drives once a minute would shorten their life.
		collector.NewSmart(cfg.SmartInterval, collector.SystemSmartctl, cfg.SysRoot),
	}

	c := client.New(cfg, collectors)

	// Prime the delta-based collectors (CPU, kernelstat, netstat): each needs
	// a baseline before it can report a rate, and doing it here means the
	// first scheduled scrape has one. Prime does not buffer or send anything,
	// unlike ScrapeOnce.
	c.Prime(ctx)

	// Before Run, because Run blocks on its ticker for a full interval before
	// the first flush -- so without this the log says nothing about a wrong URL
	// or a revoked token until a minute after the operator stopped watching.
	c.CheckHub(ctx)

	slog.Info("started")
	return c.Run(ctx)
}

// withDockerInspect gives the container collector its restart-count reader.
//
// Separate from NewContainers because the two socket reads have different
// costs: the list is one request per scrape and the collector is built around
// it, while inspect is one request per container and is rationed by the
// collector's own cache. A deployment that mounts the socket through a proxy
// allowing only /containers/json still gets everything else -- state, health,
// labels -- and reports container_restarts: no-inspect for the rest.
func withDockerInspect(c *collector.Containers) *collector.Containers {
	c.SetInspector(collector.SystemDockerInspect)
	return c
}
