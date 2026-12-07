package collector_test

import (
	"context"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/trick77/ship/kit/waittest"

	"github.com/trick77/netra/internal/agent/collector"
)

// The scrape deadline does not, on its own, bound a child process.
//
// exec.CommandContext cancels by sending SIGKILL, and .Output() calls Wait,
// which without a WaitDelay waits indefinitely for the process to exit AND for
// its stdout pipe to close. Neither is guaranteed: a smartctl blocked in an
// uninterruptible ioctl does not die on SIGKILL until the ioctl returns, and a
// surviving grandchild holds the pipe open regardless.
//
// This exercises the pipe half, which is the half a test can actually produce:
// the shell exits immediately while a background sleep inherits and holds
// stdout. Without a WaitDelay, Output blocks for the sleep's full duration.
// With one, it returns.
func TestCommandWithWaitDelayReturnsWhileAPipeIsStillHeld(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	// The sleep outlasts waittest.HangGuard, so a call that waits it out fails
	// the wait below. Its PID is printed so the test can end it.
	const script = "sleep 60 & echo $!"

	// The guard itself: the call returns while a grandchild still holds the
	// pipe, rather than waiting out the sleep.
	done := make(chan []byte, 1)
	go func() {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		cmd := exec.CommandContext(ctx, "sh", "-c", script)
		cmd.WaitDelay = 500 * time.Millisecond
		out, _ := cmd.Output()
		done <- out
	}()

	out := waittest.Recv(t, "Output returns while the pipe is held", done)
	pid, err := strconv.Atoi(strings.TrimSpace(string(out)))
	if err != nil {
		t.Fatalf("output = %q, want the sleep's PID; WaitDelay must still deliver what the child wrote", out)
	}
	t.Cleanup(func() {
		// A sleep already gone held no pipe, and the test proved nothing.
		if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
			t.Errorf("kill sleep %d: %v", pid, err)
		}
	})
}

// SystemSmartctl must carry the delay, not merely be capable of it.
//
// smartctl is almost never installed on the machine running this suite, so the
// assertion is on the bound rather than on a real scan: with a cancelled
// context and no WaitDelay, a hung child would hold this forever.
func TestSystemSmartctlReturnsOnACancelledContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = collector.SystemSmartctl(ctx, "--json", "--scan")
	}()

	waittest.Done(t, "SystemSmartctl returns on a cancelled context", done)
}
