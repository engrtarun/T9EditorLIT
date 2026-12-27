// Package dl is the fast multi-segment downloader behind the in-built
// browser's download button.
//
// The 1DM trick: one file is fetched with several parallel HTTP Range
// connections instead of one. A single socket cannot fill a fast pipe —
// latency × window size caps it — while eight sockets on the same file
// routinely multiply the throughput several times over. The daemon is the
// right owner for this work: it already holds the app's network access, it
// outlives the window, and it never buffers the payload — every 64 KiB read
// goes straight to disk with WriteAt, so a 5 GB file costs 512 KiB of RAM
// with eight segments in flight (the AGENTS.md zero-RAM rule).
//
// State that must survive a pause, a crash or a daemon restart lives in a
// `<file>.part.json` sidecar next to the partial file: the URL, the server's
// ETag, and each segment's byte offset. Resume re-issues Range requests from
// exactly where the writers stopped; if the ETag changed the file is
// different now and the resume is refused rather than corrupted.
package dl

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// The statuses the UI mirrors. Terminal ones stop the poller's timer.
const (
	StatusRunning   = "running"
	StatusPaused    = "paused"
	StatusDone      = "done"
	StatusError     = "error"
	StatusCancelled = "cancelled"
)

const (
	// DefaultSegments is the parallel connection count for a range-capable
	// file. Eight is the sweet spot on a consumer link: beyond ~16 the gains
	// flatten and some servers start refusing.
	DefaultSegments = 8

	// DefaultMinSegmentBytes is the size below which splitting is a loss:
	// the setup round-trips cost more than the parallelism gains.
	DefaultMinSegmentBytes = 8 << 20 // 8 MiB

	// BufferBytes is one segment's read buffer. The pool reuses them, so the
	// steady-state cost is segments × BufferBytes per download — at the hard
	// ceiling (32 sockets) that is 16 MiB, which the Zero-RAM rule can afford.
	//
	// 512 KiB instead of 256 KiB: on a 300 Mbit+ link the read side is the
	// limit, and every extra half-megabyte halves the wakeups per megabyte.
	// The write side was never the limit (a 64 KiB WriteAt loop does ~470 MB/s
	// on this box's NVMe). A stalled socket also gets 512 KiB of slack before
	// the reader parks.
	BufferBytes = 512 << 10

	// MaxRetries is no longer a budget the download dies on: a transient
	// failure keeps retrying (that is what a multi-hour transfer needs), and
	// only a permanent refusal or the stall watchdog ends the row. It remains
	// the reference point tests use for "more than a handful of blips".
	MaxRetries = 5

	// IdleTimeout drops a server that sends nothing for this long instead
	// of hanging the row at "0% 0.0 MB" forever — file hosts stall mid-
	// transfer constantly (the 45 GB Lucifer paste that never moved one
	// byte). The reconnect resumes from the exact offset on disk, so
	// nothing is ever re-fetched twice.
	IdleTimeout = 30 * time.Second

	// ResponseHeaderTimeout bounds the wait for a server's first answer.
	// There is no overall client timeout (huge files take hours), so this
	// is what stops a silent host from hanging Do() indefinitely.
	ResponseHeaderTimeout = 15 * time.Second

	// HugeBytes is the size past which extra parallel connections still
	// pay off: 45–90 GB over the default eight sockets leaves real
	// throughput on the table, so huge files get more.
	HugeBytes    = 1 << 30 // 1 GiB
	HugeSegments = 24

	// HardMaxSegments is the ceiling. Some hosts refuse or throttle above a
	// dozen connections on one file — but the 429 machinery below makes a
	// higher ceiling safe: a host that answers `too many connections` halves
	// the budget (slowDown) and earns sockets back one at a time (speedUp),
	// so a host that wanted five still gets five. On CDNs that scale per
	// connection (~1 MB/s each) the extra sockets are the whole difference.
	HardMaxSegments = 32

	// keepTerminalFor is how long a finished row stays in the list before
	// List() drops it, so a long-running daemon cannot grow the queue
	// forever.
	keepTerminalFor = 15 * time.Minute

	// maxItems bounds the list; the oldest terminal rows go first.
	maxItems = 50

	// autoResumeMax is how many interrupted rows a daemon start picks back up
	// on its own.
	//
	// It used to be 2, which is how a user with three files in flight found
	// one of them silently parked after an update restarted the daemon: the
	// row was not paused by anybody, it just never got a worker. A row that
	// was RUNNING when the process died is the user's intent, so it comes
	// back. Eight is the RAM ceiling, not an opinion: 8 rows × 32 sockets ×
	// 256 KiB = 64 MiB worst case, and the realistic case (8 × 8) is 16 MiB.
	autoResumeMax = 8
)

// ErrNotFound is returned when an id is not in the queue.
var ErrNotFound = errors.New("no such download")

// ErrBusy is returned when an action does not fit the item's status (pause
// on a finished download, resume on a running one, ...).
var ErrBusy = errors.New("that download is not in a state where that works")

// Item is one row of the queue — exactly the shape the frontend's
// `DownloadItem` mirrors, down to the camelCase tags. The bytes are counted
// here; the UI only draws what it reads.
type Item struct {
	ID            string `json:"id"`
	URL           string `json:"url"`
	Filename      string `json:"filename"`
	Path          string `json:"path"`
	TotalBytes    int64  `json:"totalBytes"`
	ReceivedBytes int64  `json:"receivedBytes"`
	SpeedBps      int64  `json:"speedBps"`
	Segments      int    `json:"segments"`
	Status        string `json:"status"`
	Error         string `json:"error,omitempty"`
	// Phase is a transient, UI-facing hint about what the row is doing that
	// the counters cannot say on their own. Empty means "just downloading".
	// `resuming` is the important one: a server that ignores Range always
	// answers from byte 0, so the bytes already on disk must be read again
	// before the writer can continue. That re-read is real network work and
	// used to look like a dead 0.0 MB/s row.
	Phase string `json:"phase,omitempty"`
	// ReReadBytes is how much of the prefix has been read a second time for
	// this row (cumulative). It is honest waste, shown so a user can see why
	// a resume is not instant on a host without Range support.
	ReReadBytes int64 `json:"rereadBytes,omitempty"`
	// StartedAt / FinishedAt are Unix milliseconds. They are what the
	// downloads panel shows as "started", "finished" and "took N minutes";
	// without them a finished row is just a name and a size.
	StartedAt  int64 `json:"startedAt,omitempty"`
	FinishedAt int64 `json:"finishedAt,omitempty"`
	// DiskFreeBytes is how much room the download folder still has, in
	// bytes. The panel shows it next to the size of the file being fetched,
	// so "storage kam hai" is visible before a 21 GB row dies three hours
	// later on a full disk. 0 means the platform could not tell us — the UI
	// says nothing rather than guessing.
	DiskFreeBytes int64 `json:"diskFreeBytes,omitempty"`
}

// Options configure a Manager. Zero values get the defaults above.
type Options struct {
	// Dir is the destination folder. Empty means the user's Downloads
	// folder.
	Dir string
	// Log receives the download lifecycle lines.
	Log *slog.Logger
	// Segments overrides the parallel connection count (tests use 4).
	Segments int
	// MinSegmentBytes overrides the splitting threshold (tests use 64 KiB).
	MinSegmentBytes int64
	// Client is injected by tests; nil builds the default one.
	Client *http.Client
	// SettingsPath overrides where the startup settings cache lives. Empty
	// means DefaultSettingsPath(); tests pass a temp file so they never read
	// or write the real one.
	SettingsPath string
}

// Manager owns the queue. It is safe for concurrent use.
type Manager struct {
	dir             string
	segments        int
	minSegmentBytes int64
	autoResume      bool
	notifyDone      bool
	// settingsPath is the daemon's startup cache of the settings the app
	// pushed. The app's SQLite row is the source of truth; this file exists
	// because the daemon may start (or be restarted by the supervisor) before
	// the app has a chance to push, and `autoResume` decides what happens to
	// interrupted rows during New() - before any HTTP route is listening.
	settingsPath string
	client       *http.Client
	log          *slog.Logger

	mu    sync.Mutex
	items map[string]*download
}

// New builds a manager and makes sure the destination folder exists.
func New(opts Options) (*Manager, error) {
	dir := opts.Dir
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil, fmt.Errorf("cannot locate the Downloads folder: %w", err)
		}
		dir = filepath.Join(home, "Downloads")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("cannot create the download folder: %w", err)
	}

	log := opts.Log
	if log == nil {
		log = slog.Default()
	}
	segs := opts.Segments
	if segs <= 0 {
		segs = DefaultSegments
	}
	minSeg := opts.MinSegmentBytes
	if minSeg <= 0 {
		minSeg = DefaultMinSegmentBytes
	}
	client := opts.Client
	if client == nil {
		client = &http.Client{
			// No global Timeout: a 5 GB file legitimately takes hours. The
			// dial and TLS handshakes still time out, so a dead host fails
			// in seconds instead of hanging a row forever.
			Transport: &http.Transport{
				Proxy:               http.ProxyFromEnvironment,
				DialContext:         dialTuned,
				TLSHandshakeTimeout: 10 * time.Second,
				MaxIdleConnsPerHost: HardMaxSegments + 2,
				// One long stream, not a page load: HTTP/1.1 lets Windows
				// autotune the TCP receive window, while h2 flow-control
				// windows would cap the same stream at a few MB per RTT.
				ForceAttemptHTTP2:     false,
				ReadBufferSize:        BufferBytes,
				WriteBufferSize:       BufferBytes,
				DisableCompression:    true,
				ResponseHeaderTimeout: ResponseHeaderTimeout,
			},
		}
	}

	m := &Manager{
		dir:             dir,
		segments:        segs,
		minSegmentBytes: minSeg,
		autoResume:      true,
		notifyDone:      true,
		settingsPath:    opts.SettingsPath,
		client:          client,
		log:             log,
		items:           map[string]*download{},
	}
	// The app's SQLite row is the source of truth, but it may not have been
	// pushed yet: the daemon can be restarted by the supervisor at any time.
	// The last applied settings are cached here, and they are read BEFORE
	// recovery, because `autoResume` decides whether an interrupted row
	// continues or comes back paused.
	if cached, ok := loadCachedSettings(m.settingsPath); ok {
		conns := cached.Connections
		if conns <= 0 {
			conns = segs
		}
		if conns > HardMaxSegments {
			conns = HardMaxSegments
		}
		if cached.SaveDir != "" && os.MkdirAll(cached.SaveDir, 0o755) == nil {
			m.dir = cached.SaveDir
		}
		m.segments = conns
		m.autoResume = cached.AutoResume
		m.notifyDone = cached.NotifyDone
		log.Info("download settings restored",
			"connections", m.segments, "dir", m.dir, "autoResume", m.autoResume)
	}
	// A daemon restart must not look like "my download never started": the
	// `.part.json` sidecars on disk are the queue's memory, and every one of
	// them becomes a paused row the user can resume.
	m.recoverPartials()
	return m, nil
}

// recoverPartials adopts the sidecars a previous daemon left behind.
//
// It runs once, at startup, before anything is listening: the list the UI
// polls then shows the interrupted downloads instead of an empty panel, which
// is what made a 45 GB transfer look like it had never begun. A sidecar whose
// segments are all complete but whose rename never happened (Windows can hold
// a freshly written file for a moment) is finished right here.
func (m *Manager) recoverPartials() {
	entries, err := os.ReadDir(m.dir)
	if err != nil {
		return
	}
	var resume []*download
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".part.json") {
			continue
		}
		sidePath := filepath.Join(m.dir, e.Name())
		b, err := os.ReadFile(sidePath)
		if err != nil {
			continue
		}
		var sc sidecar
		if json.Unmarshal(b, &sc) != nil || sc.Version != 1 || sc.TotalBytes <= 0 {
			continue
		}
		partPath := strings.TrimSuffix(sidePath, ".json")
		st, err := os.Stat(partPath)
		if err != nil {
			_ = os.Remove(sidePath) // a sidecar without its partial is litter
			continue
		}
		if st.Size() < sc.TotalBytes {
			_ = os.Truncate(partPath, sc.TotalBytes)
		}

		filename := sc.Filename
		if filename == "" {
			filename = strings.TrimSuffix(filepath.Base(partPath), ".part")
		}
		d := &download{
			id:           newID(),
			url:          sc.URL,
			referer:      sc.Referer,
			filename:     filename,
			partPath:     partPath,
			sidePath:     sidePath,
			totalBytes:   sc.TotalBytes,
			ranged:       sc.Ranged,
			etag:         sc.ETag,
			lastModified: sc.LastModified,
			status:       StatusPaused,
			client:       m.client,
			log:          m.log,
			maxSegs:      m.segments,
			minSegBytes:  m.minSegmentBytes,
			stallLimit:   stallLimit,
			stallEvery:   stallEvery,
			idleTimeout:  idleTimeout,
		}
		var got int64
		for _, s := range sc.Segments {
			seg := &segment{start: s.Start, end: s.End}
			if s.Done > 0 && s.Done <= seg.length() {
				seg.done.Store(s.Done)
				got += s.Done
			}
			d.segs = append(d.segs, seg)
		}
		if len(d.segs) == 0 {
			continue
		}
		d.received.Store(got)

		if got >= d.totalBytes && d.totalBytes > 0 {
			// Every byte is on disk; only the last step is missing.
			d.status = StatusRunning
			d.finishLocked()
			d.log.Info("finished an interrupted download at startup",
				"path", partPath, "status", d.status)
		} else {
			d.log.Info("recovered an unfinished download",
				"path", partPath, "have", got, "total", d.totalBytes)
			diagf("recover id=%s file=%s at=%d/%d", d.id, d.filename, got, d.totalBytes)
			// A row that was RUNNING when the daemon died was not paused by
			// the user — it was interrupted. Leaving it paused is how a
			// background download looks like it "band ho gaya": the bytes are
			// there, the queue shows it, and nothing is moving. It continues.
			//
			// Capped: a crash with five rows in flight must not come back as
			// five transfers × sixteen sockets on a box that is already short
			// of RAM. The rest stay paused with a Resume button.
			if sc.Running && m.autoResume && len(resume) < autoResumeMax {
				resume = append(resume, d)
			}
		}
		m.items[d.id] = d
	}
	for _, d := range resume {
		if err := d.resume(); err != nil {
			d.log.Warn("could not auto-resume an interrupted download",
				"id", d.id, "err", err)
			diagf("auto-resume fail id=%s err=%v", d.id, err)
			continue
		}
		d.log.Info("auto-resumed an interrupted download", "id", d.id, "file", d.filename)
		diagf("auto-resume id=%s file=%s", d.id, d.filename)
	}
}

