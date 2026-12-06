package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	peer     = "172.30.32.2"
	ip       = "192.168.88.207"
	addr     = ip + ":4120"
	origin   = "https://" + addr
	path     = "/v1/dialogue-projection"
	dataDir  = "/data"
	keyFile  = "projection-key.pem"
	lease    = 25 * time.Second
	maxAge   = 15 * time.Minute
	period   = 12 * time.Second
	deadline = 3 * time.Second
	limit    = 32000
)

var ids = [...]int{1, 2, 10}
var devices = map[int]string{1: "192.168.88.48-5555", 2: "192.168.88.79-5555", 10: "192.168.88.27-5555"}
var denied = errors.New("projection refused")

//go:embed panel.html
var page []byte

//go:embed panel.js
var script []byte

//go:embed panel.css
var css []byte

type row struct {
	Stamp int64  `json:"ts_ms"`
	Text  string `json:"text"`
}

type snapshot struct {
	Heard  []row `json:"heard"`
	Speech []row `json:"speech"`
}

func object(raw []byte, keys ...string) (map[string]json.RawMessage, error) {
	d := json.NewDecoder(bytes.NewReader(raw))
	if t, err := d.Token(); err != nil || t != json.Delim('{') {
		return nil, denied
	}
	m := make(map[string]json.RawMessage, len(keys))
	for d.More() {
		t, err := d.Token()
		k, ok := t.(string)
		if err != nil || !ok || m[k] != nil || len(m) == len(keys) {
			return nil, denied
		}
		var v json.RawMessage
		if d.Decode(&v) != nil || bytes.Equal(v, []byte("null")) {
			return nil, denied
		}
		m[k] = v
	}
	if t, err := d.Token(); err != nil || t != json.Delim('}') {
		return nil, denied
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, denied
	}
	for _, key := range keys {
		if m[key] == nil {
			return nil, denied
		}
	}
	return m, nil
}

func parse(raw []byte, id int, sent, now time.Time) (snapshot, error) {
	var s snapshot
	if !utf8.Valid(raw) || now.UnixMilli() < sent.UnixMilli() {
		return s, denied
	}
	m, err := object(raw, "station_id", "device", "captured_ms", "heard", "speech")
	if err != nil {
		return s, err
	}
	var station int
	var device string
	var captured int64
	if json.Unmarshal(m["station_id"], &station) != nil || station != id ||
		json.Unmarshal(m["device"], &device) != nil || device != devices[id] ||
		json.Unmarshal(m["captured_ms"], &captured) != nil || captured < sent.UnixMilli()-2000 ||
		captured < now.UnixMilli()-5000 || captured > now.UnixMilli()+2000 {
		return s, denied
	}
	for _, field := range []struct {
		name string
		cap  int
		out  *[]row
	}{{"heard", 300, &s.Heard}, {"speech", 1000, &s.Speech}} {
		var rows []json.RawMessage
		if json.Unmarshal(m[field.name], &rows) != nil || len(rows) > 5 {
			return snapshot{}, denied
		}
		*field.out = make([]row, 0, len(rows))
		for _, raw := range rows {
			v, err := object(raw, "ts_ms", "text")
			if err != nil {
				return snapshot{}, denied
			}
			var r row
			if json.Unmarshal(v["ts_ms"], &r.Stamp) != nil || r.Stamp <= 0 || r.Stamp > captured ||
				r.Stamp < captured-maxAge.Milliseconds() || json.Unmarshal(v["text"], &r.Text) != nil ||
				strings.TrimSpace(r.Text) == "" || utf8.RuneCountInString(r.Text) > field.cap ||
				strings.ContainsFunc(r.Text, func(c rune) bool {
					return c == utf8.RuneError || unicode.Is(unicode.Cc, c) || unicode.Is(unicode.Cf, c)
				}) {
				return snapshot{}, denied
			}
			*field.out = append(*field.out, r)
		}
	}
	return s, nil
}

func readFile(dir *os.Root, name string, max int64, private bool) ([]byte, error) {
	before, err := dir.Lstat(name)
	if err != nil || !before.Mode().IsRegular() {
		return nil, denied
	}
	f, err := dir.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, denied
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !os.SameFile(before, st) || !st.Mode().IsRegular() || st.Size() < 1 || st.Size() > max || st.Mode().Perm()&022 != 0 {
		return nil, denied
	}
	sys, ok := st.Sys().(*syscall.Stat_t)
	if !ok || int(sys.Uid) != os.Geteuid() || (private && (int(sys.Gid) != os.Getegid() || st.Mode() != 0400 || sys.Nlink != 1)) {
		return nil, denied
	}
	b, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil || int64(len(b)) != st.Size() {
		return nil, denied
	}
	return b, nil
}

