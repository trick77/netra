package notify_test

import (
	"strings"
	"testing"
	"time"

	"github.com/trick77/netra/internal/hub/notify"
)

func TestRenderLines(t *testing.T) {
	resolved := t0.Add(-10 * time.Minute)
	conds := []notify.Condition{
		{Kind: "disk", Subject: "/var", Severity: "warning", OpenedTS: t0.Add(-time.Hour),
			What: notify.Opened, Detail: map[string]any{"pct": 91.2}},
		{Kind: "failed-units", Severity: "critical", OpenedTS: t0.Add(-50 * time.Hour),
			What: notify.Reminder, Detail: map[string]any{"units": []any{"nginx.service", "cron.service"}}},
		{Kind: "silent", Severity: "critical", OpenedTS: t0.Add(-2*time.Hour - 5*time.Minute),
			What: notify.Cleared, ResolvedTS: &resolved, ResolvedReason: "cleared"},
		{Kind: "drive", Subject: "sdb", Severity: "critical", OpenedTS: t0,
			What: notify.Cleared, ResolvedReason: "vanished", Detail: map[string]any{"text": "reallocated sectors"}},
		{Kind: "load", Severity: "critical", OpenedTS: t0, What: notify.Escalated,
			Detail: map[string]any{"value": 12.5, "normal": 3.0}},
		{Kind: "custom", Severity: "warning", OpenedTS: t0, What: notify.Opened},
	}
	events := []notify.Event{{Type: "oom_kill", Severity: "critical", TS: t0,
		Detail: map[string]any{"message": strings.Repeat("x", 400)}}}

	title, body := notify.Render("web1", 7, conds, events, "", t0)

	if title != "[Netra] web1: 7 notifications" {
		t.Errorf("title = %q", title)
	}
	for _, want := range []string{
		"OPEN warning: Filesystem nearly full /var (91% used), since 2026-11-18 11:00 UTC",
		"STILL OPEN critical: Failed units (nginx.service, cron.service), open for 2 d 2 h",
		"CLEARED: Stopped reporting, after 1 h 55 m",
		"NO LONGER REPORTED: Drive errors sdb (reallocated sectors), after 0 s",
		"WORSE critical: Load above normal (12.5, normal under 3)",
		"OPEN warning: custom, since",
		"EVENT critical: oom_kill at 12:00:00 UTC: " + strings.Repeat("x", 300) + "…",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("body lacks %q:\n%s", want, body)
		}
	}
	if strings.Contains(body, "/hosts/") {
		t.Errorf("no hub URL, yet a link: %q", body)
	}
}

func TestRenderNamesTheStuckTasks(t *testing.T) {
	conds := []notify.Condition{
		{Kind: "stuck-tasks", Severity: "warning", OpenedTS: t0, What: notify.Opened,
			Detail: map[string]any{"count": 5.0, "tasks": []any{"nfsd (pid 812)", "ls (pid 900)"}}},
		{Kind: "stuck-tasks", Severity: "warning", OpenedTS: t0, What: notify.Opened,
			Detail: map[string]any{"count": 1.0}},
		{Kind: "stuck-tasks", Severity: "warning", OpenedTS: t0, What: notify.Opened},
	}
	_, body := notify.Render("nas", 7, conds, nil, "", t0)
	for _, want := range []string{
		"OPEN warning: Stuck tasks (5, longest nfsd (pid 812), ls (pid 900)), since",
		"OPEN warning: Stuck tasks (1), since",
		"OPEN warning: Stuck tasks, since",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("body lacks %q:\n%s", want, body)
		}
	}
}

// A load condition raised while md arrays were at work says so, whether the
// detail came straight from the scan ([]string) or back from JSON ([]any).
func TestRenderNamesTheArraysAtWorkBesideTheLoad(t *testing.T) {
	conds := []notify.Condition{
		{Kind: "load", Severity: "warning", OpenedTS: t0, What: notify.Opened,
			Detail: map[string]any{"value": 9.0, "normal": 1.5, "md_sync": []any{"md1 check", "md2 check"}}},
		{Kind: "load", Subject: "x", Severity: "critical", OpenedTS: t0, What: notify.Escalated,
			Detail: map[string]any{"md_sync": []string{"md0 resync"}}},
	}
	_, body := notify.Render("nas", 7, conds, nil, "", t0)
	for _, want := range []string{
		"Load above normal (9, normal under 1.5; md1 check, md2 check running)",
		"Load above normal x (md0 resync running)",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("body lacks %q:\n%s", want, body)
		}
	}
}