// Dir is the destination folder downloads land in.
func (m *Manager) Dir() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.dir
}

// CanDelete reports whether the daemon will delete this path on the user's
// explicit request (the downloads history's delete button). Three gates, in
// order: the path must sit INSIDE the download folder (no `..\..` escapes,
// no "C:\Windows"), it must not be a `.part`/sidecar this queue could still
// be writing, and it must not be the final path of a row still running or
// paused. Everything else — a finished file the user is done with — deletes.
func (m *Manager) CanDelete(path string) bool {
	clean := filepath.Clean(path)
	m.mu.Lock()
	dir := m.dir
	m.mu.Unlock()

	rel, err := filepath.Rel(dir, clean)
	if err != nil || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		return false
	}
	base := filepath.Base(clean)
	if strings.HasSuffix(base, ".part") || strings.HasSuffix(base, ".part.json") {
		return false
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	for _, d := range m.items {
		if d.status != StatusRunning && d.status != StatusPaused {
			continue
		}
		if strings.EqualFold(strings.TrimSuffix(d.partPath, ".part"), clean) {
			return false
		}
	}
	return true
}

// DeletePartial removes the partial artifacts of a download the user asked to
// delete from storage — `<path>.part` and `<path>.part.json` — without ever
// touching the finished file.
//
// The history's "file bhi delete karo" action needs this because a failed or
// cancelled row leaves only a `.part` behind: the final path does not exist,
// so the finished-file delete would answer "already gone" and the gigabytes
// would stay. The same three gates as CanDelete apply: inside the download
// folder, not owned by a running/paused row, and the caller passes the final
// path (never a `.part`).
func (m *Manager) DeletePartial(finalPath string) error {
	clean := filepath.Clean(finalPath)
	m.mu.Lock()
	dir := m.dir
	m.mu.Unlock()

	rel, err := filepath.Rel(dir, clean)
	if err != nil || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		return errors.New("ye file download folder ke andar nahi hai")
	}
	base := filepath.Base(clean)
	if strings.HasSuffix(base, ".part") || strings.HasSuffix(base, ".part.json") {
		return errors.New("final path do, .part nahi")
	}

	m.mu.Lock()
	for _, d := range m.items {
		if d.status != StatusRunning && d.status != StatusPaused {
			continue
		}
		if strings.EqualFold(strings.TrimSuffix(d.partPath, ".part"), clean) {
			m.mu.Unlock()
			return ErrBusy
		}
	}
	m.mu.Unlock()

	var firstErr error
	for _, p := range []string{clean + ".part", clean + ".part.json"} {
		if rmErr := os.Remove(p); rmErr != nil && !os.IsNotExist(rmErr) && firstErr == nil {
			firstErr = rmErr
		}
	}
	return firstErr
}

// Settings is the part of the queue's configuration the app owns.
//
// The app stores it in SQLite and pushes it here over HTTP; the daemon never
// writes that database. That direction matters: a daemon restart (the
// supervisor restarts it, the updater swaps it) must not silently forget what
// the user chose, and two writers to one sqlite file is how a settings table
// starts disagreeing with itself.
type Settings struct {
	// Connections is the per-download socket budget, 1..HardMaxSegments.
	// It applies to the next download; a running row keeps its plan.
	Connections int `json:"connections"`
	// SaveDir is the destination folder. Empty means the user's Downloads.
	SaveDir string `json:"saveDir"`
	// AutoResume continues interrupted rows when the daemon starts.
	AutoResume bool `json:"autoResume"`
	// NotifyDone is the app's completion toast. The daemon never shows a
	// notification; it keeps the flag only so its settings answer round-trips
	// the exact object the app saved (the API rejects unknown fields).
	NotifyDone bool `json:"notifyDone"`
}

// Settings returns what the queue is actually using (not what was asked for:
// the save folder is resolved to an absolute path and the connections value is
// clamped, so the UI can show the truth).
func (m *Manager) Settings() Settings {
	m.mu.Lock()
	defer m.mu.Unlock()
	return Settings{
		Connections: m.segments,
		SaveDir:     m.dir,
		AutoResume:  m.autoResume,
		NotifyDone:  m.notifyDone,
	}
}

// DefaultSettingsPath is the daemon's startup cache of the app's settings:
// `%LOCALAPPDATA%\T9EditorLIT\dl-settings.json` on Windows.
//
// It is a mirror, not a second source of truth. The app writes the SQLite row
// and pushes it; this file only makes the FIRST second of daemon life (before
// any route is listening) match the last thing the user chose.
func DefaultSettingsPath() string {
	base, err := os.UserCacheDir()
	if err != nil || base == "" {
		base = os.TempDir()
	}
	return filepath.Join(base, "T9EditorLIT", "dl-settings.json")
}

func loadCachedSettings(path string) (Settings, bool) {
	if path == "" {
		return Settings{}, false
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return Settings{}, false
	}
	var s Settings
	if json.Unmarshal(b, &s) != nil {
		return Settings{}, false
	}
	return s, true
}

func saveCachedSettings(path string, s Settings) error {
	if path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// ApplySettings validates the numbers, creates the folder, and makes them the
// defaults for every later Start. Existing rows are deliberately untouched:
// changing a running download's split under live writers is how two writers
// land on the same bytes.
func (m *Manager) ApplySettings(in Settings) (Settings, error) {
	conns := in.Connections
	if conns <= 0 {
		conns = DefaultSegments
	}
	if conns > HardMaxSegments {
		conns = HardMaxSegments
	}
	if conns < 1 {
		conns = 1
	}

	dir := strings.TrimSpace(in.SaveDir)
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return Settings{}, fmt.Errorf("cannot locate the Downloads folder: %w", err)
		}
		dir = filepath.Join(home, "Downloads")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return Settings{}, fmt.Errorf("download folder ban nahi paya: %w", err)
	}

	m.mu.Lock()
	m.segments = conns
	m.dir = dir
	m.autoResume = in.AutoResume
	m.notifyDone = in.NotifyDone
	out := Settings{
		Connections: conns,
		SaveDir:     dir,
		AutoResume:  in.AutoResume,
		NotifyDone:  in.NotifyDone,
	}
	path := m.settingsPath
	m.mu.Unlock()

	if err := saveCachedSettings(path, out); err != nil {
		// A settings cache that cannot be written must not fail the save:
		// the app's SQLite copy is the durable one and it already succeeded.
		m.log.Warn("download settings cache not written", "err", err)
	}

	m.log.Info("download settings applied",
		"connections", conns, "dir", dir, "autoResume", in.AutoResume)
	return out, nil
}

// forget drops a dead row so the same URL can start again.
func (m *Manager) forget(id string) {
	m.mu.Lock()
	delete(m.items, id)
	m.mu.Unlock()
}

// signedURLExpiry reads the expiry a signed URL carries, when it carries one.
//
// File hosts hand out time-limited links: R2/S3 v4 (`X-Amz-Date` +
// `X-Amz-Expires`), CloudFront/S3 v2 (`Expires`, unix seconds). A row resumed
// after that moment can only ever answer 403 — the bytes are still on disk,
// but the link is dead, and the signature cannot be refreshed from inside the
// daemon (it never sees the secret). Saying "link expire ho gaya" at the moment
// the user clicks Retry is the difference between a zombie row and a clear
// instruction. Not every host signs; `ok=false` means "no expiry to enforce".
func signedURLExpiry(rawURL string) (time.Time, bool) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return time.Time{}, false
	}
	q := u.Query()
	if d := q.Get("X-Amz-Date"); d != "" {
		if signedAt, err := time.Parse("20060102T150405Z", d); err == nil {
			if secs, err := strconv.Atoi(q.Get("X-Amz-Expires")); err == nil && secs > 0 {
				return signedAt.Add(time.Duration(secs) * time.Second), true
			}
		}
	}
	for _, key := range []string{"Expires", "expires"} {
		if raw := q.Get(key); raw != "" {
			if secs, err := strconv.ParseInt(raw, 10, 64); err == nil && secs > 0 {
				return time.Unix(secs, 0), true
			}
		}
	}
	return time.Time{}, false
}

// expiredLinkError is the one sentence both Start and resume return for a
// signature that is past its expiry.
func expiredLinkError(exp time.Time) error {
	return fmt.Errorf("yeh download link %s baje expire ho gaya — page se dobara download karo",
		exp.Local().Format("02 Jan 15:04"))
}

