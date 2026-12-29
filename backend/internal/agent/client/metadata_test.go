package client_test

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"

	"github.com/trick77/netra/internal/agent/client"
	"github.com/trick77/netra/internal/agent/config"
	netrav1 "github.com/trick77/netra/internal/shared/gen/netra/v1"
)

// procFixture writes the three files BuildMetadata reads its hardware facts
// from, and returns the root to point AGENT_PROC_ROOT at.
func procFixture(t *testing.T, cpuinfo, meminfo, osrelease string) string {
	t.Helper()

	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "sys", "kernel"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	write := func(rel, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, rel), []byte(body), 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}
	write("cpuinfo", cpuinfo)
	write("meminfo", meminfo)
	write(filepath.Join("sys", "kernel", "osrelease"), osrelease)

	return root
}

// kernel, cpu_model, cores and memory_total are all displayed on the host
// page's System facts panel, and BuildMetadata set none of them -- so the
// panel was blank on every host while the columns sat NULL in `hosts`.
func TestBuildMetadataReportsTheHostHardwareFacts(t *testing.T) {
	// Two sockets of two physical cores, hyper-threaded to eight processors:
	// the case where cores and threads genuinely differ.
	cpuinfo := ""
	for i := range 8 {
		cpuinfo += "processor\t: " + strconv.Itoa(i) + "\n" +
			"model name\t: Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz\n" +
			"physical id\t: " + strconv.Itoa(i/4) + "\n" +
			"core id\t: " + strconv.Itoa((i%4)/2) + "\n\n"
	}
	root := procFixture(t, cpuinfo, "MemTotal:       16384000 kB\nMemFree: 100 kB\n", "6.8.0-45-generic\n")

	md := client.BuildMetadata(config.Config{ProcRoot: root})

	if got := md.GetKernel(); got != "6.8.0-45-generic" {
		t.Errorf("kernel = %q, want 6.8.0-45-generic", got)
	}
	if got := md.GetCpuModel(); got != "Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz" {
		t.Errorf("cpu_model = %q", got)
	}
	// Four distinct (physical id, core id) pairs, not the eight processors.
	if got := md.GetCores(); got != 4 {
		t.Errorf("cores = %d, want 4 physical cores rather than 8 threads", got)
	}
	if got := md.GetMemoryTotal(); got != 16384000*1024 {
		t.Errorf("memory_total = %d, want %d bytes", got, uint64(16384000)*1024)
	}
}

// Most ARM kernels report neither physical id nor core id. Counting the
// processor entries is right there: threads and cores are the same thing.
func TestBuildMetadataCountsProcessorsWhenTopologyIsAbsent(t *testing.T) {
	cpuinfo := "processor\t: 0\nModel\t: Raspberry Pi 5 Model B Rev 1.0\n\n" +
		"processor\t: 1\nModel\t: Raspberry Pi 5 Model B Rev 1.0\n\n"
	root := procFixture(t, cpuinfo, "MemTotal: 8000 kB\n", "6.6.31+rpt-rpi-2712\n")

	md := client.BuildMetadata(config.Config{ProcRoot: root})

	if got := md.GetCores(); got != 2 {
		t.Errorf("cores = %d, want 2", got)
	}
	if got := md.GetCpuModel(); got != "Raspberry Pi 5 Model B Rev 1.0" {
		t.Errorf("cpu_model = %q", got)
	}
}

// An unreadable /proc leaves the facts empty rather than inventing them. A
// wrong CPU model on a host page is indistinguishable from a right one.
func TestBuildMetadataLeavesHardwareFactsEmptyWhenProcIsUnreadable(t *testing.T) {
	md := client.BuildMetadata(config.Config{ProcRoot: filepath.Join(t.TempDir(), "absent")})

	if md.GetKernel() != "" {
		t.Errorf("kernel = %q, want empty", md.GetKernel())
	}
	if md.GetCpuModel() != "" {
		t.Errorf("cpu_model = %q, want empty", md.GetCpuModel())
	}
	if md.GetCores() != 0 {
		t.Errorf("cores = %d, want 0", md.GetCores())
	}
	if md.GetMemoryTotal() != 0 {
		t.Errorf("memory_total = %d, want 0", md.GetMemoryTotal())
	}
	// The facts that do not come from /proc still report.
	if md.GetThreads() == 0 {
		t.Error("threads = 0; it comes from the runtime, not /proc")
	}
}

