package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func fixtureCA(t *testing.T, dir string) tls.Certificate {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IPAddresses: []net.IP{net.ParseIP(ip)}, IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, pub, priv)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(map[string]string{"adapter_ca_pem_b64": base64.StdEncoding.EncodeToString(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})),
		"adapter_ca_sha256": fmt.Sprintf("%x", sha256.Sum256(der))})
	if err := os.WriteFile(filepath.Join(dir, "options.json"), b, 0600); err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: priv}
}

func TestTLSOnlyOnWire(t *testing.T) {
	dir := t.TempDir()
	cert := fixtureCA(t, dir)
	root, err := privateDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	conf, err := optionCA(root)
	if err != nil {
		t.Fatal(err)
	}
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	checks := make(chan error, 1)
	go func() {
		c, err := l.Accept()
		if err != nil {
			checks <- err
			return
		}
		defer c.Close()
		_ = c.SetDeadline(time.Now().Add(3 * time.Second))
		s := tls.Server(c, &tls.Config{Certificates: []tls.Certificate{cert}})
		if err := s.Handshake(); err != nil {
			checks <- err
			return
		}
		var b [1]byte
		if n, err := s.Read(b[:]); n != 0 || err != io.EOF {
			checks <- fmt.Errorf("unexpected application data/read: %d %v", n, err)
			return
		}
		checks <- nil
	}()
	if err := tlsProbe(context.Background(), conf, l.Addr().String()); err != nil {
		t.Fatal(err)
	}
	if err := <-checks; err != nil {
		t.Fatal(err)
	}
	for _, edit := range []func(*tls.Config){func(c *tls.Config) { c.ServerName = "127.0.0.1" }, func(c *tls.Config) { c.RootCAs = x509.NewCertPool() }} {
		bad := conf.Clone()
		edit(bad)
		go func() {
			c, err := l.Accept()
			if err == nil {
				defer c.Close()
				_ = tls.Server(c, &tls.Config{Certificates: []tls.Certificate{cert}}).Handshake()
			}
		}()
		if tlsProbe(context.Background(), bad, l.Addr().String()) == nil {
			t.Fatal("accepted wrong CA or IP SAN")
		}
	}
}

func TestOptionsRejectWrongFingerprint(t *testing.T) {
	dir := t.TempDir()
	fixtureCA(t, dir)
	path := filepath.Join(dir, "options.json")
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var o map[string]string
	if err := json.Unmarshal(b, &o); err != nil {
		t.Fatal(err)
	}
	o["adapter_ca_sha256"] = strings.Repeat("0", 64)
	b, err = json.Marshal(o)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, b, 0600); err != nil {
		t.Fatal(err)
	}
	root, err := privateDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if _, err := optionCA(root); err == nil {
		t.Fatal("wrong fingerprint accepted")
	}
}