// Start probes the URL and begins downloading it.
//
// The probe is synchronous — one round trip that learns the size, the range
// support and the real filename — so the caller gets a complete Item back
// (or a clear error) instead of a row that fails a second later.
func (m *Manager) Start(rawURL, referer string) (*Item, error) {
	parsed, err := url.Parse(rawURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return nil, errors.New("sirf http/https URL chalega")
	}
	// A signature that is already past its expiry can only answer 403. Fail
	// before the probe so the panel shows the reason, not a retry loop.
	if exp, ok := signedURLExpiry(rawURL); ok && time.Now().After(exp) {
		diagf("start refused %s err=link expired at %s", parsed.Host, exp.Format(time.RFC3339))
		return nil, expiredLinkError(exp)
	}

	// Same link, same queue: a row we already hold for it - running, paused,
	// errored or just finished - IS the download the user means. Starting it
	// again must never open a second, parallel copy: the 45 GB Lucifer file
	// went out twice (two worker hosts, one filename) and the daemon answered
	// the second Start with a fresh row that landed it as "... (1).rar" next to
	// the first. Paused and errored rows continue from the bytes already on
	// disk (the same path Retry takes); a finished row just hands the state
	// back, so re-adding a completed link is a no-op instead of a re-download.
	if existing := m.existingFor(rawURL); existing != nil {
		switch existing.status {
		case StatusRunning, StatusDone:
			item := existing.snapshot()
			return &item, nil
		case StatusCancelled:
			// Cancel already deleted its `.part` and sidecar. Keeping the
			// dead row would answer a re-add of the same link with ErrBusy
			// ("that download is not in a state where that works") forever.
			m.forget(existing.id)
		default:
			if err := existing.resume(); err != nil {
				return nil, err
			}
			item := existing.snapshot()
			return &item, nil
		}
	}

	// One read of the mutable settings: a settings save while the probe is in
	// flight must not give this row half of the old plan and half of the new
	// one.
	m.mu.Lock()
	segments := m.segments
	m.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	probe, err := m.probeRetry(ctx, rawURL, referer)
	if err != nil {
		diagf("probe fail %s err=%v", parsed.Host, err)
		return nil, err
	}

	// The filename prefers the server's Content-Disposition (that is what a
	// browser shows), then the URL path, then a fixed name.
	name := probe.filename
	if name == "" {
		name = path.Base(parsed.Path)
	}
	name = sanitizeFilename(name)

	// A previous attempt at the same file leaves a `.part` plus its sidecar on
	// disk, and those bytes are real: resuming them is the difference between a
	// 45 GB download taking hours once and taking hours every single time. The
	// sidecar is only trusted when it describes the same URL, the same size and
	// (when both sides know it) the same ETag - a changed ETag means the file
	// behind the URL is a different file, and splicing them would corrupt both.
	resume, dest := m.resumable(rawURL, probe)
	if dest == "" {
		dest = m.reservePath(name)
	}

	// Storage is checked before the first byte, not after 20 GB. A 21 GB row
	// on a disk with 8 GB free used to run for hours and then die inside
	// `WriteAt` with a bare "no space left" — the bytes already on disk count
	// as spent, so only the missing part is compared with what is free.
	if probe.total > 0 {
		var onDisk int64
		if st, statErr := os.Stat(dest + ".part"); statErr == nil {
			onDisk = st.Size()
		}
		if need := probe.total - onDisk; need > 0 {
			if free, ok := diskFree(filepath.Dir(dest)); ok && need > free {
				diagf("start refused %s err=need %d free %d", parsed.Host, need, free)
				return nil, fmt.Errorf(
					"storage kam hai — is file ke liye %s aur chahiye, par download folder me sirf %s free hai. Kuch delete karke dobara try karo.",
					humanBytes(need), humanBytes(free))
			}
		}
	}

	d := &download{
		id:           newID(),
		url:          rawURL,
		referer:      referer,
		filename:     filepath.Base(dest),
		partPath:     dest + ".part",
		sidePath:     dest + ".part.json",
		totalBytes:   probe.total,
		ranged:       probe.ranged,
		etag:         probe.etag,
		lastModified: probe.lastModified,
		ua:           probe.ua,
		status:       StatusRunning,
		startedAt:    time.Now(),
		client:       m.client,
		log:          m.log,
		maxSegs:      segments,
		minSegBytes:  m.minSegmentBytes,
		stallLimit:   stallLimit,
		stallEvery:   stallEvery,
		idleTimeout:  idleTimeout,
	}

	// One segment when the server cannot range, when the size is unknown, or
	// when the file is too small for splitting to pay off.
	n := segments
	if !probe.ranged || probe.total <= 0 || probe.total < m.minSegmentBytes {
		n = 1
	}
	// Huge files pay for more sockets than the default: past ~1 GiB the
	// per-connection setup is noise against hours of transfer, and eight
	// sockets leave real throughput on the table.
	if probe.total >= HugeBytes && n > 1 && n < HugeSegments {
		n = HugeSegments
	}
	if n > HardMaxSegments {
		n = HardMaxSegments
	}
	// Each segment must hold its own worth: below ~64 KiB the per-connection
	// round trips cost more than the parallelism returns. The floor scales
	// with the configured threshold so tests (64 KiB total) still split.
	floor := m.minSegmentBytes / int64(segments)
	if floor < 64<<10 {
		floor = 64 << 10
	}
	for n > 1 && probe.total/int64(n) < floor {
		n /= 2
	}
	d.segs = splitSegments(probe.total, n, probe.ranged)
	if resume != nil {
		// The sidecar's offsets are only usable when the split is identical;
		// `adoptSidecar` checks that and reports how many bytes it recovered.
		if got := d.adoptSidecar(resume); got > 0 {
			diagf("resume id=%s file=%s at=%d", d.id, d.filename, got)
		}
	}
	diagf("start %s id=%s total=%d ranged=%v segs=%d",
		parsed.Host, d.id, probe.total, probe.ranged, len(d.segs))

	if err := d.open(); err != nil {
		return nil, err
	}

	m.mu.Lock()
	m.items[d.id] = d
	m.pruneLocked()
	m.mu.Unlock()

	go d.run()

	item := d.snapshot()
	m.log.Info("download started",
		"url", rawURL, "id", d.id, "bytes", probe.total, "segments", len(d.segs))
	return &item, nil
}

// probeResult is what one round trip learned about the file.
type probeResult struct {
	total        int64
	ranged       bool
	filename     string
	etag         string
	lastModified string
	// ua is the identity the probe was answered under; the transfer keeps it,
	// because a host that agreed under `curl/` will not answer a browser UA
	// mid-download either.
	ua string
}

// The two identities a request can carry.
//
// uaBrowser is the default: an in-app browser download should look like one,
// and real file hosts (Google's CDN among them) refuse a bare `Go-http-client`
// UA. uaPlain is the fallback for the hosts that do the opposite - measured on
// a public speed server: Chrome-UA requests were dropped on the socket 3 out
// of 3 times while curl's UA was answered 3 out of 3 - and it is only ever
// tried after the browser UA has failed.
const (
	uaBrowser = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36"
	uaPlain   = "curl/8.5.0"
)

// userAgent is empty on a row recovered from a sidecar, which never saw a
// server: it starts as the browser and downgrades only if the host refuses it.
func userAgent(ua string) string {
	if ua == "" {
		return uaBrowser
	}
	return ua
}

// dialTimeout bounds one TCP connect. A host on the other side of the world
// that has not answered a SYN in six seconds is not going to answer the
// segment either, and 16 segments each waiting the full ten is how a healthy
// file spends two minutes looking dead.
const dialTimeout = 6 * time.Second

// preferIPv4 dials the IPv4 addresses first.
//
// Measured on this box against a 1 GB host: fifteen sockets ran at 21 MB/s
// over IPv4 while the sixteenth hung on a blackholed IPv6 address until the
// dial timeout and failed the whole row. Go's dual-stack fallback only helps
// when the first answer fails fast; a route that silently swallows packets is
// neither fast nor an error, so the family order has to come first. A v4-only
// network loses nothing, and a v6-only host still gets its addresses.
func preferIPv4(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	// A literal address (or a unix socket) has nothing to order.
	if err != nil || net.ParseIP(host) != nil || strings.HasSuffix(network, "6") {
		d := net.Dialer{Timeout: dialTimeout, KeepAlive: 30 * time.Second}
		return d.DialContext(ctx, network, addr)
	}

	ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil || len(ips) == 0 {
		d := net.Dialer{Timeout: dialTimeout, KeepAlive: 30 * time.Second}
		return d.DialContext(ctx, network, addr)
	}

	var lastErr error
	tried := 0
	for _, a := range orderIPv4First(ips) {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		d := net.Dialer{Timeout: dialTimeout, KeepAlive: 30 * time.Second}
		c, err := d.DialContext(ctx, network, net.JoinHostPort(a.IP.String(), port))
		if err == nil {
			return c, nil
		}
		lastErr = err
		if tried++; tried >= 6 {
			break
		}
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("no address for %s", host)
	}
	return nil, lastErr
}

// dialTuned gives the socket a receive window large enough for a 50 MB/s
// stream at a 30-80 ms RTT. Windows autotuning usually gets there, but the
// explicit 4 MiB buffer is the difference between "fast" and "fast after the
// first 30 seconds" on a Wi-Fi link that keeps changing its RTT. The write
// buffer is small on purpose: a download barely writes to the socket.
func dialTuned(ctx context.Context, network, addr string) (net.Conn, error) {
	c, err := preferIPv4(ctx, network, addr)
	if err != nil {
		return nil, err
	}
	if tcp, ok := c.(*net.TCPConn); ok {
		_ = tcp.SetReadBuffer(4 << 20)
		_ = tcp.SetWriteBuffer(1 << 20)
	}
	return c, nil
}

// orderIPv4First sorts A records ahead of AAAA, keeping the resolver's order
// inside each family.
func orderIPv4First(ips []net.IPAddr) []net.IPAddr {
	out := make([]net.IPAddr, 0, len(ips))
	for _, a := range ips {
		if a.IP.To4() != nil {
			out = append(out, a)
		}
	}
	for _, a := range ips {
		if a.IP.To4() == nil {
			out = append(out, a)
		}
	}
	return out
}

// probeRetry asks twice more before giving up.
//
// One dropped connection used to be the whole answer: HEAD, then the Range
// question and then the plain GET all failed with `EOF`, and the user was
// told "the server refuses to give the file" for a host that was merely
// busy (a speed-test server rate-limiting us right after a benchmark, a CDN
// recycling an idle socket). "90 GB file start hi nahi hui" was often this
// one line of code. An error page is different - retrying a link that has
// gone bad cannot help - so that one fails immediately.
func (m *Manager) probeRetry(ctx context.Context, rawURL, referer string) (*probeResult, error) {
	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			diagf("probe retry %d err=%v", attempt, lastErr)
			time.Sleep(time.Duration(attempt) * 700 * time.Millisecond)
		}
		actx, cancel := context.WithTimeout(ctx, 60*time.Second)
		res, err := m.probe(actx, rawURL, referer, uaBrowser)
		cancel()
		if err == nil {
			return m.ensureRange(ctx, rawURL, referer, res), nil
		}
		lastErr = err
		if errors.Is(err, errHTMLPage) {
			return nil, err
		}
	}

	// The last question, under a different name: a host that closes the
	// socket the moment it sees a browser User-Agent looks exactly like a
	// dead link, and `curl`'s own UA answers it (measured: one popular speed
	// server dropped Chrome-UA requests three times out of three while
	// answering curl's three times out of three). Real file hosts want the
	// browser UA, so that one is always tried first; this is the fallback.
	actx, cancel := context.WithTimeout(ctx, 60*time.Second)
	res, err := m.probe(actx, rawURL, referer, uaPlain)
	cancel()
	if err == nil {
		diagf("probe fallback ua=plain ok host=%s", rawURL)
		return res, nil
	}
	return nil, lastErr
}

// ensureRange gives a "no range" answer one more chance under the neutral
// User-Agent.
//
// The same hosts that drop a Chrome-UA socket are the ones that answer a
// browser UA with a plain 200 and curl's UA with a 206. A wrong "no range"
// answer is not a small thing: it costs fifteen of the sixteen sockets for the
// entire transfer, and nothing later in the pipeline ever asks again.
func (m *Manager) ensureRange(ctx context.Context, rawURL, referer string, res *probeResult) *probeResult {
	// A file too small to split gets one socket whatever the answer is, so
	// there is nothing to gain from asking again.
	if res.ranged || res.total <= 0 || res.total < m.minSegmentBytes {
		return res
	}
	actx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if ranged, total := m.confirmRange(actx, rawURL, referer, uaPlain, res.total); ranged {
		res.ranged = true
		res.ua = uaPlain // keep the identity that proved it
		if total > 0 {
			res.total = total
		}
		diagf("range confirmed under plain ua host=%s", rawURL)
	}
	return res
}

// probe asks the server what it is about to serve.
//
// HEAD first — it is cheap and most servers answer it. A server that refuses
// HEAD (405, or a CDN that treats it differently) falls back to a one-byte
// ranged GET, which is the more honest question anyway: a 206 answer proves
// range support regardless of what any header claims.
func (m *Manager) probe(ctx context.Context, rawURL, referer, ua string) (*probeResult, error) {
	head, err := m.newRequest(ctx, http.MethodHead, rawURL, referer, ua)
	if err != nil {
		return nil, err
	}
	var lastErr error
	if resp, err := m.client.Do(head); err == nil {
		io.Copy(io.Discard, resp.Body) // drain, so the connection can be reused
		resp.Body.Close()
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			if isHTML(resp.Header.Get("Content-Type")) {
				return nil, errHTMLPage
			}
			res := &probeResult{
				total:        resp.ContentLength,
				ranged:       strings.EqualFold(resp.Header.Get("Accept-Ranges"), "bytes"),
				filename:     filenameFromDisposition(resp.Header.Get("Content-Disposition")),
				etag:         resp.Header.Get("ETag"),
				lastModified: resp.Header.Get("Last-Modified"),
				ua:           ua,
			}
			// Accept-Ranges missing is not proof of no support — ask with a
			// real Range request before giving up on splitting. A chunked HEAD
			// (no Content-Length) is the other reason to ask: the range answer
			// carries the size in Content-Range.
			if !res.ranged || res.total <= 0 {
				res.ranged, res.total = m.confirmRange(ctx, rawURL, referer, ua, res.total)
			}
			return res, nil
		}
		lastErr = fmt.Errorf("HEAD ne status %d diya", resp.StatusCode)
	} else {
		lastErr = err
	}

	// HEAD failed outright — the one-byte GET is the next question.
	if ranged, total := m.confirmRange(ctx, rawURL, referer, ua, 0); ranged {
		return &probeResult{total: total, ranged: true, ua: ua}, nil
	}
	// Last resort: some file hosts refuse HEAD *and* ignore Range. A plain GET
	// still starts the download (one connection, unknown length), which beats
	// refusing to start a 90 GB file at all.
	if res, err := m.probeGet(ctx, rawURL, referer, ua); err == nil {
		return res, nil
	} else if err != nil {
		lastErr = err
	}
	return nil, fmt.Errorf("server ne file dene se mana kar diya (%v)", lastErr)
}

// errHTMLPage is the honest answer when a "download" URL serves a web page:
// an expired link, a captcha or an error page looks like a file to a URL
// parser and exactly like garbage inside a 45 GB `.part` to the user.
var errHTMLPage = errors.New("link ek web page kholta hai, file nahi - page pe download button dabao")

