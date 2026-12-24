package dl

// Tests for the auto-kick watchdog (watchSlow / slowKickState): the rule that
// a live-but-crawling download gets a fresh connection, and the four gates
// that keep the rule honest - the slow window, the cooldown, the kick budget
// and the no-Range / phase checks.

import (
	"bytes"
	"fmt"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"
	"time"
)

// withSlowTuning shrinks the watchdog's clocks for one test. Every knob the
// decision reads is restored on cleanup, so tests do not inherit each
// other's timing.
func withSlowTuning(t *testing.T, every, window, cooldown, afterLog time.Duration, threshold int64, maxKicks int) {
	t.Helper()
	prevEvery, prevWin, prevCool, prevAfter := slowEvery, slowWindow, kickCooldown, slowAfterLog
	prevThresh, prevMax := slowThreshold, maxAutoKicks
	slowEvery, slowWindow, kickCooldown, slowAfterLog = every, window, cooldown, afterLog
	slowThreshold, maxAutoKicks = threshold, maxKicks
	t.Cleanup(func() {
		slowEvery, slowWindow, kickCooldown, slowAfterLog = prevEvery, prevWin, prevCool, prevAfter
		slowThreshold, maxAutoKicks = prevThresh, prevMax
	})
}

// drive runs a sequence of samples against one state and checks every tick's
// action. `after` is the time since the previous sample.
func drive(t *testing.T, st *slowKickState, ranged bool, samples []slowSample) {
	t.Helper()
	now := time.Unix(1_700_000_000, 0)
	for i, s := range samples {
		now = now.Add(s.after)
		if got := st.tick(s.speed, ranged, s.phase, now); got != s.want {
			t.Errorf("tick %d (after %s, speed %d, phase %q): got %q, want %q",
				i, s.after, s.speed, s.phase, got, s.want)
		}
	}
}

type slowSample struct {
	after time.Duration
	speed int64
	phase string
	want  string
}

// TestSlowKickWaitsForTheWindow: the first slow sample only starts the
// clock; the kick fires once the crawl has persisted for slowWindow. A fast
// tick in between resets the clock, so a ramp-up never reads as a collapse.
func TestSlowKickWaitsForTheWindow(t *testing.T) {
	withSlowTuning(t, 5*time.Second, 15*time.Second, time.Minute, 6*time.Second, 1<<20, 3)
	var st slowKickState
	fast, crawl := int64(1<<20), int64(1000)

	drive(t, &st, true, []slowSample{
		{0, crawl, "", slowActNone},                // clock starts
		{5 * time.Second, crawl, "", slowActNone},  // 5s < 15s
		{5 * time.Second, fast, "", slowActNone},   // recovery resets the clock
		{5 * time.Second, crawl, "", slowActNone},  // clock restarts here
		{5 * time.Second, crawl, "", slowActNone},  // 5s < 15s
		{11 * time.Second, crawl, "", slowActKick}, // 16s >= 15s
	})
}

// TestSlowKickCooldown: after one kick the row is not kicked again until the
// cooldown has passed, no matter how long it stays slow.
func TestSlowKickCooldown(t *testing.T) {
	withSlowTuning(t, time.Second, time.Second, 10*time.Second, 100*time.Millisecond, 1<<20, 5)
	var st slowKickState
	crawl := int64(7)

	drive(t, &st, true, []slowSample{
		{0, crawl, "", slowActNone},
		{time.Second, crawl, "", slowActKick},
		{time.Second, crawl, "", slowActLogAfter},  // outcome of kick 1
		{time.Second, crawl, "", slowActNone},      // window restarts
		{time.Second, crawl, "", slowActNone},      // still inside cooldown
		{10 * time.Second, crawl, "", slowActKick}, // cooldown over, window over
	})
}

// TestSlowKickBudgetAndRecovery: three kicks cap the thrash while the row
// never recovers; one tick at or above the threshold earns a fresh budget.
func TestSlowKickBudgetAndRecovery(t *testing.T) {
	withSlowTuning(t, time.Second, time.Second, time.Second, 100*time.Millisecond, 1<<20, 2)
	var st slowKickState
	crawl, fast := int64(7), int64(1<<30)

	drive(t, &st, true, []slowSample{
		{0, crawl, "", slowActNone},
		{time.Second, crawl, "", slowActKick},     // kick 1
		{time.Second, crawl, "", slowActLogAfter}, // outcome of kick 1
		{time.Second, crawl, "", slowActNone},     // window restarts
		{time.Second, crawl, "", slowActKick},     // kick 2 (budget: 2)
		{time.Second, crawl, "", slowActLogAfter}, // outcome of kick 2
		{time.Second, crawl, "", slowActNone},     // window restarts
		{time.Second, crawl, "", slowActNone},     // budget gone - no kick 3
		{time.Second, fast, "", slowActNone},      // recovery: budget resets
		{time.Second, crawl, "", slowActNone},     // window restarts
		{time.Second, crawl, "", slowActKick},     // fresh budget: kick 3
	})
}

