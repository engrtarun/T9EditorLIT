// Package api is the local HTTP surface the Tauri app talks to.
//
// It binds loopback only and has no authentication, which is correct ONLY
// because of that: config refuses any non-loopback bind address. The daemon
// holds Groq, Gemini and Telegram credentials, so exposing it on a LAN
// interface would hand those to anyone on the network.
package api

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/engrtarun/T9EditorLIT/go/internal/cloud"
	"github.com/engrtarun/T9EditorLIT/go/internal/config"
	"github.com/engrtarun/T9EditorLIT/go/internal/dl"
	"github.com/engrtarun/T9EditorLIT/go/internal/lexicon"
	"github.com/engrtarun/T9EditorLIT/go/internal/model"
	"github.com/engrtarun/T9EditorLIT/go/internal/netspeed"
	"github.com/engrtarun/T9EditorLIT/go/internal/postpass"
	"github.com/engrtarun/T9EditorLIT/go/internal/queue"
	"github.com/engrtarun/T9EditorLIT/go/internal/ublock"
	"github.com/engrtarun/T9EditorLIT/go/internal/vad"
	"github.com/engrtarun/T9EditorLIT/go/internal/vault"
)

// Version is stamped at build time via -ldflags.
var Version = "dev"

// Deps are the collaborators the handlers need.
type Deps struct {
	Config *config.Config
	Queue  *queue.Queue
	Groq   *cloud.GroqClient
	Gemini *cloud.GeminiClient
	// Eleven is the PRIMARY transcriber (a pool of ElevenLabs accounts).
	// Nil means "no accounts configured", which is legal: transcription then
	// runs on Groq alone.
	Eleven *cloud.ElevenClient
	Vault  *vault.Vault
	DL     *dl.Manager
	// UBlock keeps the browser's ad blocker unpacked and auto-updated.
	UBlock *ublock.Updater
	Log    *slog.Logger
	// Usage counts every provider call: latency, tokens, and the rate-limit
	// headers that make GET /v1/usage worth asking for. Nil is allowed and
	// yields an empty snapshot rather than an error.
	Usage *cloud.UsageRecorder
	// EnvPath is the .env the daemon was started with. Keys saved from the UI
	// go into the overlay file beside it (config.SetKey), never into that one.
	EnvPath string
	// Lexicon is the creator vocabulary (case 39). Nil is legal: tests and a
	// daemon started without a writable config directory simply have none.
	Lexicon *lexicon.Store
	// CacheDir is where repair copies are written. Empty means the user cache.
	CacheDir string
}

// Server wires the HTTP routes.
type Server struct {
	deps     Deps
	mux      *http.ServeMux
	store    *jobStore
	greeting *greetingState
	// keysMu guards the provider clients and the config fields behind them.
	// A key saved from the UI swaps both together (applyKey), so a job handler
	// must read either through these accessors — reading deps.Groq directly
	// would race with a save.
	keysMu sync.RWMutex
	// faviconDir is the on-disk icon cache. Empty means "next to the
	// daemon's working directory"; New() resolves it once so every request
	// reads a plain string.
	faviconDir string
}

