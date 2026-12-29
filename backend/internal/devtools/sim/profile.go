// Package sim generates a fake fleet of netra agents.
//
// It exists because the only way to get data into a netra database is a real
// agent on a real Linux host, which makes developing anything that READS the
// data -- the read API, the UI, dashboard queries, retention behaviour -- a
// chicken-and-egg problem, and makes the interesting cases (a Pi with no
// SMART, a VPS with steal time, a baremetal box with a dying drive)
// impossible to reproduce on a laptop.
//
// It is a development tool. It speaks the real ingest protocol over HTTP
// rather than writing SQL, so a run exercises the natural-key resolution, the
// poison-row quarantine and the hub-side address classification that a direct
// seeder would skip entirely -- the parts most likely to be wrong.
package sim

import netrav1 "github.com/trick77/netra/internal/shared/gen/netra/v1"

// HostnamePrefix is the contract every simulated hostname keeps, and the only
// thing standing between --fresh and someone's real fleet.
//
// --hub defaults to localhost but is a flag, and a developer will eventually
// point it at a real hub. DeleteHost cascades everything a host ever
// reported, and EnsureHost rotates the token of any host whose name matches --
// which would take a real agent offline. Both are therefore refused for any
// hostname that does not start with this, so the worst a misdirected run can
// do to a production hub is add four obviously-named hosts.
const HostnamePrefix = "sim-"

// Profile is one simulated machine: its static facts, and which families it
// reports. A field left empty means the subsystem is absent, and absent is
// the point -- a fleet where every host reports everything hides every bug
// that only shows up when a column is NULL.
type Profile struct {
	// Name is the --hosts selector, and Hostname is what the hub registers.
	Name     string
	Hostname string

	Arch        string
	OSName      string
	Kernel      string
	CPUModel    string
	Cores       int
	Threads     int
	MemoryTotal uint64
	HostType    string

	// The size the machine was sold with, MemoryTotal plus what kernel and
	// firmware keep. Zero is an agent that does not send it.
	MemoryInstalled uint64

	Provider string
	Facility string
	Location string

	// SwapTotal of 0 means the host has no swap, and swap_total/swap_used
	// then reach the database as NULL rather than as a fabricated zero.
	SwapTotal uint64
	// ZFSArc is set only on a host running ZFS; elsewhere mem_zfs_arc is NULL.
	ZFSArc uint64
	// StealPct is the baseline CPU steal. Zero on bare metal, where the
	// column is left unset rather than reported as 0.
	StealPct float64

	// CPUBase is the host's mean CPU utilisation in percent and MemUsedFrac
	// the mean fraction of RAM in use. Everything else that should move with
	// load -- per-core busy, load average, sensor temperature, container CPU
	// -- is derived from these, so a busy host is busy consistently rather
	// than reporting a hot CPU next to an idle load average.
	CPUBase     float64
	MemUsedFrac float64

	// PkgFormat is "dpkg" or "apk".
	PkgFormat string

	Sensors     []SensorSpec
	Disks       []DiskSpec
	Drives      []DriveSpec
	Nets        []NetSpec
	Filesystems []FSSpec
	Containers  []ContainerSpec
	Units       []string
	Packages    []PackageSpec
	Addresses   []AddressSpec

	// Collectors names the collectors whose health this host reports. See the
	// note on collector_samples in build.go: filling this is a deliberate
	// divergence from the real agent.
	Collectors []string

	// Capabilities is what each collector reported about its own
	// availability. It is the only way to tell "no SMART data because no
	// drive supports it" from "no SMART data because nothing ran".
	Capabilities map[string]string

	// Mdraid names the array this host reports degrade/rebuild events for.
	// Empty on a host with no software RAID.
	Mdraid string

	// StuckTasks names the threads hanging on this host for as long as it is
	// simulated. Empty on a host where everything runs.
	StuckTasks []string

	// FileMax is /proc/sys/fs/file-max, the ceiling the file-descriptor
	// meter reads against. Zero means int64 max, which is what a great many
	// hosts leave it at as "no practical limit" and what the UI renders as
	// "no limit" rather than as a bar that can never move.
	//
	// A field rather than one constant for the whole fleet because both
	// states have to exist in the simulated data: with every host unbounded
	// the meter -- the reason the Limits card exists -- is never drawn at
	// all, and the "48 231 of 262 144" path cannot be looked at.
	FileMax uint64
}