// memoryFixture writes a sysfs memory directory, one memoryN per entry of
// online holding that text, and returns the root to point AGENT_SYSFS_ROOT at.
func memoryFixture(t *testing.T, blockSize string, online ...string) string {
	t.Helper()

	root := t.TempDir()
	dir := filepath.Join(root, "devices", "system", "memory")
	// power/ sits beside the blocks on a real kernel and is not one.
	if err := os.MkdirAll(filepath.Join(dir, "power"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "block_size_bytes"), []byte(blockSize), 0o644); err != nil {
		t.Fatalf("write block_size_bytes: %v", err)
	}
	for i, state := range online {
		block := filepath.Join(dir, "memory"+strconv.Itoa(i))
		if err := os.Mkdir(block, 0o755); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(filepath.Join(block, "online"), []byte(state), 0o644); err != nil {
			t.Fatalf("write online: %v", err)
		}
	}
	return root
}

func TestBuildMetadataReportsTheInstalledMemory(t *testing.T) {
	// 128 MiB blocks, sixteen present and two of them offline.
	online := make([]string, 16)
	for i := range online {
		online[i] = "1\n"
	}
	online[3], online[11] = "0\n", "0\n"

	// 1700 MiB of the 1792 usable.
	proc := procFixture(t, "", "MemTotal: 1740800 kB\n", "\n")
	md := client.BuildMetadata(config.Config{ProcRoot: proc, SysRoot: memoryFixture(t, "8000000\n", online...)})

	if md.MemoryInstalled == nil {
		t.Fatal("memory_installed is unset, want 14 blocks of 128 MiB")
	}
	if got, want := md.GetMemoryInstalled(), uint64(14*128<<20); got != want {
		t.Errorf("memory_installed = %d, want %d", got, want)
	}

	// The hash is what makes the hub ask for the block again.
	without := client.BuildMetadata(config.Config{ProcRoot: proc, SysRoot: t.TempDir()})
	if bytes.Equal(client.HashMetadata(md), client.HashMetadata(without)) {
		t.Error("memory_installed does not move the metadata hash, so the hub would never ask for it")
	}
}

// Unset, never 0 and never MemTotal: the reader has to be able to tell "not
// known" from a size.
func TestBuildMetadataLeavesInstalledMemoryUnsetWhenUnknown(t *testing.T) {
	unreadable := memoryFixture(t, "8000000\n", "1\n", "1\n")
	if err := os.Remove(filepath.Join(unreadable, "devices", "system", "memory", "memory1", "online")); err != nil {
		t.Fatalf("remove online: %v", err)
	}

	for _, tc := range []struct {
		name string
		root string
	}{
		{"no memory directory", t.TempDir()},
		{"garbage block size", memoryFixture(t, "lots\n", "1\n")},
		{"empty block size", memoryFixture(t, "", "1\n")},
		{"no online block", memoryFixture(t, "8000000\n", "0\n", "0\n")},
		{"no block at all", memoryFixture(t, "8000000\n")},
		{"a block that does not say", unreadable},
		// 8 GiB of blocks beside 8000 kB of MemTotal.
		{"the node's sysfs in a container guest", memoryFixture(t, "80000000\n", "1\n", "1\n", "1\n", "1\n")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			md := client.BuildMetadata(config.Config{
				ProcRoot: procFixture(t, "", "MemTotal: 8000 kB\n", "\n"),
				SysRoot:  tc.root,
			})
			if md.MemoryInstalled != nil {
				t.Errorf("memory_installed = %d, want it unset", md.GetMemoryInstalled())
			}
			if md.GetMemoryTotal() != 8000*1024 {
				t.Errorf("memory_total = %d, want it untouched", md.GetMemoryTotal())
			}
		})
	}
}

func TestInstalledMemory(t *testing.T) {
	const mib, gib = uint64(1) << 20, uint64(1) << 30

	for _, tc := range []struct {
		name             string
		blocks, memTotal uint64
		want             uint64 // 0 is unset
	}{
		{"exact sum", 32 * gib, 32051 * mib, 32 * gib},
		{"partial blocks on a server", 130 * gib, 128_614 * mib, 128 * gib},
		{"partial block on a desktop", 34 * gib, 32051 * mib, 32 * gib},
		{"64 GiB with a partial block", 66 * gib, 64_200 * mib, 64 * gib},
		{"256 GiB with a partial block", 258 * gib, 257_600 * mib, 256 * gib},
		{"three modules' worth", 48 * gib, 47 * gib, 48 * gib},
		{"24 GiB", 24 * gib, 23 * gib, 24 * gib},
		{"12 GiB", 12 * gib, 11_800 * mib, 12 * gib},
		{"6 GiB", 6 * gib, 5_900 * mib, 6 * gib},
		{"small VM", 1 * gib, 961 * mib, 1 * gib},
		{"odd VM that rounding would put below its usable total", 4000 * mib, 3891 * mib, 4000 * mib},
		{"as much usable as installed", 8 * gib, 8 * gib, 8 * gib},
		{"container guest on a large node", 128 * gib, 4 * gib, 0},
		{"small guest on a small node", 2 * gib, 1 * gib, 0},
		{"gap of an eighth", 32 * gib, 28 * gib, 32 * gib},
		{"gap past an eighth", 32 * gib, 28*gib - 1, 0},
		{"gap of 512 MiB on a small machine", 1 * gib, 512 * mib, 1 * gib},
		{"gap past 512 MiB on a small machine", 1 * gib, 512*mib - 1, 0},
		{"sum below the usable total", 16 * gib, 31 * gib, 0},
		{"usable total unknown", 32 * gib, 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := client.InstalledMemoryForTest(tc.blocks, tc.memTotal)
			if ok != (tc.want > 0) || got != tc.want {
				t.Errorf("installedMemory(%d, %d) = %d, %v, want %d", tc.blocks, tc.memTotal, got, ok, tc.want)
			}
		})
	}
}

