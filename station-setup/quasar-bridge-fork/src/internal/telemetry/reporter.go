// Package telemetry reports failures to the local agent gateway, never to MAX directly.
package telemetry

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

type Event struct {
	ID         string `json:"id"`
	TS         string `json:"ts"`
	Type       string `json:"type"`
	ErrorClass string `json:"error_class,omitempty"`
	Details    string `json:"details,omitempty"`
	ReqID      string `json:"req_id,omitempty"`
	UserText   string `json:"user_text,omitempty"`
	Buffered   bool   `json:"buffered,omitempty"`
}

var queue = make(chan Event, 50)
var once sync.Once

func Endpoint(base string) string {
	u, err := url.Parse(strings.TrimRight(base, "/"))
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return ""
	}
	u.RawQuery = ""
	u.Fragment = ""
	if !strings.HasSuffix(u.Path, "/v1") {
		u.Path = strings.TrimRight(u.Path, "/") + "/v1"
	}
	u.Path += "/station-events"
	return u.String()
}
func Report(kind, class, details, reqID, userText string) {
	base, key := os.Getenv("QUASAR_LLM_BASE_URL"), os.Getenv("QUASAR_LLM_API_KEY")
	if Endpoint(base) == "" || !strings.HasPrefix(key, "sk-station-") {
		return
	}
	once.Do(func() { go worker() })
	id := make([]byte, 16)
	if _, err := rand.Read(id); err != nil {
		return
	}
	// Redact known credentials before queueing, and bound memory retained during outages.
	for _, pair := range os.Environ() {
		k, v, ok := strings.Cut(pair, "=")
		if ok && len(v) >= 8 && (strings.Contains(k, "TOKEN") || strings.Contains(k, "KEY") || strings.Contains(k, "SECRET") || strings.Contains(k, "PASS")) {
			details = strings.ReplaceAll(details, v, "[REDACTED]")
			userText = strings.ReplaceAll(userText, v, "[REDACTED]")
		}
	}
	if len(details) > 4000 {
		details = details[:4000]
	}
	if len(userText) > 2000 {
		userText = userText[:2000]
	}
	ev := Event{ID: hex.EncodeToString(id), TS: time.Now().UTC().Format(time.RFC3339), Type: kind, ErrorClass: class, Details: details, ReqID: reqID, UserText: userText}
	select {
	case queue <- ev:
	default:
	}
}
func worker() {
	client := &http.Client{Timeout: 3 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	for ev := range queue {
		backoff := 5 * time.Second
		for {
			data, _ := json.Marshal(map[string]any{"events": []Event{ev}})
			req, err := http.NewRequest(http.MethodPost, Endpoint(os.Getenv("QUASAR_LLM_BASE_URL")), bytes.NewReader(data))
			if err != nil {
				break
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+os.Getenv("QUASAR_LLM_API_KEY"))
			res, err := client.Do(req)
			status := 0
			if err == nil {
				status = res.StatusCode
				_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
				res.Body.Close()
			}
			if err == nil && status >= 200 && status < 300 {
				break
			}
			if err == nil && status >= 400 && status < 500 && status != 429 {
				break
			}
			ev.Buffered = true
			time.Sleep(backoff)
			backoff *= 2
			if backoff > 60*time.Second {
				backoff = 60 * time.Second
			}
		}
	}
}