// SensorSpec is one hwmon reading. Base is the idle value in the kind's own
// unit and Swing how far it moves over a day under load.
type SensorSpec struct {
	Chip  string
	Label string
	Base  float64
	Swing float64

	// What this sensor measures: temperature, fan, voltage, current or
	// power. Empty means temperature, which keeps every temperature spec in
	// archetypes.go terse. That is this table's shorthand only -- what goes
	// on the wire is always spelled out, because the hub stores the kind
	// verbatim and has no default of its own.
	//
	// The unit follows the kind -- degrees C, RPM, volts, amps, watts -- so
	// Base and Swing are read in that unit too: a fan's Base is a four-digit
	// RPM, not a temperature.
	Kind string

	// Stalls makes this sensor drop to zero on isolated scrapes scattered
	// through the window -- the signal behind it is uncorrelated between
	// instants, so it is a scattering of single zero readings rather than
	// one continuous stall.
	//
	// Only meaningful for a fan, and the reason the fan cards exist: a fan
	// that stops is a hardware failure no temperature reading shows until
	// the damage is done, and it is invisible in both the average and the
	// maximum of the bucket it stalled in. Without a simulated stall the
	// value_min path that makes it visible is never exercised against real
	// data.
	Stalls bool

	// The block device this chip measures: "sda", "nvme0n1". Empty for a
	// chip that measures no disk, which is every board sensor.
	//
	// Without it no simulated host can reproduce the shape that made this
	// field necessary -- several chips sharing one name. A real NAS reports
	// four drivetemp/temp1 chips and the archetypes reported none, so the
	// collapse those hosts were suffering was invisible to every local run
	// and every test.
	Instance string
}

// DiskSpec is one block device's I/O baseline, in bytes per second.
type DiskSpec struct {
	Device     string
	ReadBase   float64
	WriteBase  float64
	AwaitBase  float64
	SolidState bool
}

// DriveSpec is one drive that answers SMART. SSD selects the attribute set: a
// spinning disk reports reallocated sectors and power-on hours, an SSD
// reports wear levelling instead.
type DriveSpec struct {
	Device string
	Model  string
	Serial string
	SSD    bool
	// NVMe switches the drive to the synthetic 1000-range attribute ids the
	// collector assigns to NVMe health-log fields. The two id spaces are read
	// differently by the UI, so a fleet with only ATA drives leaves half the
	// drive table untested by anyone looking at it.
	NVMe bool
	// Failing marks the drive whose reallocated-sector count steps up
	// partway through the window, so "find me a drive that is dying" has
	// something to find.
	Failing bool
	// PowerOnHours at the start of the simulated window.
	PowerOnHours int64
	// SizeBytes is the capacity smartctl would report as user_capacity.
	// Decimal, as on the box: a 16 TB drive is 16_000_900_661_248 bytes.
	// 0 leaves the drive unsized, the way a smartctl that cannot size it does.
	SizeBytes uint64
}

// NetSpec is one interface's traffic baseline, in bytes per second.
type NetSpec struct {
	Iface  string
	RxBase float64
	TxBase float64
	// BurstChance and BurstMagnitude shape the occasional transfer on top of
	// the daily curve: for BurstChance of samples the value is multiplied by
	// BurstMagnitude. Zero means the default a busy server has always had --
	// a half-percent chance of roughly tripling -- so an archetype that says
	// nothing keeps the traffic it had.
	//
	// They are per interface because the ratio between the two is the whole
	// character of a link. A server pushing 40 MB/s that occasionally triples
	// and a NAS idling at 30 kB/s that occasionally moves a 90 MB/s backup
	// are the same daily curve and completely different charts: the first is
	// a hump, the second is a flat floor with three spikes on it. Only the
	// second can show whether a chart keeps a burst or averages it away, and
	// until one existed every screenshot in this repo was the first.
	BurstChance    float64
	BurstMagnitude float64
}

// Default burst shape for an interface that names none. What every archetype
// generated before NetSpec could say otherwise.
const (
	defaultBurstChance      = 0.005
	defaultRxBurstMagnitude = 3.2
	defaultTxBurstMagnitude = 3.0
)