func loadKey(dir *os.Root) (ed25519.PrivateKey, error) {
	key, err := readFile(dir, keyFile, 1024, true)
	if err != nil {
		return nil, denied
	}
	defer clear(key)
	b, rest := pem.Decode(key)
	if b == nil || b.Type != "PRIVATE KEY" || !bytes.HasPrefix(key, []byte("-----BEGIN PRIVATE KEY-----")) || len(bytes.TrimSpace(rest)) != 0 {
		return nil, denied
	}
	parsed, err := x509.ParsePKCS8PrivateKey(b.Bytes)
	clear(b.Bytes)
	k, ok := parsed.(ed25519.PrivateKey)
	if err != nil || !ok {
		return nil, denied
	}
	return k, nil
}

func parseCA(ca []byte) (*tls.Config, *x509.Certificate, error) {
	b, rest := pem.Decode(ca)
	if len(ca) > 16384 || b == nil || b.Type != "CERTIFICATE" || !bytes.HasPrefix(ca, []byte("-----BEGIN CERTIFICATE-----")) || len(bytes.TrimSpace(rest)) != 0 {
		return nil, nil, denied
	}
	cert, err := x509.ParseCertificate(b.Bytes)
	if err != nil || !cert.IsCA || !cert.BasicConstraintsValid {
		return nil, nil, denied
	}
	roots := x509.NewCertPool()
	roots.AddCert(cert)
	return &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12, ServerName: ip}, cert, nil
}

func tlsProbe(ctx context.Context, conf *tls.Config, target string) error {
	d := net.Dialer{Timeout: deadline}
	ctx, cancel := context.WithTimeout(ctx, deadline)
	defer cancel()
	c, err := d.DialContext(ctx, "tcp4", target)
	if err != nil {
		return denied
	}
	defer c.Close()
	return tls.Client(c, conf).HandshakeContext(ctx)
}

func client(conf *tls.Config) *http.Client {
	dial := &net.Dialer{Timeout: deadline}
	return &http.Client{Timeout: deadline, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{TLSClientConfig: conf, TLSHandshakeTimeout: deadline,
			DisableKeepAlives: true, DisableCompression: true, MaxResponseHeaderBytes: 8192,
			DialContext: func(ctx context.Context, network, requested string) (net.Conn, error) {
				if network != "tcp" || requested != addr {
					return nil, denied
				}
				return dial.DialContext(ctx, "tcp4", addr)
			}},
	}
}

type fetcher func(context.Context, int) (snapshot, error)

func projection(c *http.Client, key ed25519.PrivateKey) fetcher {
	return func(ctx context.Context, id int) (snapshot, error) {
		device, ok := devices[id]
		if !ok {
			return snapshot{}, denied
		}
		sent := time.Now()
		stamp := fmt.Sprint(sent.UnixMilli())
		var random [32]byte
		if _, err := rand.Read(random[:]); err != nil {
			return snapshot{}, denied
		}
		nonce := hex.EncodeToString(random[:])
		message := fmt.Sprintf("station-llm-projection-v2\n%s\nPOST\n%s\n%s\n%s\n%d\n%s\n", origin, path, stamp, nonce, id, device)
		r, err := http.NewRequestWithContext(ctx, "POST", origin+path, nil)
		if err != nil {
			return snapshot{}, denied
		}
		r.Header.Set("X-Projection-Time", stamp)
		r.Header.Set("X-Projection-Nonce", nonce)
		r.Header.Set("X-Projection-Signature", hex.EncodeToString(ed25519.Sign(key, []byte(message))))
		r.Header.Set("X-Dialogue-Station", fmt.Sprint(id))
		res, err := c.Do(r) // net/http adds Content-Length: 0 for this POST.
		if err != nil {
			return snapshot{}, denied
		}
		defer res.Body.Close()
		ct := res.Header.Values("Content-Type")
		if res.StatusCode != 200 || len(ct) != 1 || ct[0] != "application/json" || res.ContentLength < 1 ||
			res.ContentLength > limit || len(res.TransferEncoding) != 0 || len(res.Header.Values("Content-Encoding")) != 0 {
			return snapshot{}, denied
		}
		raw, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
		if err != nil || int64(len(raw)) != res.ContentLength {
			return snapshot{}, denied
		}
		return parse(raw, id, sent, time.Now())
	}
}