func TestProvisionLifecycle(t *testing.T) {
	dir := t.TempDir()
	fixtureCA(t, dir)
	s := &store{items: map[int]entry{}}
	var p *provision
	var stop context.CancelFunc
	var calls atomic.Int32
	started := make(chan struct{}, 1)
	start := func() {
		var ctx context.Context
		ctx, stop = context.WithCancel(context.Background())
		p = newProvision(ctx, dir, s)
		p.probe = func(_ context.Context, _ *tls.Config, target string) error {
			if target != addr {
				return denied
			}
			return nil
		}
		p.project = func(_ *http.Client, _ ed25519.PrivateKey) fetcher {
			return func(_ context.Context, _ int) (snapshot, error) {
				if calls.Add(1) == 1 {
					started <- struct{}{}
				}
				return snapshot{}, denied
			}
		}
	}
	closeApp := func() { stop(); p.close() }
	start()
	defer closeApp()
	request := func(method, path, token string, change func(*http.Request), want int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, path, nil)
		r.RemoteAddr = peer + ":1337"
		r.Header.Set("Origin", haOrigin)
		r.Header.Set("X-Remote-User-Id", strings.Repeat("a", 32))
		r.Header.Set("X-Remote-User-Groups", "system-read-only,system-admin")
		r.AddCookie(&http.Cookie{Name: "ingress_session", Value: strings.Repeat("b", 128)})
		r.Header.Set(csrfHeader, token)
		if change != nil {
			change(r)
		}
		w := httptest.NewRecorder()
		s.handler(p)(w, r)
		if w.Code != want {
			t.Fatalf("%s %s: %d want %d", method, path, w.Code, want)
		}
		if strings.Contains(w.Body.String(), "PRIVATE KEY") {
			t.Fatal("private data in HTTP")
		}
		return w
	}
	get := func(w *httptest.ResponseRecorder) provisionView {
		var v provisionView
		if err := json.Unmarshal(w.Body.Bytes(), &v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	view := func() provisionView { return get(request("GET", "/provision", "", nil, 200)) }
	post := func(action string, want int) *httptest.ResponseRecorder {
		return request("POST", "/provision/"+action, view().CSRF, nil, want)
	}
	for _, change := range []func(*http.Request){
		func(r *http.Request) { r.RemoteAddr = "172.30.32.3:1234"; r.Header.Set("X-Forwarded-For", peer) },
		func(r *http.Request) { r.Header.Set("X-Remote-User-Groups", "system-users") },
		func(r *http.Request) { r.Header.Add("X-Remote-User-Groups", "system-admin") },
		func(r *http.Request) { r.Header.Del("X-Remote-User-Id") },
	} {
		request("GET", "/snapshot", "", change, 403)
	}
	token := view().CSRF
	for _, change := range []func(*http.Request){
		func(r *http.Request) { r.Header.Del("Origin") },
		func(r *http.Request) { r.Header.Set("Origin", haOrigin+".invalid") },
		func(r *http.Request) { r.Header.Add("Origin", haOrigin) },
		func(r *http.Request) { r.Header.Del("Cookie") },
		func(r *http.Request) {
			r.AddCookie(&http.Cookie{Name: "ingress_session", Value: strings.Repeat("b", 128)})
		},
		func(r *http.Request) { r.Header.Set("Cookie", "ingress_session="+strings.Repeat("c", 128)) },
		func(r *http.Request) { r.Header.Set("X-Remote-User-Id", strings.Repeat("c", 32)) },
		func(r *http.Request) { r.Header.Del(csrfHeader) },
	} {
		request("POST", "/provision/canary", token, change, 403)
	}
	post("generate", 409)
	post("enable-live", 409)
	v := view()
	if !v.CA || v.State != "initial" {
		t.Fatalf("unexpected initial state: %s", v.State)
	}
	staged := get(request("POST", "/provision/canary", v.CSRF, nil, 200))
	if staged.State != "canary" || len(staged.Control) != 64 || staged.Public != "" {
		t.Fatal("canary state")
	}
	request("POST", "/provision/canary", v.CSRF, nil, 403)
	post("confirm-backup", 409)
	post("tls", 409)
	closeApp()
	// Simulate data restored without excluded path; separate tar test checks the filter.
	if err := os.Remove(filepath.Join(dir, keyFile)); err != nil {
		t.Fatal(err)
	}
	start()
	request("POST", "/provision/confirm-backup", staged.CSRF, nil, 403)
	if v := view(); v.State != "restored" || v.Control != staged.Control || v.Gate || v.TLS {
		t.Fatal("restore did not start locked")
	}
	post("generate", 409)
	post("confirm-backup", 200)
	post("generate", 409)
	post("tls", 200)
	v = get(post("generate", 200))
	pub, err := hex.DecodeString(v.Public)
	if v.State != "key" || err != nil || len(pub) != 32 || v.Fingerprint != fmt.Sprintf("%x", sha256.Sum256(pub)) {
		t.Fatal("public output")
	}
	post("generate", 409)
	if calls.Load() != 0 || p.done != nil {
		t.Fatal("generation started live")
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 3 {
		t.Fatal("unexpected alternate/temp path")
	}
	closeApp()
	start()
	post("enable-live", 409)
	post("tls", 200)
	if v := get(post("enable-live", 200)); v.State != "live" {
		t.Fatal("live not enabled")
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("synthetic worker did not run")
	}
	post("enable-live", 409)
	closeApp()
	start()
	if v := view(); v.State != "key" || v.TLS || v.Gate || p.done != nil {
		t.Fatal("restart did not lock")
	}
}