func isHTML(contentType string) bool {
	return strings.HasPrefix(strings.ToLower(strings.TrimSpace(contentType)), "text/html")
}

// rateLimitError is a host saying "too many connections from you right now"
// (429, 408, 503). It is not a failure - reconnecting harder on the next
// attempt turns a hiccup into a ban, so fetchSegment waits like the server
// asked before trying again.
type rateLimitError struct {
	status int
	wait   time.Duration // from Retry-After, when the server sent one
}

func (e *rateLimitError) Error() string {
	if e.wait > 0 {
		return fmt.Sprintf("server ne speed thamne ko kaha (status %d, %ds rukna)", e.status, int(e.wait.Seconds()))
	}
	return fmt.Sprintf("server ne speed thamne ko kaha (status %d)", e.status)
}

// rateLimitBase is how long to wait after a 429 with no Retry-After header,
// and then how fast to grow it. It is a variable so tests do not sleep for
// real seconds.
var rateLimitBase = 8 * time.Second

// retryBase is the first backoff for an ordinary broken connection; each
// attempt doubles it. A variable for the same reason as rateLimitBase.
var retryBase = 300 * time.Millisecond

// isRateLimited: the three answers that mean "slow down, not never".
func isRateLimited(status int) bool {
	return status == http.StatusTooManyRequests ||
		status == http.StatusRequestTimeout ||
		status == http.StatusServiceUnavailable
}

// statusError is a refusal that retrying cannot fix: an expired link (404,
// 410), a login wall (401, 403) or a body this client cannot range. It is
// kept apart from timeouts and EOFs because those are the normal weather of a
// multi-hour transfer, and retrying those is the whole point.
type statusError struct{ status int }

// Error is the text the row carries. "server ne mana kar diya (status 400)"
// was written for a server saying no; on a signed CDN link the same status
// says the token DIED — the 5 GB Lucifer row sat at 54% with an error that
// gave the user nothing to do about it. What fixes a dead token is the same
// in every case: take a fresh copy of the link and add it again.
func (e *statusError) Error() string {
	switch e.status {
	case http.StatusBadRequest, http.StatusNotFound, http.StatusGone:
		return fmt.Sprintf("server ne %d diya: link expire ho gaya hoga - naya link copy karke dobara download add karo", e.status)
	case http.StatusUnauthorized, http.StatusForbidden:
		return fmt.Sprintf("server ne %d diya: us site ka login/token maare gaya hoga - dobara login karke naya link lo", e.status)
	default:
		return fmt.Sprintf("server ne mana kar diya (status %d)", e.status)
	}
}

// permanent reports whether an error is a real answer rather than a hiccup.
func permanent(err error) bool {
	var se *statusError
	if errors.As(err, &se) {
		return se.status >= 400 && se.status < 500 && !isRateLimited(se.status)
	}
	return false
}

// retryAfter reads the RFC 7231 delay in seconds. An HTTP-date is allowed by
// the spec but almost never sent for a download link, and mis-reading it as
// zero is exactly the exponential backoff we wanted anyway.
func retryAfter(v string) time.Duration {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0
	}
	secs, err := strconv.Atoi(v)
	if err != nil || secs < 0 {
		return 0
	}
	if secs > 120 {
		secs = 120
	}
	return time.Duration(secs) * time.Second
}

// probeGet is the last-resort probe: a plain GET whose body is dropped after a
// few kilobytes. It learns the size and the filename when the server supports
// neither HEAD nor Range, and turns an HTML error page into a real message.
func (m *Manager) probeGet(ctx context.Context, rawURL, referer, ua string) (*probeResult, error) {
	req, err := m.newRequest(ctx, http.MethodGet, rawURL, referer, ua)
	if err != nil {
		return nil, err
	}
	resp, err := m.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// The last-resort GET's refusal is a real HTTP answer, not weather:
		// turn it into a statusError so the item says what it means (a dead
		// token asks for a fresh link) instead of a bare "status %d diya".
		return nil, &statusError{status: resp.StatusCode}
	}
	if isHTML(resp.Header.Get("Content-Type")) {
		return nil, errHTMLPage
	}
	_, _ = io.CopyN(io.Discard, resp.Body, 32<<10)
	return &probeResult{
		total:        resp.ContentLength,
		filename:     filenameFromDisposition(resp.Header.Get("Content-Disposition")),
		etag:         resp.Header.Get("ETag"),
		lastModified: resp.Header.Get("Last-Modified"),
		ua:           ua,
	}, nil
}

// probeRange sends `Range: bytes=at-at`. A 206 answers with the full size in
// Content-Range (`bytes 0-0/12345`) and proves range support in one shot.
func (m *Manager) probeRange(ctx context.Context, rawURL, referer, ua string, at int64) (bool, int64) {
	return rangeProbe(ctx, m.client, rawURL, referer, ua, at)
}

// rangeProbe is the one question that decides how many sockets a file gets:
// does this host answer a single-byte Range request with 206? It returns the
// total size when Content-Range carries it.
//
// Package-level (not a Manager method) so a running download can ask it too,
// without holding the manager's queue lock.
func rangeProbe(ctx context.Context, client *http.Client, rawURL, referer, ua string, at int64) (bool, int64) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return false, 0
	}
	if referer != "" {
		req.Header.Set("Referer", referer)
	}
	req.Header.Set("User-Agent", userAgent(ua))
	req.Header.Set("Accept-Encoding", "identity")
	if at < 0 {
		at = 0
	}
	req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", at, at))
	resp, err := client.Do(req)
	if err != nil {
		return false, 0
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusPartialContent {
		// Drain a little so the connection can be reused rather than torn
		// down; the body of a 200 here is the whole file.
		_, _ = io.CopyN(io.Discard, resp.Body, 8<<10)
		return false, 0
	}
	_, _ = io.CopyN(io.Discard, resp.Body, 1)
	return true, parseContentRangeTotal(resp.Header.Get("Content-Range"))
}

// confirmRange settles the socket-count question with up to two questions
// instead of one.
//
// `bytes=0-0` alone is not a reliable answer. A CDN edge can return 200 for
// the first byte (a cache miss, a signed URL that only allows a plain GET) and
// 206 for a mid-file byte, and the reverse happens too. This is not theory: a
// 9.6 GB Google video was probed once, answered "no range", and spent its
// whole life on ONE socket at a fraction of the link — the exact "speed gir
// gayi" the user reported. Two single-byte requests cost milliseconds and
// decide whether the file is fetched 1× or 16× in parallel.
func (m *Manager) confirmRange(ctx context.Context, rawURL, referer, ua string, total int64) (bool, int64) {
	if ranged, size := m.probeRange(ctx, rawURL, referer, ua, 0); ranged {
		if total <= 0 {
			total = size
		}
		return true, total
	}
	if total > 1 {
		if ranged, size := m.probeRange(ctx, rawURL, referer, ua, total/2); ranged {
			if total <= 0 {
				total = size
			}
			diagf("range ok only at mid-file total=%d", total)
			return true, total
		}
	}
	return false, total
}

func (m *Manager) newRequest(ctx context.Context, method, rawURL, referer, ua string) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, rawURL, nil)
	if err != nil {
		return nil, err
	}
	// Downloading from inside the app's browser should look like it: some
	// hosts (YouTube's CDN among them) refuse a bare request with no referrer.
	if referer != "" {
		req.Header.Set("Referer", referer)
	}
	req.Header.Set("User-Agent", userAgent(ua))
	// Raw bytes, always. Without this Go transparently asks for gzip and
	// decompresses on the fly, so Content-Length stops matching the bytes we
	// write and a "45 GB" file arrives short.
	req.Header.Set("Accept-Encoding", "identity")
	return req, nil
}

// reservePath returns a free destination path: the wanted name, or
// "name (1).ext", "name (2).ext", ... when something already sits there.
func (m *Manager) reservePath(name string) string {
	m.mu.Lock()
	taken := make(map[string]bool, len(m.items))
	for _, d := range m.items {
		taken[d.partPath] = true
		taken[strings.TrimSuffix(d.partPath, ".part")] = true
	}
	dir := m.dir
	m.mu.Unlock()

	ext := filepath.Ext(name)
	stem := strings.TrimSuffix(name, ext)
	for i := 0; ; i++ {
		candidate := name
		if i > 0 {
			candidate = fmt.Sprintf("%s (%d)%s", stem, i, ext)
		}
		full := filepath.Join(dir, candidate)
		if taken[full] || taken[full+".part"] {
			continue
		}
		if _, err := os.Stat(full); err == nil {
			continue
		}
		if _, err := os.Stat(full + ".part"); err == nil {
			continue
		}
		return full
	}
}

// List returns every item, oldest first, with a fresh speed reading. The
// speed is computed here rather than by a per-row goroutine: the poller
// calls List every 800 ms, and the delta between two polls *is* the sliding
// window. A paused or finished row reports zero.
func (m *Manager) List() []Item {
	m.mu.Lock()
	defer m.mu.Unlock()

	now := time.Now()
	out := make([]Item, 0, len(m.items))
	for _, d := range m.items {
		if d.isRunning() {
			d.computeSpeed(now)
		} else {
			d.speed.Store(0)
		}
		out = append(out, d.snapshot())
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// Pause stops the writers between buffers and keeps every byte so far. The
// partial file and its sidecar stay on disk, so resume — this session or the
// next — continues from the exact offsets.
func (m *Manager) Pause(id string) (*Item, error) {
	d, err := m.get(id)
	if err != nil {
		return nil, err
	}
	if err := d.pause(); err != nil {
		return nil, err
	}
	item := d.snapshot()
	return &item, nil
}

// Resume restarts a paused *or failed* download from its saved offsets. A row
// that died at 98 MB of a 1 GB file continues at 98 MB; nothing is re-fetched.
func (m *Manager) Resume(id string) (*Item, error) {
	d, err := m.get(id)
	if err != nil {
		return nil, err
	}
	if err := d.resume(); err != nil {
		return nil, err
	}
	item := d.snapshot()
	return &item, nil
}

// Cancel stops the download and deletes its partial file and sidecar.
func (m *Manager) Cancel(id string) (*Item, error) {
	d, err := m.get(id)
	if err != nil {
		return nil, err
	}
	d.cancel()
	item := d.snapshot()
	return &item, nil
}

// Kick drops the current socket and starts a fresh connection without
// touching the bytes already on disk. The stall watchdog does the same after
// a silent window; the speed-boost script calls this when throughput
// collapses but the socket is still alive.
//
// On a host that ignores Range (Google's video CDN is one) the fresh request
// begins at byte 0 again, so the prefix is re-read and discarded. That is
// still cheaper than a dead row, but the caller must say so before using it.
func (m *Manager) Kick(id string) (*Item, error) {
	d, err := m.get(id)
	if err != nil {
		return nil, err
	}
	if !d.requestReconnect() {
		return nil, ErrBusy
	}
	d.setPhase(phaseWaiting)
	diagf("kick id=%s", d.id)
	item := d.snapshot()
	return &item, nil
}

// Shutdown stops every running download cleanly, leaving sidecars behind so
// the next daemon start can offer them for resume.
func (m *Manager) Shutdown() {
	m.mu.Lock()
	downloads := make([]*download, 0, len(m.items))
	for _, d := range m.items {
		downloads = append(downloads, d)
	}
	m.mu.Unlock()
	for _, d := range downloads {
		if d.isRunning() {
			_ = d.pause()
		}
	}
}

func (m *Manager) get(id string) (*download, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	d, ok := m.items[id]
	if !ok {
		return nil, ErrNotFound
	}
	return d, nil
}

// resumable finds an interrupted attempt at the same file.
//
// A `.part.json` is written on every pause and every failure, but until now
// nothing ever read one back: a retry took a fresh name ("(1)", "(2)", ...) and
// started from byte zero, which on a multi-gigabyte file means the disk fills
// with dead partials and the download never gets further than the last crash.
//
// The sidecar is trusted only for the same URL, the same total size and the
// same ETag (when both sides know one). The `.part` it points at must still
// exist; a sidecar without its partial is a leftover, not a resume.
func (m *Manager) resumable(rawURL string, probe *probeResult) (*sidecar, string) {
	m.mu.Lock()
	dir := m.dir
	m.mu.Unlock()
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, ""
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".part.json") {
			continue
		}
		b, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			continue
		}
		var sc sidecar
		if json.Unmarshal(b, &sc) != nil || sc.Version != 1 {
			continue
		}
		if sc.URL != rawURL || sc.TotalBytes != probe.total || len(sc.Segments) == 0 {
			continue
		}
		if sc.ETag != "" && probe.etag != "" && sc.ETag != probe.etag {
			continue // the URL now serves a different file
		}
		dest := strings.TrimSuffix(filepath.Join(dir, e.Name()), ".part.json")
		if _, err := os.Stat(dest + ".part"); err != nil {
			continue
		}
		if m.tracks(dest + ".part") {
			// Already a row (a recovered paused download): starting the same
			// link again must not create a second row over one file.
			continue
		}
		return &sc, dest
	}
	return nil, ""
}

