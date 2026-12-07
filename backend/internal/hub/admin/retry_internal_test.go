package admin

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

// deadlockErr is what Postgres returns to the transaction it killed to break a
// lock cycle.
func deadlockErr() error {
	return &pgconn.PgError{Code: pgDeadlockDetected, Message: "deadlock detected"}
}

// fakeRetrySleep replaces the backoff with one that never waits, and returns
// the context each backoff was given.
func fakeRetrySleep(t *testing.T) *[]context.Context {
	t.Helper()
	var sleeps []context.Context
	prev := retrySleep
	retrySleep = func(ctx context.Context, _ time.Duration) bool {
		sleeps = append(sleeps, ctx)
		return ctx.Err() == nil
	}
	t.Cleanup(func() { retrySleep = prev })
	return &sleeps
}

// A deadlocked statement must be retried, because the database has already
// rolled it back and says so.
//
// The real cycle is a cascading DELETE FROM hosts against TimescaleDB's
// retention jobs, which cannot be provoked on demand -- so the retry logic is
// exercised directly rather than through a race the test would have to win.
func TestRetryOnDeadlockRetriesUntilItSucceeds(t *testing.T) {
	// Given a statement that deadlocks once and then succeeds.
	calls := 0
	fn := func() error {
		calls++
		if calls == 1 {
			return deadlockErr()
		}
		return nil
	}

	// When it is run under the retry.
	err := retryOnDeadlock(context.Background(), fn)

	// Then the caller sees the success, not the deadlock.
	if err != nil {
		t.Errorf("err = %v, want nil -- a deadlock is transient and the retry succeeded", err)
	}
	if calls != 2 {
		t.Errorf("calls = %d, want 2", calls)
	}
}

// Anything that is NOT a deadlock must surface immediately.
//
// Widening the retry would turn real failures into silent delays: a constraint
// violation will fail identically however many times it is tried, and a
// dropped connection is something the caller needs to be told about.
func TestRetryOnDeadlockDoesNotRetryOtherErrors(t *testing.T) {
	// Given a statement failing with a uniqueness violation.
	want := &pgconn.PgError{Code: pgUniqueViolation}
	calls := 0
	fn := func() error {
		calls++
		return want
	}

	// When it is run under the retry.
	err := retryOnDeadlock(context.Background(), fn)

	// Then it ran once and the error came back untouched.
	if !errors.Is(err, error(want)) {
		t.Errorf("err = %v, want the original %v", err, want)
	}
	if calls != 1 {
		t.Errorf("calls = %d, want 1 -- only a deadlock may be retried", calls)
	}
}

// A statement that deadlocks every time must give up rather than retry
// forever, and must report the deadlock rather than swallow it.
func TestRetryOnDeadlockGivesUpAndReportsTheDeadlock(t *testing.T) {
	// Given a statement that always deadlocks.
	calls := 0
	fn := func() error {
		calls++
		return deadlockErr()
	}

	// When it is run under the retry.
	err := retryOnDeadlock(context.Background(), fn)

	// Then it stopped at the bound and the caller learns why it failed.
	if !isDeadlock(err) {
		t.Errorf("err = %v, want the deadlock -- a persistent failure must not be reported as success", err)
	}
	if calls != deleteAttempts {
		t.Errorf("calls = %d, want %d", calls, deleteAttempts)
	}
}

// A cancelled request must abandon the retry rather than sleep out its budget.
// An operator who gave up waiting is not served by the hub retrying anyway.
func TestRetryOnDeadlockStopsWhenTheContextIsCancelled(t *testing.T) {
	// Given a request that is cancelled while the statement is deadlocking.
	ctx, cancel := context.WithCancel(context.Background())
	sleeps := fakeRetrySleep(t)
	calls := 0
	fn := func() error {
		calls++
		cancel()
		return deadlockErr()
	}

	// When it is run under the retry.
	err := retryOnDeadlock(ctx, fn)

	// Then it returned the cancellation: the one backoff it entered was handed
	// the request's context, which ends it at once.
	if !errors.Is(err, context.Canceled) {
		t.Errorf("err = %v, want context.Canceled", err)
	}
	if calls != 1 {
		t.Errorf("calls = %d, want 1", calls)
	}
	if len(*sleeps) != 1 || (*sleeps)[0] != ctx {
		t.Errorf("backed off %d times, want once on the request's context; "+
			"a cancelled request must not sleep out the backoff", len(*sleeps))
	}
}

// A request cancelled after the LAST attempt must still report the deadlock.
//
// The loop used to back off unconditionally, including after the final
// attempt, where there was nothing left to wait for. A request cancelled
// during that pointless pause returned context.Canceled instead of the
// PgError -- so the cause vanished from both the response and the logs, on
// exactly the failure this retry exists to make diagnosable.
func TestRetryOnDeadlockReportsTheDeadlockEvenIfCancelledAfterTheLastAttempt(t *testing.T) {
	// Given a statement that always deadlocks, and a request cancelled as the
	// final attempt fails.
	ctx, cancel := context.WithCancel(context.Background())
	calls := 0
	fn := func() error {
		calls++
		if calls == deleteAttempts {
			cancel()
		}
		return deadlockErr()
	}

	// When it is run under the retry.
	err := retryOnDeadlock(ctx, fn)

	// Then the deadlock is what surfaces, not the cancellation.
	if !isDeadlock(err) {
		t.Errorf("err = %v, want the deadlock -- the cause must not be masked by a late cancellation", err)
	}
	if calls != deleteAttempts {
		t.Errorf("calls = %d, want %d", calls, deleteAttempts)
	}
}

// The bound must not cost a backoff nobody waits on: after the last attempt
// there is nothing left to retry, so the call returns immediately.
func TestRetryOnDeadlockDoesNotBackOffAfterTheLastAttempt(t *testing.T) {
	// Given a statement that always deadlocks.
	sleeps := fakeRetrySleep(t)
	fn := func() error { return deadlockErr() }

	// When it is run under the retry.
	_ = retryOnDeadlock(context.Background(), fn)

	// Then it slept between attempts, but not after the final one.
	if got := len(*sleeps); got != deleteAttempts-1 {
		t.Errorf("backed off %d times, want %d -- the last attempt must not be followed by a backoff",
			got, deleteAttempts-1)
	}
}