// New builds the server. The job store is created here and the queue's OnDone
// hook is attached so job state is updated exactly once, on the worker that
// finished the job — no polling and no double-writes.
func New(deps Deps) *Server {
	if deps.Log == nil {
		deps.Log = slog.New(slog.NewTextHandler(os.Stderr, nil))
	}

	s := &Server{
		deps:     deps,
		mux:      http.NewServeMux(),
		store:    newJobStore(),
		greeting: &greetingState{},
	}
	if cache, err := os.UserCacheDir(); err == nil {
		s.faviconDir = filepath.Join(cache, "t9editorlit", "favicons")
	} else {
		s.faviconDir = filepath.Join(os.TempDir(), "t9editorlit-favicons")
	}

	deps.Queue.SetOnDone(s.store.finish)

	s.routes()
	return s
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /healthz", s.handleHealth)
	s.mux.HandleFunc("POST /v1/transcribe", s.handleTranscribe)
	s.mux.HandleFunc("POST /v1/correct", s.handleCorrect)
	s.mux.HandleFunc("POST /v1/analyze", s.handleAnalyze)
	s.mux.HandleFunc("POST /v1/ask", s.handleAsk)

	// The local measurement of a source's audio: the noise floor, the speech
	// level, the ratio between them and the silence threshold the cut map
	// should use. Free, local, and the reason the editor and the transcriber
	// cannot disagree about the same silence.
	s.mux.HandleFunc("POST /v1/audio-profile", s.handleAudioProfile)

	// The translation view (edge case 15): a second rendering of an existing
	// transcript, beside the original and never over it.
	s.mux.HandleFunc("POST /v1/translate", s.handleTranslate)

	// The import gate and media layout (cases 27-38): one local measurement
	// before editing starts, so container/timing/colour/overlay surprises are
	// a chip at import instead of a mystery halfway through a project.
	s.mux.HandleFunc("POST /v1/media/probe", s.handleMediaProbe)
	s.mux.HandleFunc("POST /v1/media/remux", s.handleMediaRemux)
	s.mux.HandleFunc("POST /v1/media/layout", s.handleMediaLayout)

	// The creator vocabulary (case 39): persistent across videos, and shared
	// by the deterministic pass and the autocorrect prompt.
	s.mux.HandleFunc("GET /v1/lexicon", s.handleLexiconList)
	s.mux.HandleFunc("PUT /v1/lexicon", s.handleLexiconSave)

	// Dashboard greeting: one Groq line per language, cached on this side so
	// twenty app launches cost a single call.
	s.mux.HandleFunc("GET /v1/greeting", s.handleGreeting)

	// Telegram vault. Authorisation is a QR scan, so login is three calls:
	// ask for a code, poll for the phase, and read the status that says
	// whether the stored session is still good.
	s.mux.HandleFunc("POST /v1/vault/authorise", s.handleVaultAuthorise)
	s.mux.HandleFunc("GET /v1/vault/authorise/{id}", s.handleVaultLoginPoll)
	s.mux.HandleFunc("GET /v1/vault/status", s.handleVaultStatus)
	s.mux.HandleFunc("POST /v1/vault/upload", s.handleVaultUpload)

	// The read half: the restore menu, and the job that streams a backup
	// back onto disk. The chat is taken from the upload's manifest.
	s.mux.HandleFunc("GET /v1/vault/manifests", s.handleVaultManifests)
	s.mux.HandleFunc("POST /v1/vault/download", s.handleVaultDownload)

	s.mux.HandleFunc("GET /v1/jobs/{id}", s.handleJob)

	// Honest network throughput probe. Replaces the single-socket fetch() that
	// used to live in the webview; runs parallel connections through Go.
	s.mux.HandleFunc("GET /v1/net/speed", s.handleNetSpeed)

	// Key check behind the setup card's "Save & Test". The key under test
	// travels in the body, is used for one models-list call, and is never
	// logged or echoed back (api/keys_probe.go).
	s.mux.HandleFunc("POST /v1/keys/probe", s.handleKeysProbe)

	// Credential CRUD: read what is configured (masked), replace a key, remove
	// one. Saving writes the overlay file and hot-swaps the live client, so no
	// daemon restart is ever needed (api/keys.go).
	s.mux.HandleFunc("GET /v1/keys", s.handleKeysList)
	s.mux.HandleFunc("PUT /v1/keys/{service}", s.handleKeysSave)
	s.mux.HandleFunc("DELETE /v1/keys/{service}", s.handleKeysDelete)

	// The ElevenLabs pool: multi-account CRUD with per-account health, an
	// add flow that probes before it saves, and a .env importer. Exact paths
	// win over the {service} wildcard above, so DELETE /v1/keys/elevenlabs
	// clears the pool instead of running the single-key path (api/elevenkeys.go).
	s.mux.HandleFunc("GET /v1/keys/elevenlabs", s.handleElevenKeysList)
	s.mux.HandleFunc("POST /v1/keys/elevenlabs/add", s.handleElevenKeysAdd)
	s.mux.HandleFunc("POST /v1/keys/elevenlabs/remove", s.handleElevenKeysRemove)
	s.mux.HandleFunc("POST /v1/keys/elevenlabs/import", s.handleElevenKeysImport)
	s.mux.HandleFunc("DELETE /v1/keys/elevenlabs", s.handleElevenKeysClear)
	s.mux.HandleFunc("POST /v1/keys/elevenlabs/probe", s.handleElevenKeysProbeAll)
	s.mux.HandleFunc("POST /v1/keys/elevenlabs/state", s.handleElevenKeysState)
	s.mux.HandleFunc("PUT /v1/keys/groq/enabled", s.handleGroqEnabled)

	// Everything the rate-limit gauge draws: calls, tokens, latency and
	// Groq's x-ratelimit-* headers, as observed (api/usage.go).
	s.mux.HandleFunc("GET /v1/usage", s.handleUsage)

	// Fast downloads (the in-built browser's downloader): the daemon owns
	// the sockets so the webview never touches multi-segment Range requests.
	s.mux.HandleFunc("GET /v1/dl", s.handleDLList)
	s.mux.HandleFunc("POST /v1/dl", s.handleDLStart)
	s.mux.HandleFunc("GET /v1/dl/settings", s.handleDLSettingsGet)
	s.mux.HandleFunc("PUT /v1/dl/settings", s.handleDLSettingsSave)
	s.mux.HandleFunc("POST /v1/dl/{id}/{action}", s.handleDLAction)
	s.mux.HandleFunc("DELETE /v1/dl/file", s.handleDLFileDelete)
	s.mux.HandleFunc("DELETE /v1/dl/partial", s.handleDLPartialDelete)

	// uBlock Origin: the daemon keeps the official release unpacked and
	// verified, the app points WebView2 at that folder.
	s.mux.HandleFunc("GET /v1/ublock/status", s.handleUBlockStatus)
	s.mux.HandleFunc("POST /v1/ublock/update", s.handleUBlockUpdate)

	// Favicon proxy: the webview's CSP forbids loading arbitrary origins,
	// so every site icon goes through here — fetched once, cached on disk,
	// served from the loopback origin the CSP already allows.
	s.mux.HandleFunc("GET /v1/favicon", s.handleFavicon)
}

// ServeHTTP applies a defensive outer layer: generous body limits, panic
// recovery, and request logging. A worker crash must never take the daemon
// down mid-upload.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Loopback daemon, but the Tauri webview is a different origin, so allow
	// CORS for local development and the desktop app.
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	start := time.Now()
	rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}

	defer func() {
		if rv := recover(); rv != nil {
			s.deps.Log.Error("panic in handler",
				"path", r.URL.Path, "panic", fmt.Sprint(rv))
			writeJSON(rec, http.StatusInternalServerError, map[string]string{
				"error": "internal error",
			})
		}
		// Job polls are expected traffic, not events: pipeline.ts's waitJob()
		// asks for `GET /v1/jobs/{id}` every 900 ms for as long as a
		// transcription runs — up to 600 times per job. Logging those at Info
		// turned every import into a wall of request lines, each one a disk
		// write on a machine that is already short of headroom, and it buried
		// the warnings an operator actually needs. Polls go to Debug; a
		// request that changes something stays visible.
		if r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/jobs/") {
			s.deps.Log.Debug("request",
				"method", r.Method, "path", r.URL.Path,
				"status", rec.status, "dur_ms", time.Since(start).Milliseconds())
			return
		}
		s.deps.Log.Info("request",
			"method", r.Method, "path", r.URL.Path,
			"status", rec.status, "dur_ms", time.Since(start).Milliseconds())
	}()

	// 4 MB covers a JSON transcript of a 2-hour video. Audio chunks are NOT
	// posted here — the daemon reads them from disk paths.
	r.Body = http.MaxBytesReader(rec, r.Body, 4<<20)

	rec.Header().Set("X-T9Cloud-Version", Version)
	s.mux.ServeHTTP(rec, r)
}

// ── Handlers ────────────────────────────────────────────────────────────

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	depth, capacity, workers, inFlight, completed, failed := s.deps.Queue.Stats()

	writeJSON(w, http.StatusOK, model.Health{
		OK:      true,
		Version: Version,
		Uptime:  int64(time.Since(startedAt).Seconds()),
		Queue: model.QueueHealth{
			Depth: depth, Capacity: capacity, Workers: workers,
			InFlight: inFlight, Completed: completed, Failed: failed,
			Blocked: depth >= capacity,
		},
		Cloud: s.capabilities(),
	})
}