// pruneLocked drops terminal rows that have been finished for a while, so a
// daemon left running for days cannot grow the queue without bound.
func (m *Manager) pruneLocked() {
	now := time.Now()
	for id, d := range m.items {
		if d.status == StatusRunning || d.status == StatusPaused {
			continue
		}
		if now.Sub(d.finishedAt) < keepTerminalFor {
			continue
		}
		delete(m.items, id)
	}
	// Hard cap: the oldest terminal rows go first.
	if len(m.items) <= maxItems {
		return
	}
	type row struct {
		id string
		at time.Time
	}
	var terminal []row
	for id, d := range m.items {
		if d.status != StatusRunning && d.status != StatusPaused {
			terminal = append(terminal, row{id, d.finishedAt})
		}
	}
	sort.Slice(terminal, func(i, j int) bool { return terminal[i].at.Before(terminal[j].at) })
	for _, r := range terminal {
		if len(m.items) <= maxItems {
			break
		}
		delete(m.items, r.id)
	}
}

// ── One download ────────────────────────────────────────────────────────

// segment is one worker's byte range and how far it has written. `done` is
// atomic: the worker adds to it, the sidecar writer and the speed window
// read it, thousands of times a second.
type segment struct {
	start int64 // first byte, inclusive
	end   int64 // last byte, inclusive; -1 when the size is unknown
	done  atomic.Int64
}

func (s *segment) length() int64 {
	if s.end < 0 {
		return -1
	}
	return s.end - s.start + 1
}

func (s *segment) remaining() int64 {
	if s.end < 0 {
		return -1
	}
	return s.end - s.start + 1 - s.done.Load()
}

func (s *segment) finished() bool {
	return s.end >= 0 && s.done.Load() >= s.length()
}

type download struct {
	id           string
	url          string
	referer      string
	filename     string
	partPath     string
	sidePath     string
	totalBytes   int64
	ranged       bool
	etag         string
	lastModified string
	ua           string // the identity the probe was answered under

	client *http.Client
	log    *slog.Logger

	// The split policy this row was started with. Kept on the row so a
	// mid-transfer re-plan (see `resplitLocked`) obeys the same limits the
	// Start path used, including a test's smaller thresholds.
	maxSegs     int
	minSegBytes int64

	// Snapshot of the package-level network tuning at creation time. Watchdog
	// goroutines read these copies so tests changing the globals never race
	// with a live download.
	stallLimit  time.Duration
	stallEvery  time.Duration
	idleTimeout time.Duration

	mu         sync.Mutex
	status     string
	errText    string
	startedAt  time.Time
	finishedAt time.Time
	file       *os.File
	stop       context.CancelFunc
	// runGen hands StatusRunning to the newest run: resume() bumps it under
	// mu, run() captures the value it saw, and a superseded run's end-block
	// stays quiet when the two differ — otherwise a Retry that lands before
	// the dead run finished unwinding gets its fresh StatusRunning
	// overwritten with "download adhoora reh gaya".
	runGen int64
	// workCancel stops the CURRENT round of workers without touching `stop`:
	// a re-plan (more sockets) and a stall reconnect both need the writers to
	// let go of their ranges while the download itself keeps running.
	workCancel context.CancelFunc
	segs       []*segment
	// widenReq / reconnectReq are set by the watchers and acted on by run()
	// after the workers have stopped, because `segs` may not be swapped under
	// a live writer. widened caps the automatic re-plan at one per row.
	widenReq     bool
	reconnectReq bool
	widened      bool

	received   atomic.Int64
	reread     atomic.Int64
	speed      atomic.Int64
	lastBytes  atomic.Int64
	lastSample atomic.Int64 // unix nanos of the previous speed sample

	// phase is a short UI hint ("" or "resuming"), guarded by mu.
	phase string

	// How many sockets are actually open right now, and how many this host
	// has agreed to. A 429 halves the limit; each finished segment raises it
	// back by one. Sixteen requests to a host that wants five is how a
	// healthy file gets an IP-level ban instead of a download.
	gateMu    sync.Mutex
	active    int
	concLimit int
	lastLimit atomic.Int64 // unix nanos of the last 429
}

// tracks reports whether a partial path already belongs to a row.
func (m *Manager) tracks(partPath string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, d := range m.items {
		if d.partPath == partPath {
			return true
		}
	}
	return false
}

// existingFor finds the row we already hold for a URL, in any state. A link
// that has a row - running, paused, errored or done - must keep that one row;
// a second Start for the same URL must continue or hand back its state instead
// of spawning a parallel download that writes a second copy of the file.
func (m *Manager) existingFor(rawURL string) *download {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, d := range m.items {
		if d.url == rawURL {
			return d
		}
	}
	return nil
}

// adoptSidecar copies the progress a previous run left behind into this one.
//
// The plan is adopted when it tiles [0,total) exactly — whatever the split.
// That matters now that a transfer can be re-planned mid-flight: the sidecar
// of a widened download has a different shape from the split Start computes,
// and insisting on an identical shape would throw away every byte on disk
// (nine gigabytes, in the case that prompted this) just because the socket
// count changed. Each segment's `done` belongs to its own bounds, so a
// complete tiling is safe by construction.
//
// The old exact-match rule is kept as the fallback for a sidecar written
// before this existed.
func (d *download) adoptSidecar(sc *sidecar) int64 {
	if len(sc.Segments) == 0 {
		return 0
	}
	if d.totalBytes > 0 && tilesExactly(sc.Segments, d.totalBytes) {
		segs := make([]*segment, 0, len(sc.Segments))
		var total int64
		for _, s := range sc.Segments {
			seg := &segment{start: s.Start, end: s.End}
			if s.Done < 0 || s.Done > seg.length() {
				return 0
			}
			seg.done.Store(s.Done)
			total += s.Done
			segs = append(segs, seg)
		}
		d.segs = segs
		// A plan with more than one segment was only ever written by a
		// server that proved it honours Range; trusting the probe over that
		// would send plain GETs at a multi-segment file.
		if len(segs) > 1 {
			d.ranged = true
		}
		d.received.Store(total)
		d.lastBytes.Store(total)
		d.lastSample.Store(time.Now().UnixNano())
		return total
	}
	if len(sc.Segments) != len(d.segs) {
		return 0
	}
	for i, s := range sc.Segments {
		if s.Start != d.segs[i].start || s.End != d.segs[i].end {
			return 0
		}
		if s.Done < 0 || s.Done > d.segs[i].length() {
			return 0
		}
	}
	var total int64
	for i, s := range sc.Segments {
		d.segs[i].done.Store(s.Done)
		total += s.Done
	}
	// The counters follow the bytes that are already on disk, so the panel
	// shows 43 GB / 46 GB instead of 0% next to a file that is nearly done.
	d.received.Store(total)
	d.lastBytes.Store(total)
	d.lastSample.Store(time.Now().UnixNano())
	return total
}

// tilesExactly reports whether a sidecar's segments cover [0,total) once, in
// order, with no gap and no overlap.
func tilesExactly(segs []segmentState, total int64) bool {
	if len(segs) == 0 || total <= 0 {
		return false
	}
	var at int64
	for _, s := range segs {
		if s.Start != at || s.End < s.Start {
			return false
		}
		at = s.End + 1
	}
	return at == total
}

// open creates the partial file at its final size, so every segment can
// WriteAt into its own hole without contending on growth.
func (d *download) open() error {
	f, err := os.OpenFile(d.partPath, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return fmt.Errorf("file nahi ban paayi: %w", err)
	}
	// Sparse first, truncate second. On NTFS a non-sparse file zero-fills and
	// allocates every byte between the current end and the offset a worker
	// writes at, which for a multi-segment download means gigabytes of zeros
	// before the first real byte lands (see sparse_windows.go).
	if err := markSparse(f); err != nil {
		d.log.Warn("partial file is not sparse - unwritten gaps will cost disk",
			"id", d.id, "path", d.partPath, "err", err)
	}
	if d.totalBytes > 0 {
		if err := f.Truncate(d.totalBytes); err != nil {
			f.Close()
			return fmt.Errorf("file reserve nahi hui: %w", err)
		}
	}
	d.mu.Lock()
	d.file = f
	d.mu.Unlock()
	return nil
}

// run drives the workers and decides the final status. One goroutine per
// download, started once; resume starts another after the previous one
// exited (the WaitGroup inside makes sure of that).
func (d *download) run() {
	defer func() {
		if r := recover(); r != nil {
			diagf("panic id=%s err=%v", d.id, r)
			d.fail(fmt.Errorf("downloader panic: %v", r))
		}
	}()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	d.mu.Lock()
	myGen := d.runGen
	d.stop = cancel
	d.status = StatusRunning
	d.widenReq = false
	d.reconnectReq = false
	d.mu.Unlock()
	// A fresh row starts with the full budget; the clock only matters after a
	// 429, but a zero value would look like "last 429 in 1970" and hand back
	// a socket immediately.
	d.lastLimit.Store(time.Now().UnixNano())

	// A 2.8 GB file at 100 KB/s is hours of wall-clock. Windows' idle sleep
	// used to freeze the transfer mid-row; the next start then found a dead
	// signed URL, which is exactly the row that looked "stuck at 104 KB" for
	// days. The lock is released when run() returns, whichever way it ends.
	release := acquireWakeLock()
	defer release()

	// Flush the resume state while the bytes are still moving. Until this
	// existed the sidecar was only written on pause and on error, so a crash
	// (or a kill from the updater) lost every offset since the last pause - and
	// a 45 GB partial with no sidecar cannot be resumed at all.
	go func() {
		t := time.NewTicker(5 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				d.mu.Lock()
				d.saveSidecarLocked()
				d.mu.Unlock()
			}
		}
	}()

	// The socket recovery: a host that stopped rate-limiting gets its sockets
	// back one at a time, as long as bytes are still arriving.
	go func() {
		t := time.NewTicker(limitRecoverEvery)
		defer t.Stop()
		last := d.received.Load()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				cur := d.received.Load()
				if cur == last {
					continue
				}
				last = cur
				d.maybeSpeedUp()
			}
		}
	}()

	// The stall watchdog. A transient error is allowed to retry for as long as
	// the network needs; a host that has produced no byte at all for
	// `stallLimit` gets a fresh connection and the row says it is waiting.
	//
	// It used to END the row after a second silent window, and that is exactly
	// how a multi-hour transfer "band ho gaya" overnight: the link dropped for
	// ten minutes, the row was marked `error`, and the user found a dead
	// download in the morning. A silent socket is not an answer. Only the user
	// pauses or cancels a row; a genuinely dead link (404/403/expired) still
	// ends it through permanent(), which is an answer and says why.
	//
	// "Byte" means socket activity, not written bytes: a resume on a host that
	// ignores Range re-reads the prefix, and counting only writes would call
	// that healthy connection stalled and restart the whole file.
	go func() {
		t := time.NewTicker(d.stallEvery)
		defer t.Stop()
		last := d.activity()
		lastAt := time.Now()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				cur := d.activity()
				if cur != last {
					last, lastAt = cur, time.Now()
					d.clearPhase(phaseWaiting)
					continue
				}
				if !d.isRunning() || time.Since(lastAt) <= d.stallLimit {
					continue
				}
				// Say it out loud instead of showing "running, 0 MB/s"
				// forever, then force one fresh connection. Every silent
				// window gets another one: NAT state expires, a CDN edge
				// stops sending, Wi-Fi roams to another AP - all of those
				// look identical from here, and all of them heal with a
				// reconnect.
				d.setPhase(phaseWaiting)
				if d.requestReconnect() {
					lastAt = time.Now()
					d.log.Warn("download stalled, forcing a fresh connection", "id", d.id)
					diagf("stall-reconnect id=%s", d.id)
				}
			}
		}
	}()

	// The widening watcher: one socket is a guess the probe made, and a wrong
	// guess costs fifteen sockets for the whole file. It asks again a few
	// seconds in - when there is real evidence the URL works - and a mid-flight
	// re-plan can still save the transfer.
	go d.watchForWidening(ctx)

	// The slow-kick watcher: a socket that is alive but crawling gets the
	// same fresh connection the stall watchdog gives a silent one (see
	// watchSlow for the rule and its gates).
	go d.watchSlow(ctx)

	// One round of workers. A round ends when every segment is finished, when
	// the download is paused/cancelled, or when a watcher asked for the plan to
	// change (more sockets, or a fresh connection after a stall). Only the last
	// case starts another round: swapping `segs` under a live writer would put
	// two ranges into the same bytes.
	for {
		wctx, wcancel := context.WithCancel(ctx)
		d.mu.Lock()
		d.workCancel = wcancel
		d.mu.Unlock()

		var wg sync.WaitGroup
		for i := range d.segs {
			if d.segs[i].finished() {
				continue
			}
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				if err := d.fetchSegment(wctx, i); err != nil && wctx.Err() == nil {
					d.fail(err)
					cancel() // one broken segment ends the rest; nothing to gain
				}
			}(i)
		}
		wg.Wait()
		wcancel()

		d.mu.Lock()
		again := false
		if ctx.Err() == nil && d.status == StatusRunning {
			if d.widenReq {
				again = d.resplitLocked()
			}
			if d.reconnectReq {
				again = true
			}
		}
		d.widenReq = false
		d.reconnectReq = false
		segs := len(d.segs)
		d.mu.Unlock()
		if !again {
			break
		}
		diagf("round-restart id=%s segs=%d", d.id, segs)
	}

	// The status may already be paused/cancelled — those paths set it and
	// cancelled this same context; only a clean finish lands here. When a
	// resume already handed the row to a newer run (runGen moved), this
	// end-block belongs to a dead attempt and must write nothing.
	d.mu.Lock()
	if d.runGen == myGen && d.status == StatusRunning {
		if d.allFinished() {
			d.finishLocked()
		} else {
			// Workers exited without an error and without finishing: the
			// context was cancelled from Pause/Cancel, whose own status
			// write wins. If somehow neither happened, report it honestly.
			d.status = StatusError
			d.errText = "download adhoora reh gaya"
			d.finishedAt = time.Now()
			d.saveSidecarLocked()
		}
	}
	d.mu.Unlock()
}