// osReleaseFixture writes an os-release file and returns its path.
func osReleaseFixture(t *testing.T, body string) string {
	t.Helper()

	path := filepath.Join(t.TempDir(), "os-release")
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatalf("write os-release: %v", err)
	}
	return path
}

// os_name was runtime.GOOS, a build constant, so every host in the fleet
// reported the literal string "linux" and the host page drew the generic
// penguin beside it. The distro mark the UI already ships needs the real
// name.
func TestBuildMetadataReportsTheDistroName(t *testing.T) {
	osRelease := osReleaseFixture(t, "PRETTY_NAME=\"Debian GNU/Linux 12 (bookworm)\"\n"+
		"NAME=\"Debian GNU/Linux\"\nID=debian\nVERSION_ID=\"12\"\n")

	md := client.BuildMetadata(config.Config{
		ProcRoot:  procFixture(t, "", "", "6.1.0-13-amd64\n"),
		OsRelease: osRelease,
	})

	if got := md.GetOsName(); got != "Debian GNU/Linux 12 (bookworm)" {
		t.Errorf("os_name = %q, want the PRETTY_NAME", got)
	}
}

// PRETTY_NAME wins wherever it sits in the file, and an unquoted value is as
// valid as a quoted one -- the format allows both.
func TestBuildMetadataPrefersPrettyNameOverName(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
		want string
	}{
		{
			name: "pretty name below name",
			body: "NAME=\"Ubuntu\"\nPRETTY_NAME=\"Ubuntu 24.04.1 LTS\"\n",
			want: "Ubuntu 24.04.1 LTS",
		},
		{
			name: "pretty name above name",
			body: "PRETTY_NAME=\"Ubuntu 24.04.1 LTS\"\nNAME=\"Ubuntu\"\n",
			want: "Ubuntu 24.04.1 LTS",
		},
		{
			name: "unquoted",
			body: "PRETTY_NAME=Alpine Linux v3.20\n",
			want: "Alpine Linux v3.20",
		},
		{
			name: "single quoted",
			body: "PRETTY_NAME='Arch Linux'\n",
			want: "Arch Linux",
		},
		{
			name: "name only",
			body: "NAME=\"Fedora Linux\"\nID=fedora\n",
			want: "Fedora Linux",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			md := client.BuildMetadata(config.Config{
				ProcRoot:  procFixture(t, "", "", "\n"),
				OsRelease: osReleaseFixture(t, tc.body),
			})

			if got := md.GetOsName(); got != tc.want {
				t.Errorf("os_name = %q, want %q", got, tc.want)
			}
		})
	}
}

// No mount, no file: the agent knows the kernel it runs on and nothing more
// about the distro, and GOOS says exactly that. It is also what the UI's
// generic Tux fallback is written for.
func TestBuildMetadataFallsBackToGOOSWithoutOsRelease(t *testing.T) {
	md := client.BuildMetadata(config.Config{
		ProcRoot:  procFixture(t, "", "", "\n"),
		OsRelease: filepath.Join(t.TempDir(), "absent"),
	})

	if got := md.GetOsName(); got != runtime.GOOS {
		t.Errorf("os_name = %q, want the GOOS fallback %q", got, runtime.GOOS)
	}
}

// os-release is shell-COMPATIBLE, not shell to run. A value that looks like a
// command substitution is a string like any other, and it reaches the hub
// unevaluated and unmangled -- setup-agent.sh parses the same file under the
// same rule.
func TestBuildMetadataTreatsOsReleaseAsDataNotShell(t *testing.T) {
	md := client.BuildMetadata(config.Config{
		ProcRoot:  procFixture(t, "", "", "\n"),
		OsRelease: osReleaseFixture(t, "PRETTY_NAME=\"$(id) `whoami` ${HOME}\"\n"),
	})

	if got := md.GetOsName(); got != "$(id) `whoami` ${HOME}" {
		t.Errorf("os_name = %q, want the value verbatim", got)
	}
}