// handleNetSpeed measures real download throughput via parallel connections.
//
// Query params:
//   - windowMs: measurement window in ms (default 3000, clamped 500..15000)
//   - conns:    parallel connections (default 4, clamped 1..16)
//
// The probe streams to io.Discard and never buffers the payload, so it stays
// light on RAM even on the 8 GB target box.
func (s *Server) handleNetSpeed(w http.ResponseWriter, r *http.Request) {
	window := 3 * time.Second
	if v := r.URL.Query().Get("windowMs"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			window = time.Duration(n) * time.Millisecond
		}
	}
	conns := 4
	if v := r.URL.Query().Get("conns"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			conns = n
		}
	}

	res, err := netspeed.Measure(r.Context(), netspeed.Options{
		Window: window,
		Conns:  conns,
	})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleTranscribe(w http.ResponseWriter, r *http.Request) {
	// Guard on the dependencies that will actually be dereferenced, not on
	// the config flags. Checking config alone leaves two sources of truth
	// that can disagree, and the worker would panic on a nil client.
	// ElevenLabs is primary, Groq the fallback: either one alone is enough.
	if s.transcribeGroqClient() == nil && s.elevenClient() == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{
			"error": "transcription unavailable: enable Groq or set ELEVENLABS_API_KEYS",
		})
		return
	}

	var req model.TranscribeRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if len(req.Chunks) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": "at least one chunk is required",
		})
		return
	}

	// The Rust side already split the file; verify each chunk is actually on
	// disk before accepting the job, so a typo fails fast here instead of
	// half-way through a long transcription.
	for _, c := range req.Chunks {
		if _, err := os.Stat(c.Path); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": fmt.Sprintf("chunk not readable: %s", filepath.Base(c.Path)),
			})
			return
		}
	}

	job := s.store.create(model.JobTranscribe, len(req.Chunks))

	err := s.deps.Queue.Submit(r.Context(), queue.Task{
		ID:        job.ID,
		Retryable: true,
		Run: func(ctx context.Context) error {
			return s.runTranscribe(ctx, job.ID, req)
		},
	})
	if err != nil {
		s.store.fail(job.ID, err)
		writeQueueError(w, err)
		return
	}

	writeJSON(w, http.StatusAccepted, job)
}

// handleCorrect runs the transcript autocorrect pass.
//
// It sits between transcription and analysis in the pipeline: Whisper's
// phonetic spelling is exactly what makes a line hard to judge as "fumble" or
// "retake", so correcting first makes the flags better too.
func (s *Server) handleCorrect(w http.ResponseWriter, r *http.Request) {
	// Same rule as every other pipeline: guard the dependency that will be
	// dereferenced, not the config flag.
	if s.groqClient() == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{
			"error": "autocorrect unavailable: GROQ_API_KEY is not set",
		})
		return
	}

	var req model.CorrectRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if len(req.Segments) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": "at least one segment is required",
		})
		return
	}

	// One job per batch, so the UI progress bar moves as the transcript is
	// cleaned rather than jumping from 0 to 100 at the end.
	total := (len(req.Segments) + cloud.CorrectionBatchSize - 1) / cloud.CorrectionBatchSize
	job := s.store.create(model.JobCorrect, total)

	err := s.deps.Queue.Submit(r.Context(), queue.Task{
		ID:        job.ID,
		Retryable: true,
		Run: func(ctx context.Context) error {
			return s.runCorrect(ctx, job.ID, req)
		},
	})
	if err != nil {
		s.store.fail(job.ID, err)
		writeQueueError(w, err)
		return
	}

	writeJSON(w, http.StatusAccepted, job)
}

func (s *Server) handleAnalyze(w http.ResponseWriter, r *http.Request) {
	// Same rule as transcribe: guard the dependency, not the config flag.
	if s.geminiClient() == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{
			"error": "analysis unavailable: GEMINI_API_KEY is not set",
		})
		return
	}

	var req model.AnalyzeRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if len(req.Segments) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": "at least one segment is required",
		})
		return
	}

	// A job's unit is a batch, not a line: 120 lines travel per Gemini call,
	// so a total counted in lines would freeze the bar and then jump.
	total := (len(req.Segments) + cloud.AnalysisBatchSize - 1) / cloud.AnalysisBatchSize
	job := s.store.create(model.JobAnalyze, total)

	err := s.deps.Queue.Submit(r.Context(), queue.Task{
		ID:        job.ID,
		Retryable: true,
		Run: func(ctx context.Context) error {
			return s.runAnalyze(ctx, job.ID, req)
		},
	})
	if err != nil {
		s.store.fail(job.ID, err)
		writeQueueError(w, err)
		return
	}

	writeJSON(w, http.StatusAccepted, job)
}

// handleTranslate runs the translation pass.
//
// It is a separate job because it is optional and because it must not touch
// the source text: the reply carries a translation per line, and the app
// shows it under the original.
func (s *Server) handleTranslate(w http.ResponseWriter, r *http.Request) {
	if s.geminiClient() == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{
			"error": "translation unavailable: GEMINI_API_KEY is not set",
		})
		return
	}

	var req model.TranslateRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if len(req.Segments) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": "at least one segment is required",
		})
		return
	}

	total := (len(req.Segments) + cloud.TranslationBatchSize - 1) / cloud.TranslationBatchSize
	job := s.store.create(model.JobTranslate, total)

	err := s.deps.Queue.Submit(r.Context(), queue.Task{
		ID:        job.ID,
		Retryable: true,
		Run: func(ctx context.Context) error {
			return s.runTranslate(ctx, job.ID, req)
		},
	})
	if err != nil {
		s.store.fail(job.ID, err)
		writeQueueError(w, err)
		return
	}

	writeJSON(w, http.StatusAccepted, job)
}