// A degraded array says how many members are missing and whether a rebuild is
// bringing them back.
func TestRenderArray(t *testing.T) {
	tests := []struct {
		name   string
		detail map[string]any
		want   string
	}{
		{
			name: "rebuilding, progress rounded down",
			detail: map[string]any{"degraded": 1.0, "raid_disks": 4.0, "sync_action": "recover",
				"sync_done": 379.0, "sync_total": 1000.0},
			want: "md0 (1 of 4 members missing, rebuilding 37%), since",
		},
		{
			name:   "rebuilding without progress",
			detail: map[string]any{"degraded": 1.0, "raid_disks": 4.0, "sync_action": "recover"},
			want:   "md0 (1 of 4 members missing, rebuilding), since",
		},
		{
			name:   "idle",
			detail: map[string]any{"degraded": 1.0, "raid_disks": 4.0, "sync_action": "idle"},
			want:   "md0 (1 of 4 members missing, not rebuilding), since",
		},
		{
			name: "a check restores nothing",
			detail: map[string]any{"degraded": 1.0, "raid_disks": 4.0, "sync_action": "check",
				"sync_done": 379.0, "sync_total": 1000.0},
			want: "md0 (1 of 4 members missing, not rebuilding), since",
		},
		{
			name: "nor does a resync",
			detail: map[string]any{"degraded": 1.0, "raid_disks": 4.0, "sync_action": "resync",
				"sync_done": 379.0, "sync_total": 1000.0},
			want: "md0 (1 of 4 members missing, not rebuilding), since",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, body := notify.Render("nas", 7, []notify.Condition{{Kind: "array", Subject: "md0",
				Severity: "critical", OpenedTS: t0, What: notify.Opened, Detail: tt.detail}}, nil, "", t0)
			if !strings.Contains(body, tt.want) {
				t.Errorf("body lacks %q:\n%s", tt.want, body)
			}
		})
	}
}

// Kernel text reaches the title, and the title is a mail header: a CR/LF in
// a process name must not start a new header line.
func TestRenderStripsControlCharacters(t *testing.T) {
	events := []notify.Event{{Type: "oom_kill", Subject: "x\r\nBcc: evil@example.com", Severity: "critical", TS: t0,
		Detail: map[string]any{"message": "Killed process 1 (x\r\nX-Foo: y)\x00"}}}
	title, body := notify.Render("web\n1", 1, nil, events, "", t0)
	if strings.ContainsAny(title, "\r\n\x00") {
		t.Errorf("title carries a control character: %q", title)
	}
	if strings.Contains(body, "\r") || strings.Contains(body, "\x00") || strings.Contains(body, "\nBcc:") {
		t.Errorf("body carries a control character: %q", body)
	}
}

// An onset that is only a floor is said as one.
func TestRenderOpenedAtLeast(t *testing.T) {
	c := notify.Condition{Kind: "disk", Subject: "/var", Severity: "warning",
		OpenedTS: t0.Add(-7 * 24 * time.Hour), OpenedAtLeast: true, What: notify.Opened}
	title, _ := notify.Render("h", 1, []notify.Condition{c}, nil, "", t0)
	if !strings.Contains(title, "since before 2026-11-11 12:00 UTC") {
		t.Errorf("opened = %q", title)
	}
	c.What = notify.Reminder
	title, _ = notify.Render("h", 1, []notify.Condition{c}, nil, "", t0)
	if !strings.Contains(title, "open for over 7 d 0 h") {
		t.Errorf("reminder = %q", title)
	}
}

func TestMutableKind(t *testing.T) {
	for kind, want := range map[string]bool{
		"": true, "disk": true, "failed-units": true, "disk_error": true, "array": true,
		"mdraid": true, "disks": false, "DISK": false,
	} {
		if got := notify.MutableKind(kind); got != want {
			t.Errorf("MutableKind(%q) = %v, want %v", kind, got, want)
		}
	}
}