// burst returns the chance and magnitude to use for one direction, filling in
// the default for a spec that leaves them at zero.
func (n NetSpec) burst(defaultMagnitude float64) (chance, magnitude float64) {
	chance, magnitude = n.BurstChance, n.BurstMagnitude
	if chance == 0 {
		chance = defaultBurstChance
	}
	if magnitude == 0 {
		magnitude = defaultMagnitude
	}
	return chance, magnitude
}

// FSSpec is one filesystem. UsedStart and UsedEnd are the fraction full at
// the beginning and end of the simulated window, so a filesystem can be shown
// filling up over months rather than sitting at a constant.
type FSSpec struct {
	Label       string
	Mountpoint  string
	DeviceID    uint64
	Total       uint64
	InodesTotal uint64
	UsedStart   float64
	UsedEnd     float64
}

// ContainerSpec is one container. Key is the compose project+service, never
// the Docker id -- an id changes on every recreate, which would restart the
// history of a service that merely got a new image.
type ContainerSpec struct {
	Key      string
	Name     string
	Image    string
	IsAgent  bool
	MemLimit uint64
	CPUBase  float64
	MemBase  uint64

	// What the Docker socket contributes, as opposed to what the cgroup
	// measures. Left blank a container reports none of it, which is the case a
	// profile should keep at least one of: an agent with no socket, or one too
	// old to send these, must render as "not reported" rather than as healthy.
	//
	// DockerState is running, paused or restarting -- never exited, because a
	// stopped container has no cgroup and so emits no sample at all.
	DockerState string
	// Health is healthy, unhealthy, starting or none. "none" is an image with
	// no HEALTHCHECK, which is most of them, and is a reading rather than an
	// absence.
	Health string
	// Labels as the daemon reports them, including the compose keys that also
	// make up Key.
	Labels map[string]string
	// RestartsStart is the container's restart count at the start of the
	// window, and RestartsEnd at the end -- a step function between them, so a
	// crash-looping container is visible. End BELOW start is a redeploy: Docker
	// resets the counter when a container is recreated, and the UI reads that
	// decrease as a redeploy rather than as a broken counter.
	RestartsStart int64
	RestartsEnd   int64
}

// PackageSpec is one installed package.
type PackageSpec struct {
	Name    string
	Version string
	Arch    string
	Size    uint64
}

// AddressSpec is one address on one interface. Both private and public
// addresses appear across the fleet on purpose: host_addresses.scope is
// derived hub-side by store.AddressScope, and a fleet of RFC1918 addresses
// would never exercise the other branch.
type AddressSpec struct {
	Iface       string
	IfIndex     uint32
	Address     string
	Family      uint32
	Description string
}

// runsCollector reports whether this host runs the named collector, which is
// the same list collector_samples is generated from. Every family a profile
// emits must have its collector here, or the health table contradicts the
// data table.
func (p *Profile) runsCollector(name string) bool {
	for _, c := range p.Collectors {
		if c == name {
			return true
		}
	}
	return false
}

// Metadata renders the profile's static facts as the block the hub stores on
// the hosts row. The fingerprint is synthetic but stable per profile, so a
// re-run does not look like the token was copied to a different machine.
func (p *Profile) Metadata(agentVersion, goVersion string) *netrav1.Metadata {
	md := &netrav1.Metadata{
		AgentVersion: agentVersion,
		GoVersion:    goVersion,
		Hostname:     p.Hostname,
		Kernel:       p.Kernel,
		OsName:       p.OSName,
		Arch:         p.Arch,
		CpuModel:     p.CPUModel,
		Cores:        uint32(p.Cores),   //nolint:gosec // a count or length that cannot be negative and cannot approach 2^32 on any real host
		Threads:      uint32(p.Threads), //nolint:gosec // a count or length that cannot be negative and cannot approach 2^32 on any real host
		MemoryTotal:  p.MemoryTotal,
		Location:     p.Location,
		Provider:     p.Provider,
		Facility:     p.Facility,
		HostType:     p.HostType,
		Fingerprint:  fingerprint(p.Hostname),
		Capabilities: p.Capabilities,
	}
	if p.MemoryInstalled > 0 {
		md.MemoryInstalled = &p.MemoryInstalled
	}
	return md
}