// runTranslate renders a transcript in another language.
//
// The source text is never replaced. A batch that fails keeps its source
// text, and the rest of the transcript is still translated - 90% translated
// beats 0% translated when the alternative is re-running the whole
// transcription.
func (s *Server) runTranslate(ctx context.Context, jobID string, req model.TranslateRequest) error {
	gemini := s.geminiClient()
	if gemini == nil {
		return errors.New("gemini client is not configured")
	}
	s.store.start(jobID)

	translated, err := gemini.TranslateSegmentsProgress(
		ctx, req.Segments, req.Target,
		func(_, _ int) { s.store.advance(jobID, 1) })

	if len(translated) > 0 {
		s.store.succeedTranslate(jobID, translated, errBatchFailures(err))
		return nil
	}
	if err != nil {
		return err
	}
	return errors.New("translation produced no output")
}

func (s *Server) handleVaultUpload(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Path string `json:"path"`
		// Chat overrides TELEGRAM_TARGET_CHAT for this upload only, so the UI
		// can offer "send to Saved Messages" without a settings change.
		Chat string `json:"chat,omitempty"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if req.Path == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "path is required"})
		return
	}
	if _, err := os.Stat(req.Path); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": "file not readable",
		})
		return
	}

	// Refuse before queuing when the session cannot work. A job that fails
	// twenty minutes later, after hashing the whole file, is a bad trade.
	if reason := s.vaultBlocked(); reason != "" {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": reason})
		return
	}

	parts, size, err := s.deps.Vault.Planned(req.Path)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	job := s.store.create(model.JobVault, len(parts))

	// A per-job copy of the Vault carries this job's progress sink. The shared
	// one is untouched, so two uploads cannot interleave their reporting.
	v := *s.deps.Vault
	if req.Chat != "" {
		v.ChatID = req.Chat
	}
	v.OnProgress = func(p vault.Progress) {
		s.store.progressVault(job.ID, p)
	}

	err = s.deps.Queue.Submit(r.Context(), queue.Task{
		ID:        job.ID,
		Retryable: true,
		Run: func(ctx context.Context) error {
			uploaded, ids, err := v.Upload(ctx, req.Path)
			if err != nil {
				return err
			}
			s.store.finishVault(job.ID, v.ChatID, uploaded, ids, size)
			return nil
		},
	})
	if err != nil {
		s.store.fail(job.ID, err)
		writeQueueError(w, err)
		return
	}

	writeJSON(w, http.StatusAccepted, job)
}

// vaultBlocked is the reason an upload cannot start right now, or "" if it can.
//
// Checked at submit time so the failure lands while the user is still looking
// at the button.
func (s *Server) vaultBlocked() string {
	if s.deps.Vault == nil || s.deps.Vault.Uploader == nil {
		return vault.ErrNotConfigured.Error()
	}
	if !s.deps.Vault.Uploader.Authorised() {
		return vault.ErrNotAuthorised.Error()
	}
	if s.deps.Vault.ChatID == "" {
		return "no Telegram chat configured; set TELEGRAM_TARGET_CHAT"
	}
	return ""
}

// handleVaultAuthorise starts a QR login.
//
// The response carries the tg://login?token=… URL and the desktop app renders
// it as a QR. No phone number, no code, nothing typed: Telegram sends a login
// code the moment a code-based flow starts, and on a machine with no console
// that code can only be wasted.
func (s *Server) handleVaultAuthorise(w http.ResponseWriter, r *http.Request) {
	starter, ok := s.deps.Vault.LoginStarter()
	if !ok {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{
			"error": vault.ErrNotConfigured.Error(),
		})
		return
	}

	challenge, err := starter.BeginLogin(r.Context())
	if err != nil {
		writeVaultError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, challenge)
}

// handleVaultLoginPoll reports where a scan stands.
//
// The URL in the response changes as Telegram rotates the token — roughly every
// 30 seconds — so the UI must redraw when the returned URL differs from the one
// it is showing rather than caching it.
func (s *Server) handleVaultLoginPoll(w http.ResponseWriter, r *http.Request) {
	starter, ok := s.deps.Vault.LoginStarter()
	if !ok {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{
			"error": vault.ErrNotConfigured.Error(),
		})
		return
	}

	id := r.PathValue("id")
	challenge, err := starter.PollLogin(r.Context(), id)
	if err != nil {
		writeVaultError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, challenge)
}

// handleVaultStatus reports what the vault can do right now.
//
// This is the call that distinguishes "a key exists on disk" from "the key
// still works". Only this one talks to Telegram, which is why it is a separate
// endpoint rather than a field on /healthz.
func (s *Server) handleVaultStatus(w http.ResponseWriter, r *http.Request) {
	if s.deps.Vault == nil {
		writeJSON(w, http.StatusOK, vault.Status{PartBytes: vault.DefaultPartBytes})
		return
	}

	starter, ok := s.deps.Vault.LoginStarter()
	if !ok {
		writeJSON(w, http.StatusOK, vault.Status{PartBytes: vault.DefaultPartBytes})
		return
	}

	// The status body is useful even when the check itself failed: the UI can
	// show "unknown" rather than pretending everything is fine, which is why a
	// failure here is a 200 with a detail string.
	status, _ := starter.Status(r.Context())
	writeJSON(w, http.StatusOK, status)
}

// writeVaultError maps an auth error onto a status code the UI can act on.
func writeVaultError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, vault.ErrNotConfigured):
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": err.Error()})
	case errors.Is(err, vault.ErrLoginInProgress):
		writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
	case errors.Is(err, vault.ErrPasswordRequired):
		writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": err.Error()})
	case errors.Is(err, vault.ErrSessionRevoked), errors.Is(err, vault.ErrNotAuthorised):
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": err.Error()})
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		writeJSON(w, http.StatusGatewayTimeout, map[string]string{"error": err.Error()})
	default:
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
	}
}

func (s *Server) handleJob(w http.ResponseWriter, r *http.Request) {
	job, ok := s.store.get(r.PathValue("id"))
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "no such job"})
		return
	}
	writeJSON(w, http.StatusOK, job)
}

// ── Pipeline bodies ─────────────────────────────────────────────────────

// runTranscribe sends each chunk and merges the results.
//
// Before any chunk is uploaded it is scanned locally (internal/vad): audio
// with no audible speech never reaches the API at all — that is how a silent
// 1.16 s meme stopped costing a Whisper call and returning a fabricated word.
// The scan fails open: an unreadable or non-WAV chunk goes to the provider
// exactly as before. Words Whisper places over silence are dropped after the
// response, for the same reason.
//
// A single bad chunk does not abort the whole job: the transcript comes back
// with StatePartial so the user still gets usable text for 99% of the video and
// can decide what to do about the gap. Losing a 30-minute transcription to one
// corrupt chunk would be far worse than a visible hole.
//
// Three rules keep the text itself correct across chunk seams, and they are
// the difference between a transcript that reads like one recording and one
// that changes language and spelling every five minutes:
//
//  1. A language is pinned only after two chunks in a row report the same
//     one. Whisper auto-detects per request, and on Hinglish audio that
//     means chunk 3 can come back English and chunk 4 Hindi - but one chunk
//     deciding the language of a fifty-minute recording is a coin toss
//     (see language_pin.go).
//  2. Each chunk after the first is prompted with the tail of what came
//     before it, so names, jargon and spelling carry over the boundary
//     instead of being re-guessed from silence.
//  3. Whatever the model wrote is checked against the script it was written
//     in. A pin the text contradicts is released - unless the user chose
//     that pin, in which case the user is told and nothing else happens.
func (s *Server) runTranscribe(ctx context.Context, jobID string, req model.TranscribeRequest) error {
	ctx = cloud.WithCallMeta(ctx, cloud.CallMeta{Op: "transcribe"})
	// Read once: every chunk of this job goes to the same clients, even if
	// the user swaps a key while the transcription is running.
	engines := transcribeEngines{
		eleven: s.elevenClient(),
		groq:   s.transcribeGroqClient(),
		gemini: s.geminiClient(),
		mode:   s.transcribeMode(),
	}
	if engines.groq == nil && engines.eleven == nil {
		return errors.New("no transcriber is configured (ElevenLabs has no usable account and Groq is off)")
	}
	if engines.mode == "accuracy" {
		if engines.eleven != nil && engines.groq != nil && engines.gemini != nil {
			s.deps.Log.Info("ensemble transcription",
				"job", jobID, "mode", "accuracy",
				"primary", "elevenlabs", "secondary", "groq", "reconciler", engines.gemini.Model)
		} else {
			// Accuracy mode with one engine or no reconciler degrades
			// silently per chunk; the log line keeps the run explainable.
			s.deps.Log.Info("transcription running",
				"job", jobID, "mode", "accuracy",
				"elevenlabs", engines.eleven != nil,
				"groq", engines.groq != nil,
				"gemini", engines.gemini != nil)
		}
	} else {
		s.deps.Log.Info("transcription running", "job", jobID, "mode", "fast")
	}
	s.store.start(jobID)

	merged := make([]model.Segment, 0, len(req.Chunks)*8)
	var failures []string
	// Positions of chunks that errored, in the order the request listed them.
	// The client retries exactly these on a partial transcript - see
	// model.Job.FailedChunks.
	failedIdx := make([]int, 0, 4)
	// Chunks that came back without an error - even if they contained no
	// words. The difference matters at the end of the loop: zero successful
	// chunks is a real failure, zero words from successful chunks is a
	// music-only video.
	okChunks := 0

	// Only an ISO-639-1 code may reach the provider. Whisper reports a display
	// name in its own response ("Hindi"), and pinning that is what turned one
	// successful chunk into nine 400s and a five-minute transcript of a
	// 49-minute video. An unmappable value is dropped, never forwarded.
	//
	// The pin itself is a small state machine (language_pin.go): a language
	// the user chose is never second-guessed, an auto-detected one is pinned
	// only after two chunks agree, and the script the text came back in is
	// checked against the pin.
	pin := newLanguagePin(req.Language)
	language := pin.language()
	hint := strings.TrimSpace(req.Prompt)

	// The measurement pass, before a single byte goes to the provider.
	//
	// It answers three questions the rest of the job needs: how loud is the
	// file against its own room tone (the voice may be buried under a music
	// bed), how much of it is dead air (a music project looks different from
	// a talking one), and what the cut map should use as its threshold
	// instead of a fixed -30 dB.
	//
	// It is free - a local scan of WAV files that already exist - and it is
	// the same measurement the upload gate uses, so the editor and the
	// transcriber agree about what the silence in this file is.
	opt := scanOptions(req.Sensitivity)
	profile, profileErr := measureProfile(req.Chunks, req.Sensitivity)
	if profileErr == nil {
		s.store.setAudioProfile(jobID, profile)
		s.deps.Log.Info("audio profile measured",
			"job", jobID,
			"noise_floor_db", profile.NoiseFloorDB,
			"speech_db", profile.SpeechDB,
			"snr_db", profile.SNRDB,
			"speech_ratio", profile.SpeechRatio,
			"silence_threshold_db", profile.SilenceThresholdDB)
	}

	// Chunks that came back with sound but no words. Two of them in a row,
	// in a file that is mostly sound, is a music bed and not a speaking
	// person - at which point the rest of the file is not worth paying for.
	wordlessChunks := 0

	for i, chunk := range req.Chunks {
		// Local gate first: the chunk is measured on this machine before it
		// is paid for. A clip with no audible speech — a silent meme, a
		// paused mic — never reaches the API, and the job still ends as
		// "no speech", which is a result, not a failure. A scan error fails
		// open: the chunk goes to the provider exactly as before, because a
		// local scanner must never be the reason a transcript is missing.
		scan, scanErr := vad.ScanWith(chunk.Path, opt)
		if scanErr == nil && !scan.WorthTranscribing() {
			okChunks++
			s.deps.Log.Info("chunk has no audible speech - skipping upload",
				"job", jobID, "chunk", filepath.Base(chunk.Path),
				"audible_secs", scan.AudibleSecs(), "duration_secs", scan.DurationSecs())
			s.store.progressTranscribe(jobID, i+1, len(merged), tailLine(merged))
			continue
		}

		prompt := transcriptTail(merged, 300)
		if prompt == "" {
			prompt = hint
		}

		audioSecs := 0.0
		if scanErr == nil && scan != nil {
			audioSecs = scan.DurationSecs()
		}
		chunkCtx := cloud.MergeCallMeta(ctx, cloud.CallMeta{AudioSecs: audioSecs})
		res, engine, err := s.transcribeChunk(chunkCtx, engines, chunk.Path, chunk.OffsetSecs, language, prompt)
		if err != nil {
			failures = append(failures, fmt.Sprintf("%s: %v", filepath.Base(chunk.Path), err))
			failedIdx = append(failedIdx, i)
			s.deps.Log.Warn("chunk failed",
				"job", jobID, "chunk", filepath.Base(chunk.Path), "err", err)
			// A failed chunk is still a finished chunk: progress must move, or
			// the UI cannot tell "working on 4 of 24" from "stuck on 3".
			s.store.progressTranscribe(jobID, i+1, len(merged), tailLine(merged))
			continue
		}
		if engine != "" {
			s.store.noteEngine(jobID, engine)
		}

		okChunks++

		// The badge on every line of this chunk: which language the model
		// says it was decoding. It is a badge, not a decision - a travel vlog
		// switches languages and the user should be able to see where.
		chunkLanguage := res.Language
		if code := cloud.NormalizeLanguage(chunkLanguage); code != "" {
			chunkLanguage = code
		} else {
			chunkLanguage = language
		}
		for si := range res.Segments {
			res.Segments[si].Language = chunkLanguage
		}

		// The detector gets a vote only after the text is in: the script the
		// model wrote in is a free, local check on the language it claimed.
		language = pin.observe(res.Language)
		if len(res.Segments) > 0 {
			pin.noteMismatch(segmentText(res.Segments))
			if language != pin.language() {
				language = pin.language()
				s.deps.Log.Info("language pin released - the text disagrees with it",
					"job", jobID, "engine", engine, "reason", pin.warningText())
			}
		}

		// Hallucination guard: Whisper invents words over silence — a duck
		// quack came back as "What?" spanning 0 → 0.9 s of a mostly silent
		// clip. A word that sits where there is no sound did not happen, so
		// it is dropped here rather than shown to the user as transcript.
		if scanErr == nil {
			kept := make([]model.Segment, 0, len(res.Segments))
			for _, seg := range res.Segments {
				localStart := seg.StartSecs - chunk.OffsetSecs
				localEnd := seg.EndSecs - chunk.OffsetSecs
				if scan.BacksSegment(localStart, localEnd) {
					kept = append(kept, seg)
					continue
				}
				s.deps.Log.Info("dropping word with no audio behind it",
					"job", jobID, "chunk", filepath.Base(chunk.Path),
					"text", seg.Text, "start", seg.StartSecs, "end", seg.EndSecs)
			}
			res.Segments = kept
		}

		merged = append(merged, res.Segments...)
		s.store.progressTranscribe(jobID, i+1, len(merged), tailLine(merged))

		// The music verdict (cases 16 and 17).
		//
		// A chunk that carried sound and produced no words is a music bed, not
		// a silent gap - but one such chunk proves nothing: a video can open
		// with a minute of silence and then talk for forty. Two in a row, in a
		// file that is mostly sound, is a music project - and then the rest
		// of the file is not worth paying for.
		if len(res.Segments) == 0 && res.RawSegments > 0 {
			wordlessChunks++
		} else if len(res.Segments) > 0 {
			wordlessChunks = 0
		}
		if wordlessChunks >= musicProbeChunks && musicLikely(profile) {
			s.deps.Log.Info("no words in the first chunks of a file that is mostly sound - treating it as music",
				"job", jobID, "chunk", filepath.Base(chunk.Path),
				"raw_segments", res.RawSegments, "no_speech_ratio", res.NoSpeechRatio)
			s.store.setFailedChunks(jobID, failedIdx)
			s.store.succeedMusic(jobID, failures)
			return nil
		}
	}

	// Deterministic transcript hygiene, before the job is declared done:
	// bracket tags become icons (23), a hallucinated loop collapses to one
	// line (24), overlapping words are marked and protected (22), a retake is
	// a confirmation instead of a deletion (26), and the creator vocabulary
	// fixes known spellings (39). None of this needs a network call.
	pass := postpass.Process(merged, s.lexiconEntries())
	if pass.Tags+pass.Loops+pass.Retakes+pass.Crosstalk+pass.Lexicon > 0 {
		s.deps.Log.Info("transcript post-pass",
			"job", jobID,
			"tagged_lines", pass.Tags,
			"loop_duplicates", pass.Loops,
			"retakes", pass.Retakes,
			"crosstalk", pass.Crosstalk,
			"lexicon_fixes", pass.Lexicon)
	}

	// The language the job settled on travels with the result, so the UI can
	// show the badge and the warning without guessing.
	s.store.setLanguage(jobID, pin.language(), pin.warningText())

	if len(merged) == 0 {
		if okChunks == 0 {
			return fmt.Errorf("every chunk failed; first error: %v", firstOr(failures, "none"))
		}
		// Whisper ran, read the audio, and heard no words. That is a result.
		s.deps.Log.Info("no speech detected",
			"job", jobID, "chunks", okChunks, "failures", len(failures))
		s.store.setFailedChunks(jobID, failedIdx)
		s.store.succeedNoSpeech(jobID, failures)
		return nil
	}

	// The confidence filter in the Groq client drops lines Whisper did not
	// believe. What it cannot catch is a *confident* stock phrase - music-only
	// audio sometimes makes Whisper sure it heard "Thank you." If that is the
	// entire transcript, it is not a transcript.
	if cloud.OnlyStockOutros(merged) {
		s.deps.Log.Info("only stock whisper phrases - treating as no speech",
			"job", jobID, "lines", len(merged))
		s.store.setFailedChunks(jobID, failedIdx)
		s.store.succeedNoSpeech(jobID, failures)
		return nil
	}

	s.store.setFailedChunks(jobID, failedIdx)
	s.store.succeed(jobID, merged, nil, failures)
	return nil
}

// transcribeEngines is the per-job set of clients plus the mode that decides
// how they cooperate. Resolved once before the chunk loop, so a key swap
// mid-job can never split one video across two policies.
type transcribeEngines struct {
	eleven *cloud.ElevenClient
	groq   *cloud.GroqClient
	gemini *cloud.GeminiClient
	mode   string // "accuracy" | "fast"
}

// transcribeChunk produces one chunk's transcript from whatever engines are
// alive, under the job's mode:
//
//	accuracy (default): ElevenLabs (primary) and Groq (secondary) transcribe
//	  the chunk CONCURRENTLY and Gemini reconciles the two readings; any
//	  missing piece degrades to the next-best output (merge fail → primary
//	  text, ElevenLabs fail → Groq, both fail → error).
//	fast: one engine — ElevenLabs when a pool key is usable, Groq otherwise.
//
// The returned engine string is telemetry: it names what actually produced
// this chunk, so a "why is my transcript like this" question has an answer.
func (s *Server) transcribeChunk(
	ctx context.Context,
	e transcribeEngines,
	chunkPath string,
	offsetSecs float64,
	language string,
	prompt string,
) (cloud.ChunkTranscript, string, error) {

	// Single-engine path: fast mode, or accuracy degraded because one of the
	// ensemble pieces (secondary reading, reconciler) is not configured.
	// ElevenLabs is tried first — primary — and Groq takes the chunk only if
	// the pool could not produce a reading.
	if e.eleven != nil && (e.mode != "accuracy" || e.groq == nil || e.gemini == nil) {
		res, err := e.eleven.TranscribeChunkResult(ctx, chunkPath, offsetSecs, language, prompt)
		if err == nil {
			return res, "elevenlabs", nil
		}
		if e.groq == nil {
			// No secondary exists; the pool error is the honest answer.
			return cloud.ChunkTranscript{}, "", err
		}
		res2, err2 := e.groq.TranscribeChunkResult(ctx, chunkPath, offsetSecs, language, prompt)
		if err2 != nil {
			return cloud.ChunkTranscript{}, "", fmt.Errorf("elevenlabs: %v; groq: %v", err, err2)
		}
		return res2, "groq (fallback)", nil
	}

	// Groq-only: the behaviour this pipeline had before the pool existed.
	if e.eleven == nil {
		if e.groq == nil {
			return cloud.ChunkTranscript{}, "", errors.New("no transcriber is configured")
		}
		res, err := e.groq.TranscribeChunkResult(ctx, chunkPath, offsetSecs, language, prompt)
		return res, "groq", err
	}

	// accuracy with both engines: run them at once. The two uploads are
	// independent, so the wall-clock cost of the second reading is nearly
	// free on a home connection that is upload-bound anyway.
	type reading struct {
		ct  cloud.ChunkTranscript
		err error
	}
	var elevenR, groqR reading
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		elevenR.ct, elevenR.err = e.eleven.TranscribeChunkResult(ctx, chunkPath, offsetSecs, language, prompt)
	}()
	go func() {
		defer wg.Done()
		groqR.ct, groqR.err = e.groq.TranscribeChunkResult(ctx, chunkPath, offsetSecs, language, prompt)
	}()
	wg.Wait()

	// The pool came back empty or fully cooled: Groq's reading IS the answer.
	if elevenR.err != nil {
		if groqR.err != nil {
			return cloud.ChunkTranscript{}, "", fmt.Errorf("elevenlabs: %v; groq: %v", elevenR.err, groqR.err)
		}
		return groqR.ct, "groq (fallback)", nil
	}
	// Primary succeeded but the secondary failed: the primary alone is still
	// a valid transcript — the merge was the upgrade, not the requirement.
	if groqR.err != nil {
		return elevenR.ct, "elevenlabs", nil
	}

	// Both readings exist. Gemini reconciles; a merge failure degrades to the
	// primary text so a Gemini outage can never cost a chunk.
	if e.gemini == nil {
		return elevenR.ct, "elevenlabs", nil
	}
	merged, err := e.gemini.MergeChunkTranscripts(ctx, offsetSecs, elevenR.ct, groqR.ct)
	if err != nil || len(merged) == 0 {
		s.deps.Log.Debug("gemini merge degraded to primary",
			"chunk", filepath.Base(chunkPath), "err", err)
		return elevenR.ct, "elevenlabs", nil
	}
	return cloud.ChunkTranscript{Segments: merged, Language: elevenR.ct.Language}, "elevenlabs+groq+gemini", nil
}

// transcriptTail returns the last `max` characters of the transcript so far.
//
// Truncation is by rune, not byte: a Devanagari or emoji character cut in half
// would be sent to Whisper as replacement characters, which is worse than no
// prompt at all.
func transcriptTail(segments []model.Segment, max int) string {
	if len(segments) == 0 || max <= 0 {
		return ""
	}

	// Two lines is enough context for spelling and tone; walking the whole
	// transcript would copy megabytes for a prompt that is capped at 300 runes.
	var sb strings.Builder
	for i := len(segments) - 1; i >= 0 && i >= len(segments)-2; i-- {
		if sb.Len() > 0 {
			sb.WriteString(" ")
		}
		sb.WriteString(strings.TrimSpace(segments[i].Text))
	}

	r := []rune(strings.TrimSpace(sb.String()))
	if len(r) > max {
		r = r[len(r)-max:]
	}
	return string(r)
}

// segmentText is the text of a batch of segments, joined.
//
// It is what the script cross-check reads: the language the model *claimed*
// against the script it actually *wrote in*.
func segmentText(segments []model.Segment) string {
	var sb strings.Builder
	for _, s := range segments {
		if sb.Len() > 0 {
			sb.WriteByte(' ')
		}
		sb.WriteString(s.Text)
	}
	return sb.String()
}

// tailLine is the newest transcript line, trimmed for the live job payload.
func tailLine(segments []model.Segment) string {
	if len(segments) == 0 {
		return ""
	}
	r := []rune(strings.TrimSpace(segments[len(segments)-1].Text))
	if len(r) > 160 {
		r = r[:160]
	}
	return string(r)
}

// runCorrect autocorrects the transcript.
//
// Total failure is an error; partial failure is not. CorrectSegments already
// leaves the uncorrected lines exactly as Whisper produced them, so the only
// question is whether there is anything worth returning at all.
func (s *Server) runCorrect(ctx context.Context, jobID string, req model.CorrectRequest) error {
	ctx = cloud.WithCallMeta(ctx, cloud.CallMeta{Op: "correct"})
	groq := s.groqClient()
	if groq == nil {
		return errors.New("groq client is not configured")
	}
	s.store.start(jobID)

	corrected, err := groq.CorrectSegmentsWithLexicon(ctx, req.Segments, s.lexiconEntries(), func(_, _ int) {
		// One tick per finished batch. The job's total is a batch count, so a
		// two-hour transcript no longer sits at 0% for ten minutes and snaps.
		s.store.advance(jobID, 1)
	})

	// Count the fixes, not just the lines: "412 lines, 118 spelling fixes" is
	// the number that tells the user the pass actually did something.
	fixed := 0
	for _, seg := range corrected {
		if seg.OriginalText != "" {
			fixed++
		}
	}
	s.deps.Log.Info("autocorrect finished",
		"job", jobID, "lines", len(corrected), "fixed", fixed, "err", err)

	// Batches that failed come back as an error alongside usable output. The
	// output wins: a partially corrected transcript is a working transcript.
	if len(corrected) > 0 {
		s.store.succeedCorrect(jobID, corrected, errBatchFailures(err))
		return nil
	}
	if err != nil {
		return err
	}
	return errors.New("autocorrect produced no output")
}

// errBatchFailures extracts the "some batches failed" error so the job can be
// marked partial rather than failed.
func errBatchFailures(err error) []string {
	if err == nil {
		return nil
	}
	return []string{err.Error()}
}

func (s *Server) runAnalyze(ctx context.Context, jobID string, req model.AnalyzeRequest) error {
	ctx = cloud.WithCallMeta(ctx, cloud.CallMeta{Op: "analyze"})
	gemini := s.geminiClient()
	if gemini == nil {
		return errors.New("gemini client is not configured")
	}
	s.store.start(jobID)

	analyses, err := gemini.AnalyzeProgress(ctx, req.Segments, req.ToneProfile, req.CreatorHandle,
		func(_, _ int) { s.store.advance(jobID, 1) })

	// Verdicts that did arrive are always applied, even when a later batch
	// failed: a half-flagged transcript is useful, and the lines the model did
	// judge should not be thrown away because batch 7 hit a rate limit.
	flagged := cloud.ApplyAnalysis(req.Segments, analyses)

	if err != nil {
		// The transcript must survive even if analysis fails — an invalid or
		// expired Gemini key (401), a rate limit, or a transient network blip
		// should degrade to "nothing flagged" rather than failing the whole
		// job. Every segment already defaults to keep=true / flag "none", so
		// the raw transcript stays fully usable for cutting.
		s.deps.Log.Warn("analysis failed; returning unflagged transcript",
			"job", jobID, "segments", len(req.Segments),
			"verdicts", len(analyses), "err", err)
		s.store.succeed(jobID, req.Segments, flagged, errBatchFailures(err))
		return nil
	}

	s.store.succeed(jobID, req.Segments, flagged, nil)
	return nil
}

// ── Client access ───────────────────────────────────────────────────────

// groqClient, geminiClient, elevenClient and capabilities are the only
// sanctioned reads of deps.Groq / deps.Gemini / deps.Eleven / the config
// flags behind them. A key saved from the UI replaces the client pointer and
// the config field under keysMu, so any handler that read the field directly
// would race with a save.
func (s *Server) groqClient() *cloud.GroqClient {
	s.keysMu.RLock()
	defer s.keysMu.RUnlock()
	return s.deps.Groq
}

// transcribeGroqClient is the Groq client the transcription pipeline may use.
// It honours the user's switch: a saved key stays usable for autocorrect even
// when Groq is turned off for transcription.
func (s *Server) transcribeGroqClient() *cloud.GroqClient {
	s.keysMu.RLock()
	defer s.keysMu.RUnlock()
	if s.deps.Config.GroqDisabled {
		return nil
	}
	return s.deps.Groq
}

func (s *Server) geminiClient() *cloud.GeminiClient {
	s.keysMu.RLock()
	defer s.keysMu.RUnlock()
	return s.deps.Gemini
}

func (s *Server) elevenClient() *cloud.ElevenClient {
	s.keysMu.RLock()
	defer s.keysMu.RUnlock()
	return s.deps.Eleven
}

// transcribeMode reads the engine policy once per job: "accuracy" runs both
// transcribers and lets Gemini reconcile them; "fast" runs one. Any other
// value degrades to accuracy, the default.
func (s *Server) transcribeMode() string {
	s.keysMu.RLock()
	defer s.keysMu.RUnlock()
	if s.deps.Config.TranscribeMode == "fast" {
		return "fast"
	}
	return "accuracy"
}

func (s *Server) capabilities() map[string]string {
	s.keysMu.RLock()
	defer s.keysMu.RUnlock()
	return s.deps.Config.Capabilities()
}

// ── Helpers ─────────────────────────────────────────────────────────────

var startedAt = time.Now()

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()

	if err := dec.Decode(dst); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": "malformed request body: " + err.Error(),
		})
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(payload); err != nil {
		slog.Error("encode response", "err", err)
	}
}

// writeQueueError maps a submission failure onto the right status code.
// Queue-full is the backpressure signal the app uses to slow down.
func writeQueueError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, queue.ErrFull):
		w.Header().Set("Retry-After", "2")
		writeJSON(w, http.StatusTooManyRequests, map[string]string{
			"error": "daemon queue is full; retry shortly",
		})
	case errors.Is(err, queue.ErrClosed):
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{
			"error": "daemon is shutting down",
		})
	default:
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
	}
}

func firstOr(ss []string, fallback string) string {
	if len(ss) == 0 {
		return fallback
	}
	return ss[0]
}

func newID() string {
	var b [12]byte
	if _, err := rand.Read(b[:]); err != nil {
		// crypto/rand does not fail in practice; a timestamp keeps us unique
		// enough rather than panicking a worker goroutine.
		return strconv.FormatInt(time.Now().UnixNano(), 36)
	}
	return hex.EncodeToString(b[:])
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(code int) {
	r.status = code
	r.ResponseWriter.WriteHeader(code)
}