// A metadata block that cannot be marshalled must NOT hash to a fixed value.
//
// The old fallback returned 8 zero bytes with a comment claiming it "just
// forces a resend". It did the opposite: once the hub stored the zero hash,
// reconcileMetadata's `!bytes.Equal(stored, sent) || len(stored) == 0` was
// false on both sides, so request_metadata was never set again and no later
// change could propagate. A value that differs each time is the only thing
// that actually forces the resend.
//
// Marshal is made to fail with invalid UTF-8 in a proto3 string field, which
// protobuf-go rejects at Marshal time — the same mechanism the Fingerprint
// hex-encoding note above the function describes.
func TestHashMetadataOnMarshalFailureIsNeverAFixedValue(t *testing.T) {
	md := &netrav1.Metadata{Hostname: "\xff\xfe invalid utf-8"}

	first := client.HashMetadata(md)
	second := client.HashMetadata(md)

	if len(first) != 8 || len(second) != 8 {
		t.Fatalf("len = %d and %d, want 8 each", len(first), len(second))
	}
	if bytes.Equal(first, make([]byte, 8)) {
		t.Error("marshal failure produced a zero hash, which permanently suppresses every future resend")
	}
	if bytes.Equal(first, second) {
		t.Error("two marshal failures produced the same hash; it must differ so the hub always sees a mismatch")
	}
}

func TestFingerprintReadsTheFirstUsableMachineID(t *testing.T) {
	dir := t.TempDir()
	write := func(name, body string) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatalf("writing %s: %v", name, err)
		}
		return p
	}

	primary := write("primary", "  1122334455667788  \n")
	empty := write("empty", "\n  \n")
	fallback := write("fallback", "99aabbccddeeff00\n")
	missing := filepath.Join(dir, "does-not-exist")

	// The ordinary case: the first path wins, and surrounding whitespace is
	// not part of the identity.
	client.SetMachineIDPaths(t, primary, fallback)
	fromPrimary := client.Fingerprint()
	if fromPrimary == "" {
		t.Fatal("Fingerprint() is empty with a readable machine-id")
	}

	client.SetMachineIDPaths(t, write("trimmed", "1122334455667788"))
	if got := client.Fingerprint(); got != fromPrimary {
		t.Error("Fingerprint() depends on surrounding whitespace; it must not")
	}

	// A MISSING first path falls through rather than giving up. This is the
	// whole point of the fallback: hosts predating systemd's location keep
	// their id at /var/lib/dbus/machine-id.
	client.SetMachineIDPaths(t, missing, fallback)
	fromFallback := client.Fingerprint()
	if fromFallback == "" {
		t.Error("Fingerprint() gave up on a missing first path instead of trying the fallback")
	}
	if fromFallback == fromPrimary {
		t.Error("two different machine-ids hashed to the same fingerprint")
	}

	// An EMPTY file is not an identity either. Hashing "" would give every
	// host with an unprovisioned machine-id the same fingerprint, which is
	// exactly the collision the hub's anti-copy check looks for.
	client.SetMachineIDPaths(t, empty, fallback)
	if got := client.Fingerprint(); got != fromFallback {
		t.Error("an empty machine-id was treated as an identity instead of falling through")
	}

	// Nothing readable at all is an empty fingerprint, not a hash of "".
	client.SetMachineIDPaths(t, missing, empty)
	if got := client.Fingerprint(); got != "" {
		t.Errorf("Fingerprint() = %q with no usable machine-id, want empty", got)
	}
}

func TestHashMetadataIsStable(t *testing.T) {
	md := &netrav1.Metadata{Hostname: "h1", AgentVersion: "0.1.0", Location: "Gravelines, FR"}

	first := client.HashMetadata(md)
	second := client.HashMetadata(md)

	if !bytes.Equal(first, second) {
		t.Fatal("HashMetadata is not deterministic for identical input")
	}
	if len(first) != 8 {
		t.Fatalf("len(hash) = %d, want 8", len(first))
	}
}

// The hash is the entire change-detection mechanism: if an edited location
// does not move it, the hub never learns about the change.
func TestHashMetadataChangesWithContent(t *testing.T) {
	a := client.HashMetadata(&netrav1.Metadata{Hostname: "h1", Location: "Gravelines, FR"})
	b := client.HashMetadata(&netrav1.Metadata{Hostname: "h1", Location: "Falkenstein, DE"})

	if bytes.Equal(a, b) {
		t.Fatal("HashMetadata returned the same value for different metadata")
	}
}