func (d *download) allFinished() bool {
	for _, s := range d.segs {
		if !s.finished() {
			return false
		}
	}
	return true
}

// finishLocked renames the partial into place. Caller holds d.mu.
func (d *download) finishLocked() {
	if d.file != nil {
		d.file.Close()
		d.file = nil
	}
	final := strings.TrimSuffix(d.partPath, ".part")
	if err := renameWithRetry(d.partPath, final); err != nil {
		// Windows can hold a file that was just written (the antivirus scan of
		// a fresh 45 GB file is not instant). The bytes are all here, so the
		// sidecar must stay: the next start finishes the job instead of
		// declaring a complete download dead.
		d.status = StatusError
		d.errText = "file rename nahi hui: " + err.Error()
		d.finishedAt = time.Now()
		d.saveSidecarLocked()
		diagf("rename fail id=%s err=%v", d.id, err)
		return
	}
	d.status = StatusDone
	d.finishedAt = time.Now()
	d.speed.Store(0)
	diagf("done id=%s bytes=%d", d.id, d.totalBytes)
	_ = os.Remove(d.sidePath)
}

// renameWithRetry gives a freshly written file a few seconds to stop being
// held by the antivirus / indexer before reporting a failure.
func renameWithRetry(from, to string) error {
	var err error
	for i := 0; i < 12; i++ {
		if err = os.Rename(from, to); err == nil {
			return nil
		}
		time.Sleep(time.Duration(150+150*i) * time.Millisecond)
	}
	return err
}

// fetchSegment pulls one range until it is done, reconnecting on its own
// after a dropped connection. A retry resumes from the exact byte the
// writer stopped at — no byte is ever re-received into the file twice.
func (d *download) fetchSegment(ctx context.Context, i int) error {
	seg := d.segs[i]
	for attempt := 0; ; attempt++ {
		// Hold a slot only while a request is actually open, so the limit is
		// the number of sockets, not the number of goroutines.
		if !d.acquire(ctx) {
			return ctx.Err()
		}
		before := seg.done.Load()
		err := d.fetchRange(ctx, seg)
		d.release()
		if err == nil || ctx.Err() != nil {
			return err
		}
		if seg.finished() {
			return nil
		}
		// A 404 or a login wall is an answer. Waiting will not change it, and
		// a multi-GB file must not sit "running" on a link that is dead.
		if permanent(err) {
			return fmt.Errorf("segment %d: %w", i, err)
		}

		// Every byte that reached the disk means the connection was fine and
		// this is a fresh blip: give the next attempt a fresh budget instead
		// of carrying a half-hour-old failure count into hour three.
		if seg.done.Load() > before {
			attempt = 0
			d.speedUp()
		}

		backoff := time.Duration(1<<min(attempt, 5)) * retryBase
		var rl *rateLimitError
		if errors.As(err, &rl) {
			// Fewer sockets is the actual fix for a 429 - retrying sixteen at
			// once is what earned the 429.
			d.slowDown()
			backoff = rateLimitBase << min(attempt, 4)
			if rl.wait > backoff {
				backoff = rl.wait
			}
		}
		// Capped, not terminal: a 90 GB file takes hours and the network is
		// allowed to have a bad minute. The stall watchdog is what ends a row
		// whose host has genuinely stopped answering.
		if backoff > 30*time.Second {
			backoff = 30 * time.Second
		}

		d.log.Warn("download segment retrying",
			"id", d.id, "segment", i, "attempt", attempt+1, "wait", backoff, "err", err)
		diagf("retry id=%s seg=%d attempt=%d wait=%s err=%v", d.id, i, attempt+1, backoff, err)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(backoff):
		}
	}
}

// acquire takes one of the host's sockets, waiting while the limit is full.
// A short sleep instead of a cond var: the wait is at most one backoff, and
// the context check has to work anyway.
func (d *download) acquire(ctx context.Context) bool {
	for {
		if ctx.Err() != nil {
			return false
		}
		d.gateMu.Lock()
		if d.concLimit == 0 {
			d.concLimit = len(d.segs)
			if d.concLimit < 1 {
				d.concLimit = 1
			}
		}
		if d.active < d.concLimit {
			d.active++
			d.gateMu.Unlock()
			return true
		}
		d.gateMu.Unlock()
		time.Sleep(20 * time.Millisecond)
	}
}

func (d *download) release() {
	d.gateMu.Lock()
	if d.active > 0 {
		d.active--
	}
	d.gateMu.Unlock()
}

// slowDown halves the socket budget after a 429. The floor is 2: one socket
// still makes progress, but a single connection rarely saturates a line, and
// the limit climbs back as soon as the host is happy again.
func (d *download) slowDown() {
	d.lastLimit.Store(time.Now().UnixNano())
	d.gateMu.Lock()
	floor := len(d.segs)
	if floor > 2 {
		floor = 2
	}
	if d.concLimit == 0 {
		d.concLimit = len(d.segs)
	}
	if d.concLimit > floor {
		d.concLimit /= 2
		if d.concLimit < floor {
			d.concLimit = floor
		}
	}
	limit := d.concLimit
	d.gateMu.Unlock()
	d.log.Info("download slowed down after a rate limit", "id", d.id, "sockets", limit)
	diagf("slowdown id=%s sockets=%d", d.id, limit)
}

// speedUp raises the socket budget by one after a segment finishes cleanly.
// It never goes above the number of segments, so nothing over-connects.
func (d *download) speedUp() {
	d.gateMu.Lock()
	grew := d.concLimit < len(d.segs)
	if grew {
		d.concLimit++
	}
	limit := d.concLimit
	d.gateMu.Unlock()
	// `maybeSpeedUp` calls this every 20s once the rate limit goes quiet, so
	// logging unconditionally wrote "speedup ... sockets=24" forever on a row
	// that was already at its ceiling — 880 KB of diag that said "nothing
	// changed". One line per socket actually handed out.
	if grew {
		diagf("speedup id=%s sockets=%d", d.id, limit)
	}
}

// limitRecoverAfter is how long a host must stay quiet (no 429, bytes still
// arriving) before a socket is given back, and limitRecoverEvery is how often
// that is checked. Variables so a test does not need real minutes.
var (
	limitRecoverAfter = 45 * time.Second
	limitRecoverEvery = 20 * time.Second
)

// maybeSpeedUp returns one socket after a quiet stretch.
//
// Without it the budget only ever recovers when a segment *finishes* - which
// on a 90 GB file can be hours. One 429 early in the transfer would leave the
// whole download on two sockets: measured on a 1 GB test, 24.9 MB/s before the
// rate limit and 8 MB/s after, for the rest of the file.
func (d *download) maybeSpeedUp() {
	if time.Since(time.Unix(0, d.lastLimit.Load())) < limitRecoverAfter {
		return
	}
	d.speedUp()
}

// stallLimit is how long a row may produce no socket activity before the
// watchdog forces a fresh connection and tells the user it is waiting for the
// network. It never ends the row: a link can be down for an hour and the
// transfer must still be there when it comes back. It is a variable so a test
// does not need five minutes.
var stallLimit = 5 * time.Minute

// stallEvery is how often the watchdog samples the byte counter.
var stallEvery = 15 * time.Second

// The slow-kick watchdog's tuning. The stall watchdog answers a socket that
// sends nothing; this one answers a socket that is alive but crawling - the
// Wi-Fi retry loop, the throttled CDN edge, the route change. All three look
// the same from here: bytes move, just far too slowly.
//
// Variables (not constants) so a test does not need fifteen real seconds.
var (
	// slowEvery is how often the watcher samples its own byte counter.
	slowEvery = 5 * time.Second
	// slowThreshold is the crawl line: below this, sustained for slowWindow,
	// the row gets a fresh connection. 1 MB/s matches the boost script's
	// default, so the daemon and the CLI agree on what "slow" means.
	slowThreshold int64 = 1 << 20
	// slowWindow is how long the crawl must persist. A download's first
	// seconds are handshake and ramp-up; they must not read as a collapse.
	slowWindow = 15 * time.Second
	// kickCooldown is the pause between two auto-kicks of the same row. A
	// host that is genuinely slow gets a few kicks and then is left alone -
	// the Boost button in the panel still works by hand.
	kickCooldown = 60 * time.Second
	// maxAutoKicks caps the kicks while the row stays below the line. A
	// recovery (a tick at or above the threshold) earns a fresh budget.
	maxAutoKicks = 3
	// slowAfterLog is how long after a kick the outcome speed is logged, so
	// dl-diag.log carries the before and the after of every auto-kick.
	slowAfterLog = 6 * time.Second
)

// phaseWaiting is the row's own words for "no byte is arriving, I am holding
// on". The panel renders it, so a stalled transfer explains itself instead of
// sitting at 0 MB/s looking dead.
const phaseWaiting = "network ka intezaar"

// widenAfter is how long a single-socket transfer runs before the range
// question is asked again. Long enough that the first megabytes prove the URL
// works, short enough that a wrong probe answer costs seconds, not the file.
// A variable so a test does not need to wait it out.
var widenAfter = 8 * time.Second

// minWidenRemaining is the smallest slice of a file worth re-planning: below
// it the extra connections would each finish before their TLS handshake did.
// A variable so a test can shrink it.
var minWidenRemaining int64 = 4 << 20

// watchForWidening re-asks the range question while a one-socket transfer is
// running, and stops as soon as the answer changes or the row ends.
func (d *download) watchForWidening(ctx context.Context) {
	for _, wait := range []time.Duration{widenAfter, 30 * time.Second, 60 * time.Second} {
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
		if !d.needsWidening() {
			return
		}
		if d.widen(ctx) {
			return
		}
	}
}

// needsWidening is true while the row is a single-socket transfer that the
// server has never admitted could be split.
func (d *download) needsWidening() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.status == StatusRunning && !d.ranged && !d.widened &&
		len(d.segs) == 1 && d.totalBytes > 0
}

// widen asks the server whether the bytes still missing can be fetched in
// parallel, and asks run() to re-plan if the answer is yes.
func (d *download) widen(ctx context.Context) bool {
	d.mu.Lock()
	if d.status != StatusRunning || d.ranged || d.widened || len(d.segs) != 1 || d.totalBytes <= 0 {
		d.mu.Unlock()
		return true // nothing left to widen; stop asking
	}
	at := d.segs[0].start + d.segs[0].done.Load()
	total := d.totalBytes
	ua := d.ua
	d.mu.Unlock()

	if total-at < minWidenRemaining {
		return true
	}
	if at <= 0 {
		at = total / 2
	}

	probeCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	ranged, _ := rangeProbe(probeCtx, d.client, d.url, d.referer, userAgent(ua), at)
	cancel()
	if !ranged {
		diagf("widen refused id=%s (no range at %d)", d.id, at)
		return false // try again on the next delay
	}

	d.mu.Lock()
	if d.status != StatusRunning || len(d.segs) != 1 {
		d.mu.Unlock()
		return true
	}
	d.ranged = true
	d.widened = true
	d.widenReq = true
	stop := d.workCancel
	d.mu.Unlock()
	d.log.Info("download can range after all - re-planning for more sockets", "id", d.id)
	diagf("widen id=%s at=%d", d.id, at)
	if stop != nil {
		stop() // the writer lets go of its range; run() re-plans and restarts
	}
	return true
}

// requestReconnect makes the current round stop so run() starts fresh
// connections from the bytes already on disk.
func (d *download) requestReconnect() bool {
	d.mu.Lock()
	if d.status != StatusRunning {
		d.mu.Unlock()
		return false
	}
	d.reconnectReq = true
	stop := d.workCancel
	d.mu.Unlock()
	if stop == nil {
		return false
	}
	stop()
	return true
}

