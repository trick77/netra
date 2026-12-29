package main

import (
	"testing"
	"time"

	tknotify "github.com/trick77/toolkit/notify"

	"github.com/trick77/netra/internal/hub/notify"
)

// Each channel keeps its name from the full set. A first send has the full
// timeout, a redelivery gives up well before it.
func TestSingleChannels(t *testing.T) {
	urls := []string{"ntfy://ntfy.example.com/alerts", "ntfy://ntfy.example.com/ops"}
	all, err := tknotify.NewChannels(urls)
	if err != nil {
		t.Fatal(err)
	}
	got, err := singleChannels(urls, all.Labels())
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != len(urls) {
		t.Fatalf("got %d channels, want %d", len(got), len(urls))
	}
	for i, c := range got {
		if c.Label != all.Labels()[i] {
			t.Errorf("channel %d is called %q, want %q", i, c.Label, all.Labels()[i])
		}
		for _, s := range []struct {
			name   string
			sender notify.Sender
			want   time.Duration
		}{
			{"first", c.First, tknotify.SendTimeout},
			{"redelivery", c.Redelivery, redeliveryTimeout},
		} {
			single, ok := s.sender.(*tknotify.Channels)
			if !ok || len(single.Labels()) != 1 || single.Timeout() != s.want {
				t.Errorf("channel %d, %s sender = %+v, want one channel with a timeout of %v", i, s.name, s.sender, s.want)
			}
		}
	}
	if redeliveryTimeout >= tknotify.SendTimeout {
		t.Errorf("redeliveryTimeout = %v, want below %v", redeliveryTimeout, tknotify.SendTimeout)
	}
}