type entry struct {
	snapshot
	until time.Time
}
type store struct {
	mu    sync.Mutex
	items map[int]entry
}
type view struct {
	ID  int   `json:"station_id"`
	TTL int64 `json:"ttl_ms"`
	*snapshot
}

func (s *store) put(id int, next *snapshot, now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if next == nil {
		delete(s.items, id)
		return
	}
	s.items[id] = entry{*next, now.Add(lease)}
}

func fresh(rows []row, now time.Time) []row {
	out := make([]row, 0, len(rows))
	for _, r := range rows {
		if r.Stamp > now.Add(-maxAge).UnixMilli() {
			out = append(out, r)
		}
	}
	return out
}

func (s *store) views(now time.Time) []view {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]view, 0, len(ids))
	for _, id := range ids {
		v := view{ID: id}
		if e, ok := s.items[id]; ok && now.Before(e.until) {
			v.TTL = e.until.Sub(now).Milliseconds()
			// Also bound browser display by the earliest included row's 15-min deadline.
			v.snapshot = &snapshot{fresh(e.Heard, now), fresh(e.Speech, now)}
			for _, rows := range [][]row{v.Heard, v.Speech} {
				for _, r := range rows {
					v.TTL = min(v.TTL, r.Stamp+maxAge.Milliseconds()-now.UnixMilli())
				}
			}
		} else {
			delete(s.items, id)
		}
		out = append(out, v)
	}
	return out
}

func (s *store) prune(ctx context.Context) {
	t := time.NewTicker(250 * time.Millisecond)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.mu.Lock()
			now := time.Now()
			for id, e := range s.items {
				if !now.Before(e.until) {
					delete(s.items, id)
				}
			}
			s.mu.Unlock()
		}
	}
}

func worker(ctx context.Context, f fetcher, s *store) {
	cycle := time.NewTicker(period)
	defer cycle.Stop()
	for {
		for _, id := range ids {
			if ctx.Err() != nil {
				return
			}
			next, err := f(ctx, id)
			if err != nil {
				s.put(id, nil, time.Now())
			} else {
				s.put(id, &next, time.Now())
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-cycle.C:
		}
	}
}

func (s *store) handler(p *provision) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store, private")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'")
		host, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil || host != peer || !isAdmin(r) {
			w.WriteHeader(403)
			return
		}
		if r.ContentLength != 0 || len(r.TransferEncoding) != 0 || len(r.Header.Values("Upgrade")) != 0 {
			w.WriteHeader(405)
			return
		}
		if p != nil && (r.RequestURI == "/provision" || r.Method == "POST" && strings.HasPrefix(r.RequestURI, "/provision/")) {
			p.serve(w, r)
			return
		}
		if r.Method != "GET" {
			w.WriteHeader(405)
			return
		}
		var body []byte
		switch r.RequestURI {
		case "/":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			body = page
		case "/panel.js":
			w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
			body = script
		case "/panel.css":
			w.Header().Set("Content-Type", "text/css; charset=utf-8")
			body = css
		case "/snapshot":
			w.Header().Set("Content-Type", "application/json")
			body, _ = json.Marshal(s.views(time.Now()))
		default:
			w.WriteHeader(404)
			return
		}
		w.Header().Set("Content-Length", fmt.Sprint(len(body)))
		_, _ = w.Write(body)
	}
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	l, err := net.Listen("tcp4", "0.0.0.0:8099")
	if err != nil {
		log.Print("dialogue: listener failed")
		os.Exit(1)
	}
	s := &store{items: make(map[int]entry)}
	go s.prune(ctx)
	p := newProvision(ctx, dataDir, s)
	log.Print("dialogue: locked; live requires explicit enable")
	server := &http.Server{Handler: s.handler(p), ReadHeaderTimeout: time.Second,
		ReadTimeout: 2 * time.Second, WriteTimeout: 5 * time.Second, MaxHeaderBytes: 8192,
		ErrorLog: log.New(io.Discard, "", 0)}
	server.SetKeepAlivesEnabled(false)
	go func() { <-ctx.Done(); _ = server.Close() }()
	err = server.Serve(l)
	stop()
	p.close()
	if err != nil && err != http.ErrServerClosed {
		log.Print("dialogue: listener failed")
		os.Exit(1)
	}
}
