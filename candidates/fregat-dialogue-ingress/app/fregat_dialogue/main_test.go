package main

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestWireWithAdapter(t *testing.T) {
	// This is the existing 0.4.0 handler with synthetic inventory/audit; no installed adapter or HA.
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	file := func(name string) string { return filepath.Join(dir, name) }
	cmd := exec.CommandContext(ctx, "openssl", "req", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "1", "-subj", "/CN=fixture",
		"-addext", "subjectAltName=IP:192.168.88.207", "-addext", "basicConstraints=critical,CA:TRUE", "-keyout", file("tls"), "-out", file("adapter-ca.pem"))
	if b, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("openssl: %v %s", err, b)
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	spki, _ := x509.MarshalPKIXPublicKey(pub)
	pkcs, _ := x509.MarshalPKCS8PrivateKey(priv)
	if err := os.WriteFile(file("public"), pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: spki}), 0600); err != nil {
		t.Fatal(err)
	}
	root, err := privateDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if _, err := loadKey(root); err == nil {
		t.Fatal("missing key did not lock worker")
	}
	if err := os.WriteFile(file(keyFile), pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs}), 0400); err != nil {
		t.Fatal(err)
	}
	key, err := loadKey(root)
	if err != nil {
		t.Fatal(err)
	}
	ca, err := os.ReadFile(file("adapter-ca.pem"))
	if err != nil {
		t.Fatal(err)
	}
	conf, _, err := parseCA(ca)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(file(keyFile), file("target")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("target", file(keyFile)); err != nil {
		t.Fatal(err)
	}
	if _, err := loadKey(root); err == nil {
		t.Fatal("symlink accepted")
	}

	cmd = exec.CommandContext(ctx, "node", "../../tests/projection-fixture.mjs", file("adapter-ca.pem"), file("tls"), file("public"))
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	line := bufio.NewScanner(out)
	if !line.Scan() {
		t.Fatal("fixture did not bind")
	}
	target := net.JoinHostPort("127.0.0.1", line.Text())
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	c := client(conf)
	tpt := c.Transport.(*http.Transport)
	if _, err := tpt.DialContext(ctx, "tcp", target); err == nil {
		t.Fatal("unexpected destination accepted")
	}
	tpt.DialContext = func(ctx context.Context, network, requested string) (net.Conn, error) {
		if requested != addr {
			return nil, denied
		}
		return (&net.Dialer{}).DialContext(ctx, "tcp4", target)
	}
	f := projection(c, key)
	for _, id := range ids {
		s, err := f(ctx, id)
		if err != nil || len(s.Heard) != 1 || len(s.Speech) != 1 || s.Heard[0].Text != fmt.Sprintf("voice.asr %d", id) || s.Speech[0].Text != fmt.Sprintf("voice.final %d", id) {
			t.Fatalf("station %d failed: %v", id, err)
		}
	}
	if _, err := f(ctx, 3); err == nil {
		t.Fatal("unknown station accepted")
	}
	_, wrong, _ := ed25519.GenerateKey(rand.Reader)
	if _, err := projection(c, wrong)(ctx, 1); err == nil {
		t.Fatal("wrong key accepted")
	}
	for _, bad := range []func(*tls.Config){
		func(c *tls.Config) { c.ServerName = "127.0.0.1" },
		func(c *tls.Config) { c.RootCAs = x509.NewCertPool() },
	} {
		cfg := conf.Clone()
		bad(cfg)
		c := client(cfg)
		c.Transport.(*http.Transport).DialContext = tpt.DialContext
		if _, err := projection(c, key)(ctx, 1); err == nil {
			t.Fatal("TLS accepted wrong IP SAN or CA")
		}
	}
}

func TestIngressAndTTL(t *testing.T) {
	s := &store{items: map[int]entry{}}
	now := time.Now()
	s.put(1, &snapshot{Heard: []row{{now.UnixMilli(), "safe"}}, Speech: []row{}}, now)
	for _, tc := range []struct {
		peer, method, uri, upgrade string
		status                     int
	}{
		{peer, "GET", "/snapshot", "", 200}, {"172.30.32.3", "GET", "/snapshot", "", 403},
		{"::ffff:172.30.32.2", "GET", "/snapshot", "", 403}, {peer, "GET", "/snapshot?x=1", "", 404},
		{peer, "GET", "/snapshot", "websocket", 405}, {peer, "POST", "/snapshot", "", 405},
		{peer, "GET", "/", "", 200}, {peer, "GET", "/panel.js", "", 200}, {peer, "GET", "/panel.css", "", 200},
	} {
		r := httptest.NewRequest(tc.method, tc.uri, nil)
		r.RemoteAddr = net.JoinHostPort(tc.peer, "1234")
		r.Header.Set("X-Forwarded-For", peer)
		r.Header.Set("X-Remote-User-Id", strings.Repeat("a", 32))
		r.Header.Set("X-Remote-User-Groups", "system-admin")
		if tc.upgrade != "" {
			r.Header.Set("Upgrade", tc.upgrade)
		}
		w := httptest.NewRecorder()
		s.handler(nil)(w, r)
		if w.Code != tc.status || w.Header().Get("Cache-Control") != "no-store, private" {
			t.Fatalf("%+v: %d", tc, w.Code)
		}
		if strings.Contains(w.Body.String(), `"text":"safe"`) != (tc.uri == "/snapshot" && tc.status == http.StatusOK) {
			t.Fatalf("bad text boundary %+v", tc)
		}
	}
	if v := s.views(now.Add(lease)); v[0].TTL != 0 || v[0].snapshot != nil {
		t.Fatal("expired RAM view disclosed")
	}
}

func TestSchema(t *testing.T) {
	now := time.Now()
	good := fmt.Sprintf(`{"station_id":1,"device":"%s","captured_ms":%d,"heard":[],"speech":[]}`, devices[1], now.UnixMilli())
	if _, err := parse([]byte(good), 1, now, now); err != nil {
		t.Fatal(err)
	}
	for _, b := range []string{
		strings.Replace(good, ".48-5555", ".79-5555", 1), strings.Replace(good, `"station_id":1`, `"station_id":1,"station_id":1`, 1),
		strings.Replace(good, `"heard":[]`, `"heard":null`, 1), strings.Replace(good, `"heard":[]`, `"heard":[{"ts_ms":0,"text":"bad"}]`, 1), good + `{}`,
	} {
		if _, err := parse([]byte(b), 1, now, now); err == nil {
			t.Fatal("invalid snapshot accepted")
		}
	}
}
