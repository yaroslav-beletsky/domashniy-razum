package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"testing"
	"time"
)

func TestIndependentLeasesAndEviction(t *testing.T) {
	s := &store{values: make(map[int]*lease)}
	s.mu.Lock()
	now := time.Now()
	s.put(now, 15*time.Millisecond, snapshot{Station: 1})
	s.put(now, time.Second, snapshot{Station: 2})
	s.put(now, 2*time.Second, snapshot{Station: 10})
	s.mu.Unlock()
	first := s.get(2).TTL
	deadline := time.Now().Add(time.Second)
	for {
		s.mu.Lock()
		gone := s.values[1] == nil
		s.mu.Unlock()
		if gone {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("automatic eviction did not run")
		}
		time.Sleep(time.Millisecond)
	}
	if s.get(1) != nil || s.get(10).TTL <= s.get(2).TTL || s.get(2).TTL >= first {
		t.Fatal("read must not renew TTL or expire unrelated stations")
	}
	s.seed()
	for id, max := range map[int]int64{1: 15000, 2: 20000, 10: 25000} {
		if x := s.get(id); x == nil || x.Station != id || x.TTL < 1 || x.TTL > max {
			t.Fatal("seed bounds")
		}
	}
	if s.get(3) != nil {
		t.Fatal("extra fixture")
	}
}

func TestCanaryAndCommands(t *testing.T) {
	dir := t.TempDir()
	nonce := "0123456789abcdef0123456789abcdef"
	if canary(dir, nonce) != nil || canary(dir, nonce) == nil {
		t.Fatal("canary must not overwrite")
	}
	for file, marker := range map[string]string{"server-key.pem": excludedPrefix + nonce, ".server-key-canary.tmp": excludedPrefix + nonce, "backup-control.txt": includedPrefix + nonce} {
		if b, e := os.ReadFile(dir + "/" + file); e != nil || string(b) != marker+"\n" {
			t.Fatalf("missing marker %s", file)
		}
	}
	for _, data := range []string{`{"op":"live","url":"example"}`, `{"op":"seed","server_key":"x"}`, `{"op":"seed"}{}`} {
		if _, ok := parse([]byte(data)); ok {
			t.Fatal("unsafe command accepted")
		}
	}
}

// Test-only adapter: in-process real App handler and TLS on a random loopback port.
func TestLoopbackHelper(t *testing.T) {
	if os.Getenv("FIXTURE_TEST_CHILD") != "1" {
		return
	}
	var c command
	if json.NewDecoder(os.Stdin).Decode(&c) != nil {
		t.Fatal("test provisioning")
	}
	cfg, err := tlsConfig(c.ServerCert, c.ServerKey, c.ClientCert)
	if err != nil {
		t.Fatal("test TLS configuration")
	}
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := &store{}
	s.seed()
	server := &http.Server{TLSConfig: cfg, Handler: s, ErrorLog: log.New(io.Discard, "", 0)}
	server.SetKeepAlivesEnabled(false)
	fmt.Println(l.Addr().(*net.TCPAddr).Port)
	go func() { _, _ = io.Copy(io.Discard, os.Stdin); _ = server.Close() }()
	if err := server.ServeTLS(l, "", ""); err != http.ErrServerClosed {
		t.Fatal("test listener")
	}
}