// resplitLocked re-plans the bytes that are still missing into parallel
// ranges. Caller holds d.mu and no writer is running.
//
// The bytes already on disk stay covered by one finished segment, so the plan
// still tiles [0,total) exactly: that is what lets a pause or a daemon restart
// adopt it later instead of throwing the partial file away.
func (d *download) resplitLocked() bool {
	if !d.ranged || len(d.segs) != 1 || d.totalBytes <= 0 {
		return false
	}
	first := d.segs[0].start + d.segs[0].done.Load()
	remaining := d.totalBytes - first
	if remaining < minWidenRemaining {
		return false
	}

	n := d.maxSegs
	if n <= 0 {
		n = DefaultSegments
	}
	if d.totalBytes >= HugeBytes && n < HugeSegments {
		n = HugeSegments
	}
	if n > HardMaxSegments {
		n = HardMaxSegments
	}
	floor := d.minSegBytes / int64(max(n, 1))
	if floor < 64<<10 {
		floor = 64 << 10
	}
	for n > 1 && remaining/int64(n) < floor {
		n /= 2
	}
	if n <= 1 {
		return false
	}

	segs := make([]*segment, 0, n+1)
	if first > 0 {
		// What is already on disk: finished, so it gets no worker.
		done := &segment{start: 0, end: first - 1}
		done.done.Store(first)
		segs = append(segs, done)
	}
	chunk := (remaining + int64(n) - 1) / int64(n)
	for i := 0; i < n; i++ {
		start := first + int64(i)*chunk
		if start >= d.totalBytes {
			break
		}
		end := start + chunk - 1
		if end >= d.totalBytes {
			end = d.totalBytes - 1
		}
		segs = append(segs, &segment{start: start, end: end})
	}
	if len(segs) < 2 {
		return false
	}
	d.segs = segs
	d.gateMu.Lock()
	d.concLimit = 0 // acquire() re-initialises it to the new segment count
	d.gateMu.Unlock()
	d.saveSidecarLocked()
	return true
}

func (d *download) isRunning() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.status == StatusRunning
}

// fetchRange performs one request for the segment's remaining bytes and
// writes them to disk as they arrive. Never holds more than one buffer.
//
// Three hard lessons are baked in here:
//   - an idle connection (no bytes for `idleTimeout`) is cut and retried
//     instead of hanging the row at 0.0 MB forever;
//   - a range that ends short is an ERROR, not success — the old code
//     returned nil on EOF and quietly abandoned the tail of the segment
//     ("download adhoora reh gaya");
//   - a resumed non-ranged transfer must skip the bytes already on disk,
//     because the server streams the file from 0 again.
func (d *download) fetchRange(ctx context.Context, seg *segment) error {
	start := seg.start + seg.done.Load()
	if seg.end >= 0 && start > seg.end {
		return nil
	}

	// rwctx lets the watchdog cut THIS attempt — and unblock a body read
	// stuck on a silent connection — without touching the download's own
	// context (pause and cancel keep their meaning).
	rwctx, rwcancel := context.WithCancel(ctx)
	defer rwcancel()

	req, err := d.newRequest(rwctx, start)
	if err != nil {
		return err
	}
	resp, err := d.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	// The idle watchdog starts before the status switch because the
	// Range-ignored re-read below is a body read too. A server that accepts a
	// fresh connection and then goes silent used to leave that re-read blocked
	// with no deadline at all — 5m0s of "0 bytes" that looked like a dead row
	// while the socket was merely parked.
	var lastProgress atomic.Int64
	lastProgress.Store(time.Now().UnixNano())
	watched := make(chan struct{})
	defer close(watched)
	go func() {
		tick := time.NewTicker(2 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-watched:
				return
			case <-tick.C:
				idle := time.Since(time.Unix(0, lastProgress.Load()))
				if idle > d.idleTimeout {
					d.log.Warn("download segment idle, reconnecting",
						"id", d.id, "idle", idle.Truncate(time.Second).String())
					rwcancel()
					return
				}
			}
		}
	}()

	buf := bufPool.Get().([]byte)
	defer bufPool.Put(buf)

	switch resp.StatusCode {
	case http.StatusPartialContent:
		// the expected answer for a ranged request
	case http.StatusOK:
		// A server that ignores Range would corrupt a multi-segment file
		// with overlapping writes — refuse instead. For the single-segment
		// (non-ranged) download this is the normal answer, and since the
		// response always starts at byte 0, a resume must skip the bytes
		// that are already on the disk before the writers take over.
		if d.ranged && len(d.segs) > 1 {
			return errors.New("server ne Range header ko ignore kar diya")
		}
		if !d.ranged && start > 0 {
			// The prefix on disk is good, but Google's video host (the one
			// that ignores Range) starts every answer at byte 0, so those
			// bytes have to cross the network a second time before the writer
			// can continue at `start`.
			//
			// Two things used to go wrong here. The re-read was invisible:
			// `received` did not move, so the panel sat at "0 MB/s" for the
			// whole prefix and the stall watchdog killed a connection that
			// was working. Now the bytes count as activity (speed + watchdog)
			// and the row says `resuming`, so the wait is explained instead of
			// looking like a dead download.
			d.setPhase("resuming")
			remaining := start
			for remaining > 0 {
				want := int64(len(buf))
				if remaining < want {
					want = remaining
				}
				// Read, not ReadFull: every chunk that lands must count as
				// activity immediately. With ReadFull and a 256 KiB buffer a
				// slow host looks silent for the whole fill, and the stall
				// watchdog would cut a connection that is working.
				n, rerr := resp.Body.Read(buf[:want])
				if n > 0 {
					d.reread.Add(int64(n))
					lastProgress.Store(time.Now().UnixNano())
					remaining -= int64(n)
				}
				if rerr != nil {
					if errors.Is(rerr, io.EOF) && remaining > 0 {
						return io.ErrUnexpectedEOF
					}
					return rerr
				}
			}
			d.setPhase("")
		}
	default:
		if isRateLimited(resp.StatusCode) {
			return &rateLimitError{status: resp.StatusCode, wait: retryAfter(resp.Header.Get("Retry-After"))}
		}
		return &statusError{status: resp.StatusCode}
	}

	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if _, werr := d.file.WriteAt(buf[:n], seg.start+seg.done.Load()); werr != nil {
				return werr
			}
			seg.done.Add(int64(n))
			d.received.Add(int64(n))
			lastProgress.Store(time.Now().UnixNano())
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) {
				// EOF means "the server stopped sending" — for a bound
				// segment that is only done when every byte arrived.
				// Anything short is retryable, not success.
				if seg.end >= 0 && !seg.finished() {
					return io.ErrUnexpectedEOF
				}
				return nil
			}
			return rerr
		}
		if rwctx.Err() != nil {
			return rwctx.Err()
		}
	}
}

func (d *download) newRequest(ctx context.Context, start int64) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, d.url, nil)
	if err != nil {
		return nil, err
	}
	if d.referer != "" {
		req.Header.Set("Referer", d.referer)
	}
	req.Header.Set("User-Agent", userAgent(d.ua))
	// Same reason as the probe: the byte count the server advertises must be
	// the byte count that reaches the disk (one-connection downloads have no
	// Range header, so Go would otherwise negotiate gzip).
	req.Header.Set("Accept-Encoding", "identity")
	if d.ranged {
		if seg := d.segAt(start); seg != nil && seg.end >= 0 {
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", start, seg.end))
		} else {
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-", start))
		}
	}
	return req, nil
}

// segAt finds the segment a byte offset belongs to (for the Range header).
func (d *download) segAt(offset int64) *segment {
	for _, s := range d.segs {
		if offset >= s.start && (s.end < 0 || offset <= s.end) {
			return s
		}
	}
	return nil
}

func (d *download) pause() error {
	d.mu.Lock()
	if d.status != StatusRunning {
		d.mu.Unlock()
		return ErrBusy
	}
	d.status = StatusPaused
	cancel := d.stop
	d.mu.Unlock()

	if cancel != nil {
		cancel() // writers stop between buffers; every written byte stays
	}
	// Let run()'s workers exit before the sidecar is written, so the offsets
	// on disk are the final ones.
	time.Sleep(20 * time.Millisecond)

	d.mu.Lock()
	d.saveSidecarLocked()
	// Close the handle. While a row is paused its `.part` must be free for
	// the file manager to delete — "file in use by another process" was a
	// paused download holding its own file open for days. The pointer stays
	// (not nil): a straggler writer that woke between the sleep and here
	// calls WriteAt on a closed file, gets ErrClosed and exits — a nil field
	// would be a panic instead. resume() always opens a fresh handle.
	if d.file != nil {
		_ = d.file.Close()
	}
	d.mu.Unlock()
	return nil
}

func (d *download) resume() error {
	d.mu.Lock()
	// An error row keeps every byte it reached (fail() writes the sidecar
	// before it says so), so "Retry" is a resume: 98 MB of a 1 GB file starts
	// at 98 MB instead of at zero. Cancelled and done rows stay unresumable -
	// their files were deleted or never had a `.part` left behind.
	if d.status != StatusPaused && d.status != StatusError {
		d.mu.Unlock()
		return ErrBusy
	}
	// The bytes survived, the link did not. Resume is the exact moment the
	// user asks "why is this stuck?", so answer that instead of firing eight
	// requests that can only come back 403.
	if exp, ok := signedURLExpiry(d.url); ok && time.Now().After(exp) {
		msg := expiredLinkError(exp).Error()
		d.status = StatusError
		d.errText = msg
		d.finishedAt = time.Now()
		d.saveSidecarLocked()
		d.mu.Unlock()
		diagf("resume refused id=%s expired=%s", d.id, exp.Format(time.RFC3339))
		return errors.New(msg)
	}
	// pause() and fail() close the handle while the row is dead (the file
	// manager must be able to delete the `.part`), so a resume always opens
	// a FRESH handle. A stale pointer to that closed file must never become
	// the writer's handle — a WriteAt on it would fail the resume with
	// ErrClosed.
	if d.file != nil {
		_ = d.file.Close()
		d.file = nil
	}
	f, err := os.OpenFile(d.partPath, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		d.mu.Unlock()
		return fmt.Errorf("partial file nahi khul paayi: %w", err)
	}
	if err := markSparse(f); err != nil {
		d.log.Warn("partial file is not sparse - unwritten gaps will cost disk",
			"id", d.id, "path", d.partPath, "err", err)
	}
	if d.totalBytes > 0 {
		_ = f.Truncate(d.totalBytes)
	}
	d.file = f
	d.status = StatusRunning
	// Hand the row to the run about to start: the previous run's end-block
	// (still unwinding after fail() cancelled it) must not overwrite this
	// fresh StatusRunning with its "download adhoora reh gaya".
	d.runGen++
	d.errText = ""
	// A row recovered from a sidecar has no start stamp; the retry is its
	// first real transfer. A terminal stamp from the failed attempt must go —
	// the row is live again, and `FinishedAt` is what the panel reads.
	if d.startedAt.IsZero() {
		d.startedAt = time.Now()
	}
	d.finishedAt = time.Time{}
	d.mu.Unlock()

	go d.run()
	return nil
}

func (d *download) cancel() {
	d.mu.Lock()
	if d.status == StatusDone || d.status == StatusCancelled {
		d.mu.Unlock()
		return
	}
	d.status = StatusCancelled
	d.finishedAt = time.Now()
	cancel := d.stop
	d.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	time.Sleep(20 * time.Millisecond)

	d.mu.Lock()
	// Close, but keep the pointer (see pause()): a straggler writer that
	// wakes before it sees the cancellation calls WriteAt on a closed file
	// and exits with ErrClosed — a nil field would be a panic. A cancelled
	// row is terminal (its files are gone), so nobody reads the pointer.
	if d.file != nil {
		_ = d.file.Close()
	}
	d.mu.Unlock()
	_ = os.Remove(d.partPath)
	_ = os.Remove(d.sidePath)
}

func (d *download) fail(err error) {
	d.mu.Lock()
	if d.status == StatusRunning {
		d.status = StatusError
		d.errText = err.Error()
		d.finishedAt = time.Now()
		d.saveSidecarLocked() // a failed row can still be resumed later
		// Same contract as pause(): a failed row's `.part` belongs to the
		// user's file manager, not to a handle this row forgot to give up.
		// The closed pointer stays for a straggler (ErrClosed, not nil).
		if d.file != nil {
			_ = d.file.Close()
		}
		diagf("fail id=%s status=%s err=%s recv=%d total=%d",
			d.id, d.status, d.errText, d.received.Load(), d.totalBytes)
	}
	d.mu.Unlock()
}