// TestSlowKickSkipsNoRangeHost: a host that answers every request from byte
// 0 would re-read the whole prefix on each kick. That is waste, not a boost
// - the skip is logged once and no kick ever happens.
func TestSlowKickSkipsNoRangeHost(t *testing.T) {
	withSlowTuning(t, time.Second, time.Second, time.Second, 100*time.Millisecond, 1<<20, 3)
	var st slowKickState
	crawl := int64(7)

	drive(t, &st, false, []slowSample{
		{0, crawl, "", slowActSkipNoRange}, // logged once
		{time.Second, crawl, "", slowActNone},
		{60 * time.Second, crawl, "", slowActNone}, // never a kick
	})
}

// TestSlowKickPhaseGate: a row that is already waiting or re-reading is not
// a throughput collapse - its phase says what is wrong, so the slow clock
// does not run while the phase is set.
func TestSlowKickPhaseGate(t *testing.T) {
	withSlowTuning(t, time.Second, time.Second, time.Second, 100*time.Millisecond, 1<<20, 3)
	var st slowKickState
	crawl := int64(7)

	drive(t, &st, true, []slowSample{
		{0, crawl, "", slowActNone},                   // clock starts
		{time.Second, crawl, "resuming", slowActNone}, // phase set: clock resets
		{time.Second, crawl, "", slowActNone},         // clock restarts
		{time.Second, crawl, "", slowActKick},         // window met on schedule
	})
}

// TestSlowKickNeverFiresOnHealthySpeed: the ordinary case - a row above the
// line, forever, costs nothing and is never touched.
func TestSlowKickNeverFiresOnHealthySpeed(t *testing.T) {
	withSlowTuning(t, time.Second, time.Second, time.Second, 100*time.Millisecond, 1<<20, 3)
	var st slowKickState

	for i := 0; i < 100; i++ {
		got := st.tick(10<<20, true, "", time.Unix(1_700_000_000, 0).Add(time.Duration(i)*time.Second))
		if got != slowActNone {
			t.Fatalf("healthy tick %d: got %q, want no action", i, got)
		}
	}
}

// TestAutoKickRescuesCrawlingDownload is the end-to-end promise: the first
// connection accepts the request and then sends nothing (alive, crawling -
// bytes never arrive). The stall watchdog is pushed out of the way (one
// hour), so ONLY the slow-kick watcher can save the row. It must force one
// fresh connection, the file must complete, and the bytes must be intact.
func TestAutoKickRescuesCrawlingDownload(t *testing.T) {
	withSlowTuning(t, 20*time.Millisecond, 150*time.Millisecond, time.Hour, 6*time.Millisecond, 1<<40, 3)
	prevStall := stallLimit
	stallLimit = time.Hour
	t.Cleanup(func() { stallLimit = prevStall })

	blob := make([]byte, 200<<10)
	if _, err := rand.Read(blob); err != nil {
		t.Fatal(err)
	}
	var attempts atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead {
			w.Header().Set("Accept-Ranges", "bytes")
			w.Header().Set("Content-Length", fmt.Sprint(len(blob)))
			w.WriteHeader(http.StatusOK)
			return
		}
		// The first transfer: headers, then silence - a socket that is alive
		// but crawls at zero. Every later one serves the file.
		if attempts.Add(1) == 1 {
			w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-%d/%d", len(blob)-1, len(blob)))
			w.WriteHeader(http.StatusPartialContent)
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			return
		}
		http.ServeContent(w, r, "clip.mp4", time.Unix(0, 0), bytes.NewReader(blob))
	}))
	t.Cleanup(srv.Close)

	m := newTestManager(t, srv)
	item, err := m.Start(srv.URL+"/clip.mp4", "")
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	done := waitStatus(t, m, item.ID, StatusDone)

	if got := attempts.Load(); got < 2 {
		t.Errorf("server saw %d transfer attempt(s), want >= 2: the slow-kick watchdog never reconnected", got)
	}
	if done.ReceivedBytes != int64(len(blob)) {
		t.Errorf("received = %d, want %d", done.ReceivedBytes, len(blob))
	}
	got, err := os.ReadFile(done.Path)
	if err != nil {
		t.Fatalf("reading: %v", err)
	}
	if !bytes.Equal(got, blob) {
		t.Fatal("file differs from the source after the auto-kick")
	}
}
