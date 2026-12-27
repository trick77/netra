package dbjobs

import "time"

// Job is one job that has gone too long without a success.
//
// Table: -
type Job struct {
	ID   int32
	Proc string
	// Target is the aggregate or hypertable it works on, "" for none.
	Target string
	// LastSuccess is nil when it never succeeded.
	LastSuccess *time.Time
	// LastError is the newest recorded error, "" for none.
	LastError string
}
