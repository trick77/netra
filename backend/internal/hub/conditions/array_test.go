package conditions

import "testing"

func TestArraySeverity(t *testing.T) {
	for _, tc := range []struct {
		degraded   int
		syncAction string
		want       string
	}{
		{0, "idle", ""},
		{0, "recover", ""},
		{-1, "idle", ""},
		{1, "recover", SeverityWarning},
		// None of these brings the member back.
		{1, "resync", SeverityCritical},
		{1, "repair", SeverityCritical},
		{1, "reshape", SeverityCritical},
		{1, "check", SeverityCritical},
		{1, "idle", SeverityCritical},
		{2, "frozen", SeverityCritical},
		{1, "", SeverityCritical},
	} {
		if got := ArraySeverity(tc.degraded, tc.syncAction); got != tc.want {
			t.Errorf("ArraySeverity(%d, %q) = %q, want %q", tc.degraded, tc.syncAction, got, tc.want)
		}
	}
}

func TestArrayRebuilding(t *testing.T) {
	for action, want := range map[string]bool{
		"recover": true, "resync": false, "repair": false, "reshape": false, "idle": false,
	} {
		if got := ArrayRebuilding(action); got != want {
			t.Errorf("ArrayRebuilding(%q) = %t, want %t", action, got, want)
		}
	}
}
