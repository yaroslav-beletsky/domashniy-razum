package main

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestBindConfiguration(t *testing.T) {
	o := options{IP: "192.168.88.2", CIDR: "192.168.88.0/24", Mac: "192.168.88.207", Port: 8443}
	assigned := []net.Addr{&net.IPNet{IP: net.IPv4(192, 168, 88, 2), Mask: net.CIDRMask(24, 32)}}
	if _, _, _, err := addresses(o, assigned); err != nil {
		t.Fatal("valid configuration rejected")
	}
	for _, change := range []func(*options){func(x *options) { x.IP = "0.0.0.0" }, func(x *options) { x.IP = "::1" },
		func(x *options) { x.IP = "192.168.88.3" }, func(x *options) { x.Port = 8123 }, func(x *options) { x.CIDR = "192.168.0.0/16" },
		func(x *options) { x.CIDR = "0.0.0.0/0" }, func(x *options) { x.Mac = x.IP }} {
		bad := o
		change(&bad)
		if _, _, _, err := addresses(bad, assigned); err == nil {
			t.Fatal("invalid bind configuration accepted")
		}
	}
	if upstream != "http://127.0.0.1:8123" {
		t.Fatal("production upstream is not fixed loopback")
	}
}

func TestProvisionPrivateAtomicBundle(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), DNSNames: []string{"fixture.invalid"}}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	encodedKey, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	bundle := append(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: encodedKey})...)
	message, _ := json.Marshal(map[string]string{"pem": string(bundle)})
	dir := t.TempDir()
	if err := provision(strings.NewReader(string(message)+"\n"), dir); err != nil {
		t.Fatal("valid TLS bundle rejected")
	}
	for _, invalid := range []string{"{\"pem\":\"invalid\"}\n", strings.Repeat("x", maxPEM*2+2) + "\n"} {
		if provision(strings.NewReader(invalid), dir) == nil {
			t.Fatal("invalid provisioning accepted")
		}
		if _, err := loadPair(dir); err != nil {
			t.Fatal("failed provisioning replaced existing pair")
		}
	}
	path := filepath.Join(dir, "tls.pem")
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := loadPair(dir); err == nil {
		t.Fatal("world-readable key accepted")
	}
}