// computeSpeed turns the byte delta between two polls into bytes/second.
// Caller holds d.mu (or has exclusive List access) and the row is running.
//
// Re-read bytes count: on a host without Range support a resume re-reads the
// prefix, and a speed meter that ignored that would show 0.0 MB/s while the
// socket is genuinely busy. The progress bar still shows only written bytes —
// the two numbers answer different questions.
func (d *download) computeSpeed(now time.Time) {
	cur := d.received.Load() + d.reread.Load()
	lastAt := d.lastSample.Load()
	if lastAt == 0 {
		d.lastSample.Store(now.UnixNano())
		d.lastBytes.Store(cur)
		return
	}
	dt := now.Sub(time.Unix(0, lastAt)).Seconds()
	if dt < 0.2 {
		return // too soon since the last sample to divide honestly
	}
	delta := cur - d.lastBytes.Load()
	d.speed.Store(int64(float64(delta) / dt))
	d.lastBytes.Store(cur)
	d.lastSample.Store(now.UnixNano())
}

func (d *download) setPhase(p string) {
	d.mu.Lock()
	d.phase = p
	d.mu.Unlock()
}

// getPhase reads the row's phase for the watchers. They run outside d.mu on
// purpose (a watcher must never block a writer), so the read takes the lock
// briefly instead of reading the field bare.
func (d *download) getPhase() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.phase
}

// clearPhase removes `want` only if it is still what the row says, so the
// watchdog waking up does not erase a phase another path just wrote (the
// no-Range resume sets "resuming" from inside the read loop).
func (d *download) clearPhase(want string) {
	d.mu.Lock()
	if d.phase == want {
		d.phase = ""
	}
	d.mu.Unlock()
}

// activity is every byte the socket moved for this row: written bytes plus
// the prefix that had to be read again because the server ignores Range.
// The stall watchdog watches this, not `received` — otherwise a resume on a
// no-Range host is a guaranteed false "5m0s se koi byte nahi aa raha".
func (d *download) activity() int64 {
	return d.received.Load() + d.reread.Load()
}

// The auto-kick actions watchSlow can decide on one tick.
const (
	slowActNone        = ""
	slowActKick        = "kick"
	slowActLogAfter    = "log-after"
	slowActSkipNoRange = "skip-no-range"
)

// slowKickState is the auto-kick decision for one row, kept as pure
// bookkeeping so the rule can be tested without sockets: a row whose speed
// sits below slowThreshold for a whole slowWindow gets one reconnect, with a
// cooldown and a kick budget so a genuinely slow host is not thrashed, and
// with two gates that make a kick honest:
//
//   - a host without Range support re-reads the prefix from byte 0 on every
//     reconnect (Google's video CDN behaves this way) - a "boost" there is
//     pure waste, so it is logged and never kicked;
//   - a row that is already waiting or re-reading is not a throughput
//     collapse - its phase says what is wrong, so the clock does not run.
//
// A tick at or above the threshold is a recovery and earns a fresh budget.
type slowKickState struct {
	slowSince     time.Time
	lastKick      time.Time
	kicks         int
	noRangeLogged bool
	afterAt       time.Time
}

// tick evaluates one speed sample and returns the action for this tick.
// speed is bytes/second over the sampling window; ranged and phase are the
// row's gates; now is the sample time (tests pass their own clock).
func (s *slowKickState) tick(speed int64, ranged bool, phase string, now time.Time) string {
	// A previous kick's outcome is logged once it has had time to settle.
	if !s.afterAt.IsZero() && now.Sub(s.afterAt) >= slowAfterLog {
		s.afterAt = time.Time{}
		return slowActLogAfter
	}
	if !ranged {
		if !s.noRangeLogged {
			s.noRangeLogged = true
			return slowActSkipNoRange
		}
		return slowActNone
	}
	if phase != "" {
		s.slowSince = time.Time{}
		return slowActNone
	}
	if speed >= slowThreshold {
		s.slowSince = time.Time{}
		s.kicks = 0
		return slowActNone
	}
	if s.slowSince.IsZero() {
		s.slowSince = now
		return slowActNone
	}
	if now.Sub(s.slowSince) < slowWindow {
		return slowActNone
	}
	if !s.lastKick.IsZero() && now.Sub(s.lastKick) < kickCooldown {
		return slowActNone
	}
	if s.kicks >= maxAutoKicks {
		return slowActNone
	}
	s.lastKick = now
	s.kicks++
	s.slowSince = time.Time{}
	s.afterAt = now
	return slowActKick
}

// watchSlow is the throughput half of the recovery story. It samples the
// row's own byte counter (independent of whether the panel is polling) and
// hands each sample to slowKickState; a kick is the same reconnect the stall
// watchdog forces, so the bytes on disk stay and the row carries on.
//
// The panel's Boost button calls the same endpoint by hand - this watcher
// only removes the need to notice a crawl in the first place.
func (d *download) watchSlow(ctx context.Context) {
	t := time.NewTicker(slowEvery)
	defer t.Stop()
	var st slowKickState
	lastBytes := d.activity()
	lastAt := time.Now()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-t.C:
			if !d.isRunning() {
				return
			}
			cur := d.activity()
			dt := now.Sub(lastAt).Seconds()
			speed := int64(float64(cur-lastBytes) / dt)
			lastBytes, lastAt = cur, now

			switch st.tick(speed, d.ranged, d.getPhase(), now) {
			case slowActSkipNoRange:
				diagf("auto-kick-skip id=%s reason=no-range", d.id)
			case slowActLogAfter:
				diagf("auto-kick-after id=%s speed=%d", d.id, speed)
			case slowActKick:
				if !d.requestReconnect() {
					continue
				}
				d.setPhase(phaseWaiting)
				d.log.Warn("download is crawling, forcing a fresh connection",
					"id", d.id, "speed", speed)
				diagf("auto-kick id=%s speed=%d kick=%d", d.id, speed, st.kicks)
			}
		}
	}
}

func (d *download) snapshot() Item {
	d.mu.Lock()
	defer d.mu.Unlock()
	phase := d.phase
	if d.status != StatusRunning {
		phase = ""
	}
	var started, finished int64
	if !d.startedAt.IsZero() {
		started = d.startedAt.UnixMilli()
	}
	if !d.finishedAt.IsZero() {
		finished = d.finishedAt.UnixMilli()
	}
	item := Item{
		ID:            d.id,
		URL:           d.url,
		Filename:      d.filename,
		Path:          strings.TrimSuffix(d.partPath, ".part"),
		TotalBytes:    d.totalBytes,
		ReceivedBytes: d.received.Load(),
		SpeedBps:      d.speed.Load(),
		Segments:      len(d.segs),
		Status:        d.status,
		Error:         d.errText,
		Phase:         phase,
		ReReadBytes:   d.reread.Load(),
		StartedAt:     started,
		FinishedAt:    finished,
	}
	// The folder's free space rides along with the row so Ctrl+J can show
	// "21.3 GB chahiye, 161 GB free" without a second endpoint and without
	// the panel having to know what a volume is. Cached for a second in
	// space.go: one syscall, not one per row per poll.
	if free, ok := diskFree(filepath.Dir(d.partPath)); ok {
		item.DiskFreeBytes = free
	}
	return item
}

// ── The sidecar: what a pause, a crash or a restart must remember ───────

// sidecar is the JSON twin of a partial file. It is written on every pause
// and error, and rewritten when a daemon starts and finds orphans on disk.
type sidecar struct {
	Version      int    `json:"version"`
	URL          string `json:"url"`
	Referer      string `json:"referer,omitempty"`
	Filename     string `json:"filename"`
	TotalBytes   int64  `json:"totalBytes"`
	Ranged       bool   `json:"ranged"`
	ETag         string `json:"etag,omitempty"`
	LastModified string `json:"lastModified,omitempty"`
	// Running is true when the sidecar was last written mid-transfer. A
	// daemon that dies with Running=true was interrupted, not paused, and the
	// next start continues the row instead of leaving it waiting for a click.
	Running  bool           `json:"running,omitempty"`
	Segments []segmentState `json:"segments"`
}

// segmentState is one segment as the sidecar stores it: where it starts, where
// it ends, and how many of its bytes are already on disk.
type segmentState struct {
	Start int64 `json:"start"`
	End   int64 `json:"end"`
	Done  int64 `json:"done"`
}

// saveSidecarLocked persists the resume state. Caller holds d.mu.
func (d *download) saveSidecarLocked() {
	if d.status == StatusDone || d.status == StatusCancelled {
		return
	}
	sc := sidecar{
		Version:      1,
		URL:          d.url,
		Referer:      d.referer,
		Filename:     d.filename,
		TotalBytes:   d.totalBytes,
		Ranged:       d.ranged,
		ETag:         d.etag,
		LastModified: d.lastModified,
		Running:      d.status == StatusRunning,
	}
	for _, s := range d.segs {
		sc.Segments = append(sc.Segments, segmentState{s.start, s.end, s.done.Load()})
	}
	b, err := json.Marshal(sc)
	if err != nil {
		return
	}
	_ = os.WriteFile(d.sidePath, b, 0o644)
}

// ── Helpers ─────────────────────────────────────────────────────────────

var bufPool = sync.Pool{
	New: func() any {
		b := make([]byte, BufferBytes)
		return b
	},
}

// splitSegments divides [0, total) into n pieces. An unknown total (-1)
// yields one open-ended segment, which streams to EOF.
func splitSegments(total int64, n int, ranged bool) []*segment {
	if n <= 1 || !ranged || total <= 0 {
		return []*segment{{start: 0, end: total - 1}}
	}
	segs := make([]*segment, n)
	chunk := (total + int64(n) - 1) / int64(n) // ceil-divide
	for i := 0; i < n; i++ {
		start := int64(i) * chunk
		if start >= total {
			// Fewer segments than n: the last pieces would be empty.
			return segs[:i]
		}
		end := start + chunk - 1
		if end >= total {
			end = total - 1
		}
		segs[i] = &segment{start: start, end: end}
	}
	return segs
}

// parseContentRangeTotal reads the size out of `bytes 0-0/12345`. The total
// may be `*` when the server will not commit to a size.
func parseContentRangeTotal(h string) int64 {
	i := strings.LastIndex(h, "/")
	if i < 0 {
		return 0
	}
	total, err := strconv.ParseInt(strings.TrimSpace(h[i+1:]), 10, 64)
	if err != nil {
		return 0
	}
	return total
}

// filenameFromDisposition reads both spellings RFC 6266 allows:
// `filename="naam.mp4"` and the encoded `filename*=UTF-8”naam%20.mp4`.
func filenameFromDisposition(h string) string {
	if h == "" {
		return ""
	}
	if _, params, err := mime.ParseMediaType(h); err == nil {
		if name := params["filename"]; name != "" {
			return name
		}
	}
	return ""
}

var windowsBadChars = regexp.MustCompile(`[<>:"/\\|?*\x00-\x1f]`)

// sanitizeFilename makes a server-provided name safe to create on Windows:
// no path separators, no control characters, no reserved device names, no
// trailing dots or spaces (the filesystem would silently eat them).
func sanitizeFilename(name string) string {
	name = strings.TrimSpace(windowsBadChars.ReplaceAllString(name, "_"))
	name = strings.TrimRight(name, ". ")
	if name == "" {
		return "download"
	}
	if len(name) > 200 {
		ext := filepath.Ext(name)
		if len(ext) > 12 {
			ext = ""
		}
		name = name[:200-len(ext)] + ext
	}
	// CON, PRN, AUX, NUL, COM1..9, LPT1..9 cannot be created, with or
	// without an extension.
	stem := strings.ToUpper(strings.SplitN(name, ".", 2)[0])
	switch stem {
	case "CON", "PRN", "AUX", "NUL",
		"COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
		"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9":
		return "_" + name
	}
	return name
}

func newID() string {
	var b [12]byte
	if _, err := rand.Read(b[:]); err != nil {
		return strconv.FormatInt(time.Now().UnixNano(), 36)
	}
	return hex.EncodeToString(b[:])
}

// idleTimeout is IdleTimeout in a variable so tests can shrink it (a 30 s
// watchdog would make a stall test minutes long).
var idleTimeout = IdleTimeout

// diagf appends one line to `%LOCALAPPDATA%\T9EditorLIT\dl-diag.log` — the
// machine-readable trail for "download slow / stuck / file not visible"
// reports, in the same spirit as the browser's browser-diag.log. Every
// probe, start, retry, done and failure lands here, so a stuck transfer is
// read from a file instead of guessed at. Best effort: a logging problem
// must never break a transfer. (Non-Windows daemons have no LOCALAPPDATA
// and simply log nothing extra.)
func diagf(format string, args ...any) {
	root := os.Getenv("LOCALAPPDATA")
	if root == "" {
		return
	}
	p := filepath.Join(root, "T9EditorLIT", "dl-diag.log")
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	fmt.Fprintf(f, "[%s] %s\n", time.Now().UTC().Format("2006-01-02 15:04:05"), fmt.Sprintf(format, args...))
}
