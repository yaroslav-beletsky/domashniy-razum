package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	upstream = "http://127.0.0.1:8123"
	pushPath = "/api/station_llm/dialogue-push/v1/"
	maxBody  = 32000
	maxPEM   = 32768
)

var rejected = errors.New("configuration or certificate rejected")
var dialogueRead = regexp.MustCompile(`^/api/station_llm/dialogue/[a-zA-Z0-9_-]{1,64}/10$`)
var privateRanges = []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8"), netip.MustParsePrefix("172.16.0.0/12"), netip.MustParsePrefix("192.168.0.0/16")}

type options struct {
	IP        string `json:"lan_ip"`
	CIDR      string `json:"lan_cidr"`
	Mac       string `json:"mac_ip"`
	Port      int    `json:"https_port"`
	Provision *bool  `json:"provision_only"`
}

func decode(raw []byte, target any) error {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if d.Decode(target) != nil || d.Decode(new(any)) != io.EOF {
		return rejected
	}
	return nil
}

func addresses(o options, assigned []net.Addr) (netip.Addr, netip.Prefix, netip.Addr, error) {
	ip, e1 := netip.ParseAddr(o.IP)
	lan, e2 := netip.ParsePrefix(o.CIDR)
	mac, e3 := netip.ParseAddr(o.Mac)
	if e1 != nil || e2 != nil || e3 != nil || !ip.Is4() || !ip.IsPrivate() || !mac.Is4() || !mac.IsPrivate() ||
		!lan.Addr().Is4() || lan != lan.Masked() || !lan.Contains(ip) || !lan.Contains(mac) || ip == mac ||
		o.Port < 1024 || o.Port > 65535 || o.Port == 8123 {
		return ip, lan, mac, rejected
	}
	privateLAN := false
	for _, block := range privateRanges {
		privateLAN = privateLAN || (block.Bits() <= lan.Bits() && block.Contains(lan.Addr()))
	}
	if !privateLAN {
		return ip, lan, mac, rejected
	}
	for _, a := range assigned {
		if p, err := netip.ParsePrefix(a.String()); err == nil && p.Addr() == ip && lan.Bits() >= p.Bits() {
			return ip, lan, mac, nil
		}
	}
	return ip, lan, mac, rejected
}

func provision(input io.Reader, dir string) error {
	// Supervisor's stdin endpoint appends LF. One bounded JSON line, no echo.
	line, err := bufio.NewReaderSize(input, 2*maxPEM+1).ReadSlice('\n')
	var bundle struct {
		PEM string `json:"pem"`
	}
	if err != nil || decode(line, &bundle) != nil || !validPEM([]byte(bundle.PEM)) {
		return rejected
	}
	f, err := os.CreateTemp(dir, ".tls-*") // 0600, same volume for atomic rename
	if err != nil {
		return rejected
	}
	defer os.Remove(f.Name())
	_, writeErr := f.WriteString(bundle.PEM)
	syncErr := f.Sync()
	closeErr := f.Close()
	if writeErr != nil || syncErr != nil || closeErr != nil || os.Rename(f.Name(), filepath.Join(dir, "tls.pem")) != nil {
		return rejected
	}
	return nil
}

func validPEM(raw []byte) bool {
	if len(raw) == 0 || len(raw) > maxPEM {
		return false
	}
	_, err := tls.X509KeyPair(raw, raw)
	return err == nil
}

func loadPair(dir string) (tls.Certificate, error) {
	path := filepath.Join(dir, "tls.pem")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 || info.Size() > maxPEM {
		return tls.Certificate{}, rejected
	}
	// /data is private to the add-on; no untrusted writers may race this open.
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) > maxPEM {
		return tls.Certificate{}, rejected
	}
	return tls.X509KeyPair(raw, raw)
}

func peer(r *http.Request) netip.Addr {
	a, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil || !a.Addr().Is4() {
		return netip.Addr{}
	}
	return a.Addr()
}

func route(r *http.Request) string {
	p := r.URL.Path
	if r.URL.RawPath != "" || r.URL.EscapedPath() != p {
		return ""
	}
	switch {
	case r.Method == "POST" && p == pushPath+"challenge":
		return "challenge"
	case r.Method == "POST" && p == pushPath+"snapshot":
		return "snapshot"
	case r.Method == "GET" && (dialogueRead.MatchString(p) || p == "/station_llm/dialogue-push-v1.js"):
		return "read"
	}
	return ""
}

func deny(w http.ResponseWriter, status int) {
	// Don't reuse a connection with an unread, potentially slow request body.
	w.Header().Set("Connection", "close")
	w.WriteHeader(status)
}