func TestHTTPSProxyAndWebSocket(t *testing.T) {
	type observed struct {
		Headers http.Header
		Path    string
		Length  int64
		Body    string
	}
	hits := make(chan observed, 20)
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/websocket" {
			conn, rw, err := http.NewResponseController(w).Hijack()
			if err != nil {
				t.Error("hijack failed")
				return
			}
			defer conn.Close()
			_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n\x81\x02ok")
			_ = rw.Flush()
			return
		}
		body, _ := io.ReadAll(r.Body)
		hits <- observed{r.Header.Clone(), r.URL.Path, r.ContentLength, string(body)}
		w.WriteHeader(204)
	}))
	defer core.Close()
	target, _ := url.Parse(core.URL)
	lan := netip.MustParsePrefix("127.0.0.0/24") // synthetic transport peers only
	proxy := httptest.NewTLSServer(newHandler(lan, netip.MustParseAddr("127.0.0.1"), target))
	defer proxy.Close()
	client := proxy.Client() // trusts only the httptest TLS cert
	client.Timeout = 3 * time.Second
	do := func(method, path, body string, inject func(*http.Request), want int) {
		t.Helper()
		r, _ := http.NewRequest(method, proxy.URL+path, strings.NewReader(body))
		r.Header.Set("Forwarded", "for=192.0.2.1")
		r.Header.Set("X-Forwarded-For", "192.0.2.1")
		r.Header.Set("X-Forwarded-Proto", "http")
		r.Header.Set("X-Forwarded-Host", "bad.invalid")
		r.Header.Set("X-Station-Dialogue-TLS", "fake")
		r.Header.Set("X-Station-Dialogue-Client", "192.0.2.1")
		r.Header.Set("X-Station-Dialogue-Extra", "fake")
		if inject != nil {
			inject(r)
		}
		res, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != want {
			t.Fatalf("status %d, want %d", res.StatusCode, want)
		}
	}
	next := func() observed {
		t.Helper()
		select {
		case h := <-hits:
			return h
		case <-time.After(time.Second):
			t.Fatal("upstream not reached")
			return observed{}
		}
	}
	for _, path := range []string{pushPath + "challenge", pushPath + "snapshot", "/api/station_llm/dialogue/fixture/10", "/station_llm/dialogue-push-v1.js", "/ordinary", "/api/station_llm/dialogue/fixture/10/"} {
		method, body := "GET", ""
		if strings.HasPrefix(path, pushPath) {
			method = "POST"
		}
		if path == pushPath+"snapshot" {
			body = `{"fixture":true}`
		}
		do(method, path, body, func(r *http.Request) {
			r.Header.Set("Authorization", "Bearer synthetic")
			r.Header.Set("X-Dialogue-Signature", "synthetic-signature")
		}, 204)
		h := next()
		if h.Length != int64(len(body)) || h.Body != body || h.Headers.Get("Authorization") != "Bearer synthetic" || h.Headers.Get("X-Dialogue-Signature") != "synthetic-signature" {
			t.Fatal("upstream payload changed")
		}
		if path == pushPath+"challenge" && h.Headers.Get("Content-Length") != "0" {
			t.Fatal("Core requires an explicit zero Content-Length")
		}
		if h.Headers.Get("X-Forwarded-For") != "127.0.0.1" || h.Headers.Get("X-Forwarded-Proto") != "https" || h.Headers.Get("Forwarded") != "" || h.Headers.Get("X-Forwarded-Host") != "" || h.Headers.Get("X-Station-Dialogue-Extra") != "" {
			t.Fatal("untrusted proxy headers forwarded")
		}
		marked := path != "/ordinary" && !strings.HasSuffix(path, "/")
		if marked != (h.Headers.Get("X-Station-Dialogue-TLS") == "1" && h.Headers.Get("X-Station-Dialogue-Client") == "127.0.0.1") {
			t.Fatal("invalid route marker")
		}
	}
	do("POST", pushPath+"snapshot", strings.Repeat("x", maxBody+1), nil, 413)
	do("POST", pushPath+"snapshot", "x", func(r *http.Request) { r.TransferEncoding = []string{"chunked"} }, 400)
	do("POST", pushPath+"challenge?fixture", "", nil, 400)
	if len(hits) != 0 {
		t.Fatal("invalid requests reached upstream")
	}

	u, _ := url.Parse(proxy.URL)
	dialer := &tls.Dialer{Config: client.Transport.(*http.Transport).TLSClientConfig}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	conn, err := dialer.DialContext(ctx, "tcp4", u.Host)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	_, _ = io.WriteString(conn, "GET /api/websocket HTTP/1.1\r\nHost: "+u.Host+"\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n")
	rd := bufio.NewReader(conn)
	res, err := http.ReadResponse(rd, nil)
	if err != nil || res.StatusCode != 101 {
		t.Fatal("WebSocket upgrade failed")
	}
	frame := make([]byte, 4)
	if _, err := io.ReadFull(rd, frame); err != nil || string(frame) != "\x81\x02ok" {
		t.Fatal("WebSocket frame not relayed")
	}
}

func TestProxyRejectsOutsideLANAndForgedSource(t *testing.T) {
	target, _ := url.Parse(upstream)
	handler := newHandler(netip.MustParsePrefix("192.168.88.0/24"), netip.MustParseAddr("192.168.88.207"), target)
	for _, test := range []struct{ url, peer string }{
		{"https://fixture/", "203.0.113.1:1234"}, {"https://fixture/", "[::1]:1234"},
		{"http://fixture/", "192.168.88.207:1234"}, {"https://fixture" + pushPath + "challenge", "192.168.88.11:1234"},
	} {
		r := httptest.NewRequest("POST", test.url, nil)
		r.RemoteAddr = test.peer
		r.Header.Set("X-Forwarded-For", "192.168.88.207")
		r.Header.Set("X-Station-Dialogue-Client", "192.168.88.207")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != 403 {
			t.Fatal("untrusted peer or protocol accepted")
		}
	}
}