func TestRenderFailedUnitsCountOnly(t *testing.T) {
	title, _ := notify.Render("h", 1, []notify.Condition{{Kind: "failed-units", Severity: "warning",
		OpenedTS: t0, What: notify.Opened, Detail: map[string]any{"count": 3.0}}}, nil, "", t0)
	if !strings.Contains(title, "(3 failed)") {
		t.Errorf("title = %q", title)
	}
}

func TestDuration(t *testing.T) {
	for d, want := range map[time.Duration]string{
		-time.Second:                 "0 s",
		30 * time.Second:             "30 s",
		45 * time.Minute:             "45 m",
		3*time.Hour + 12*time.Minute: "3 h 12 m",
		52 * time.Hour:               "2 d 4 h",
	} {
		if got := notify.Duration(d); got != want {
			t.Errorf("Duration(%v) = %q, want %q", d, got, want)
		}
	}
}

// A CPU temperature judged under load names the chip's line it crossed, never
// the learned normal it was not judged against.
func TestRenderSaysUnderLoadAndTheLineCrossed(t *testing.T) {
	conds := []notify.Condition{
		{Kind: "temperature", Subject: "coretemp/Package id 0", Severity: "warning", OpenedTS: t0,
			What: notify.Opened, Detail: map[string]any{"value": 85.0, "normal": 31.0, "busy": true,
				"warn": 80.0, "crit": 100.0, "source": "device"}},
		{Kind: "temperature", Subject: "coretemp/Core 0", Severity: "critical", OpenedTS: t0,
			What: notify.Opened, Detail: map[string]any{"value": 101.0, "busy": true,
				"warn": 99.0, "crit": 100.0, "source": "device"}},
		{Kind: "temperature", Subject: "k10temp/Tctl", Severity: "critical", OpenedTS: t0,
			What: notify.Opened, Detail: map[string]any{"value": 96.0, "busy": true,
				"warn": 95.0, "crit": 95.0, "source": "baseline"}},
	}
	_, body := notify.Render("build1", 7, conds, nil, "", t0)
	for _, want := range []string{
		"Package id 0 (85, under load, above its 80 max)",
		"Core 0 (101, under load, past its 100 limit)",
		"Tctl (96, under load, past the 95 ceiling)",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("body lacks %q:\n%s", want, body)
		}
	}
	if strings.Contains(body, "normal under") {
		t.Errorf("a busy finding printed a normal:\n%s", body)
	}
}

// A load judged on its unexplained part says so beside the raw load5 the
// operator will see in `uptime`, whether the detail came straight from the
// scan or back from JSON; without `load` it reads as it always did. The
// unexplained number is the judged one -- smoothed when the detail has it,
// never past load5 -- and the normal is that part's.
func TestRenderSaysTheLoadCPUDoesNotExplain(t *testing.T) {
	conds := []notify.Condition{
		{Kind: "load", Subject: "a", Severity: "warning", OpenedTS: t0, What: notify.Opened,
			Detail: map[string]any{"value": 18.0, "smoothed": 19.0, "normal": 2.0,
				"load": 20.0, "explained": 1.0}},
		{Kind: "load", Subject: "b", Severity: "critical", OpenedTS: t0, What: notify.Opened,
			Detail: map[string]any{"value": 18.6, "load": 20.0, "explained": 1.4,
				"md_sync": []any{"md1 check"}}},
		{Kind: "load", Subject: "c", Severity: "warning", OpenedTS: t0, What: notify.Opened,
			Detail: map[string]any{"value": 20.0, "normal": 2.0,
				"md_sync": []string{"md1 check"}}},
		{Kind: "load", Subject: "d", Severity: "warning", OpenedTS: t0, What: notify.Opened,
			Detail: map[string]any{"value": 0.0, "smoothed": 9.0, "normal": 2.0,
				"load": 7.0, "explained": 7.0, "md_sync": []any{"md1 check"}}},
	}
	_, body := notify.Render("nas", 7, conds, nil, "", t0)
	for _, want := range []string{
		"Load above normal a (20, 19 not explained by CPU, normally under 2)",
		"Load above normal b (20, 18.6 not explained by CPU; md1 check running)",
		"Load above normal c (20, normal under 2; md1 check running)",
		"Load above normal d (7, 7 not explained by CPU, normally under 2; md1 check running)",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("body lacks %q:\n%s", want, body)
		}
	}
}