func newHandler(lan netip.Prefix, mac netip.Addr, target *url.URL) http.Handler {
	dialogueSlots := make(chan struct{}, 4)
	tr := &http.Transport{
		DialContext:           (&net.Dialer{Timeout: 2 * time.Second}).DialContext,
		ResponseHeaderTimeout: 5 * time.Second, IdleConnTimeout: 60 * time.Second,
		MaxIdleConnsPerHost: 8, MaxResponseHeaderBytes: 64 << 10, DisableCompression: true,
	}
	p := &httputil.ReverseProxy{
		Transport: tr,
		ErrorLog:  log.New(io.Discard, "", 0),
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			w.WriteHeader(http.StatusBadGateway)
		},
		Rewrite: func(req *httputil.ProxyRequest) {
			req.SetURL(target)
			req.Out.Host = req.In.Host
			for k := range req.Out.Header {
				lk := strings.ToLower(k)
				if lk == "forwarded" || strings.HasPrefix(lk, "x-forwarded-") || strings.HasPrefix(lk, "x-station-dialogue-") || lk == "x-real-ip" {
					delete(req.Out.Header, k)
				}
			}
			req.Out.Header.Set("X-Forwarded-For", peer(req.In).String())
			req.Out.Header.Set("X-Forwarded-Proto", "https")
			if route(req.In) != "" {
				req.Out.Header.Set("X-Station-Dialogue-TLS", "1")
				req.Out.Header.Set("X-Station-Dialogue-Client", peer(req.In).String())
			}
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Also suppress the net/http panic logger, which can include user input.
		defer func() {
			if recover() != nil {
				panic(http.ErrAbortHandler)
			}
		}()
		client := peer(r)
		if r.TLS == nil || !lan.Contains(client) || r.URL.IsAbs() || r.Method == "CONNECT" {
			deny(w, http.StatusForbidden)
			return
		}
		kind := route(r)
		if kind == "" {
			p.ServeHTTP(w, r) // ordinary HA, including HTTP/1.1 WebSocket upgrade
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		if r.URL.RawQuery != "" || r.URL.ForceQuery || r.Header.Get("Upgrade") != "" ||
			len(r.TransferEncoding) > 0 || len(r.Header.Values("Content-Encoding")) > 0 {
			deny(w, 400)
			return
		}
		if kind != "read" && client != mac {
			deny(w, 403)
			return
		}
		if r.ContentLength < 0 || r.ContentLength > maxBody || (kind != "snapshot" && r.ContentLength != 0) ||
			(kind == "snapshot" && r.ContentLength == 0) {
			deny(w, 413)
			return
		}
		select {
		case dialogueSlots <- struct{}{}:
			defer func() { <-dialogueSlots }()
		default:
			deny(w, 429)
			return
		}
		ctl := http.NewResponseController(w)
		if ctl.SetReadDeadline(time.Now().Add(2*time.Second)) != nil || ctl.SetWriteDeadline(time.Now().Add(4*time.Second)) != nil {
			deny(w, 503)
			return
		}
		defer ctl.SetReadDeadline(time.Time{})
		defer ctl.SetWriteDeadline(time.Time{})
		r.Body = http.MaxBytesReader(w, r.Body, maxBody)
		ctx, cancel := context.WithTimeout(r.Context(), 3500*time.Millisecond)
		defer cancel()
		p.ServeHTTP(w, r.WithContext(ctx))
	})
}

func run(ctx context.Context) error {
	const dir = "/data"
	raw, err := os.ReadFile(dir + "/options.json")
	var o options
	if err != nil || decode(raw, &o) != nil || o.Provision == nil {
		return rejected
	}
	if *o.Provision {
		// Keep the container alive for Supervisor stdin; no network listener.
		log.Print("provisioning mode: HTTPS disabled; waiting for Supervisor stdin")
		go func() {
			if provision(os.Stdin, dir) == nil {
				log.Print("TLS bundle stored; restart in serving mode")
			} else {
				log.Print("TLS provisioning rejected; restart provisioning to try again")
			}
		}()
		<-ctx.Done()
		return nil
	}
	assigned, err := net.InterfaceAddrs()
	if err != nil {
		return rejected
	}
	ip, lan, mac, err := addresses(o, assigned)
	if err != nil {
		return err
	}
	pair, err := loadPair(dir)
	if err != nil {
		return rejected
	}
	target, _ := url.Parse(upstream)
	s := &http.Server{
		Handler: newHandler(lan, mac, target), ErrorLog: log.New(io.Discard, "", 0),
		ReadHeaderTimeout: 4 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 32 << 10,
		TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{pair}},
		Protocols: new(http.Protocols),
	}
	s.Protocols.SetHTTP1(true) // HTTP/1.1 only; supports ordinary HA WebSocket.
	listener, err := net.Listen("tcp4", net.JoinHostPort(ip.String(), strconv.Itoa(o.Port)))
	if err != nil {
		return rejected
	}
	go func() { <-ctx.Done(); _ = s.Close() }()
	log.Print("private IPv4 HTTPS listener started")
	if err := s.ServeTLS(listener, "", ""); err != nil && err != http.ErrServerClosed {
		return rejected
	}
	return nil
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if run(ctx) != nil {
		log.Print("startup rejected; HTTPS not available")
		os.Exit(1)
	}
}
