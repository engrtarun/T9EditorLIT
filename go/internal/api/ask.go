// Package api: the command palette's "Ask Gemini" helper.
//
// The palette is the user's one-stop power surface. When no command matches
// what they typed, the first row is "Ask Gemini" -- the model answers in
// Hinglish and, when it can, returns a navigation target so the app jumps
// to the right screen instead of leaving the user to hunt for it.
package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
)

// AskRequest is what the palette sends. App is the current view (home,
// editor, browser, ...) so the answer can lean on context; it is optional.
type AskRequest struct {
	Question string `json:"question"`
	App      string `json:"app"`
}

// AskResponse is what the palette renders. Nav is one of the palette's own
// command ids (e.g. "settings", "go-home") or "none" -- the frontend runs
// that command verbatim, so we never invent navigation the app cannot do.
type AskResponse struct {
	Answer string `json:"answer"`
	Nav    string `json:"nav"`
}

const askSystemPrompt = `You are T9EditorLIT's in-app helper. T9EditorLIT is a Hindi/Hinglish video transcript editor (cut/keep transcript lines, export, browser with tabs, batch queue, settings, trash, usage/quota).

Answer helpfully and briefly (max 40 words) in Hinglish (Roman Hindi), friendly and direct.

Also choose the single best place in the app for the user to go next. Reply with ONLY a JSON object, no markdown, no code fences:
{"answer": "<hinglish answer>", "nav": "<one id from this list, or none>"}

Valid nav ids: new-project, go-home, go-cloud, go-trash, open-browser, open-editor, settings, shortcuts, browse-history, browse-downloads, motion, none.

Use "none" when the question is purely informational and no screen change helps.`

// handleAsk runs one Gemini call and returns the answer + nav target.
func (s *Server) handleAsk(w http.ResponseWriter, r *http.Request) {
	if s.geminiClient() == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{
			"error": "gemini key not set; add it in Settings",
		})
		return
	}

	var req AskRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	req.Question = strings.TrimSpace(req.Question)
	if req.Question == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": "question is required",
		})
		return
	}
	if len(req.Question) > 500 {
		req.Question = req.Question[:500]
	}

	prompt := askSystemPrompt
	if req.App != "" {
		prompt += "\n\nCURRENT SCREEN: " + req.App
	}
	prompt += "\n\nUSER QUESTION: " + req.Question

	raw, err := s.geminiClient().GenerateText(r.Context(), prompt)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{
			"error": fmt.Sprintf("gemini call failed: %v", err),
		})
		return
	}

	// Gemini sometimes wraps JSON in a code fence despite the instruction.
	// Strip it and fall back gracefully if parsing fails.
	clean := strings.TrimSpace(raw)
	if i := strings.Index(clean, "{"); i > 0 {
		clean = clean[i:]
	}
	if j := strings.LastIndex(clean, "}"); j >= 0 && j+1 < len(clean) {
		clean = clean[:j+1]
	}
	var resp AskResponse
	if err := json.Unmarshal([]byte(clean), &resp); err != nil {
		resp = AskResponse{Answer: strings.TrimSpace(raw), Nav: "none"}
	}
	if resp.Nav == "" {
		resp.Nav = "none"
	}
	writeJSON(w, http.StatusOK, resp)
}
