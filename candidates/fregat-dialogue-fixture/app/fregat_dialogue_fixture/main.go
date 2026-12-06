package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"runtime/debug"
	"sync"
	"syscall"
	"time"
)

const (
	serverName     = "local-fregat-dialogue-fixture.local.hass.io"
	port           = "9443"
	excludedPrefix = "FREGAT-APP-EXCLUDED-CANARY-v1-"
	includedPrefix = "FREGAT-APP-INCLUDED-CONTROL-v1-"
)

var bridge = netip.MustParsePrefix("172.30.32.0/23")
var appIPs = netip.MustParsePrefix("172.30.33.0/24")
var rejected = errors.New("fixture operation refused")
var nonceValid = regexp.MustCompile(`^[a-f0-9]{32}$`)

type snapshot struct {
	Station int    `json:"station_id"`
	TTL     int64  `json:"ttl_ms"`
	Heard   string `json:"heard"`
	Speech  string `json:"speech"`
}

type store struct {
	mu     sync.Mutex
	values map[int]*lease
}

type lease struct {
	view  snapshot
	until time.Time
	timer *time.Timer
}

func (s *store) seed() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, value := range s.values {
		value.timer.Stop()
	}
	s.values = make(map[int]*lease, 3)
	now := time.Now()
	// Each published snapshot gets its own deadline; GET never renews it.
	s.put(now, 15*time.Second, snapshot{Station: 1, Heard: "Тест: на столе бумажный маяк.", Speech: "Кабинет: воображаемый маяк светится."})
	s.put(now, 20*time.Second, snapshot{Station: 2, Heard: "Тест: у игрушечной ракеты три окна.", Speech: "Детская: ракета остаётся на рисунке."})
	s.put(now, 25*time.Second, snapshot{Station: 10, Heard: "Тест: в коробке нарисован компас.", Speech: "Гостинная: стрелка компаса указывает на север."})
}

func (s *store) put(now time.Time, ttl time.Duration, view snapshot) {
	v := &lease{view: view, until: now.Add(ttl)}
	s.values[view.Station] = v
	v.timer = time.AfterFunc(ttl, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.values[view.Station] == v {
			delete(s.values, view.Station)
		}
	})
}

func (s *store) get(id int) *snapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	v := s.values[id]
	if v == nil {
		return nil
	}
	ttl := time.Until(v.until).Milliseconds()
	if ttl <= 0 {
		delete(s.values, id)
		v.timer.Stop()
		return nil
	}
	result := v.view
	result.TTL = ttl
	return &result
}

func (s *store) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store, private")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if r.TLS == nil || !r.TLS.HandshakeComplete || len(r.TLS.VerifiedChains) == 0 || len(r.TLS.PeerCertificates) != 1 || !time.Now().Before(r.TLS.PeerCertificates[0].NotAfter) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if r.ContentLength != 0 || len(r.TransferEncoding) != 0 || r.Host != serverName+":"+port {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	id := map[string]int{"/v1/fixture/1": 1, "/v1/fixture/2": 2, "/v1/fixture/10": 10}[r.RequestURI]
	if id == 0 {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(s.get(id))
}

func endpointCert(raw []byte, usage x509.ExtKeyUsage, now time.Time) (*x509.Certificate, error) {
	cert, err := x509.ParseCertificate(raw)
	if err != nil || cert.IsCA || cert.KeyUsage != x509.KeyUsageDigitalSignature || len(cert.ExtKeyUsage) != 1 || cert.ExtKeyUsage[0] != usage || len(cert.UnknownExtKeyUsage) != 0 ||
		!bytes.Equal(cert.RawIssuer, cert.RawSubject) || cert.CheckSignature(cert.SignatureAlgorithm, cert.RawTBSCertificate, cert.Signature) != nil ||
		cert.NotAfter.Sub(cert.NotBefore) > 24*time.Hour || now.Before(cert.NotBefore) || !now.Before(cert.NotAfter) {
		return nil, rejected
	}
	return cert, nil
}

func tlsConfig(certPEM, keyPEM, clientPEM string) (*tls.Config, error) {
	pair, err := tls.X509KeyPair([]byte(certPEM), []byte(keyPEM))
	if err != nil || len(pair.Certificate) != 1 {
		return nil, rejected
	}
	now := time.Now()
	server, err := endpointCert(pair.Certificate[0], x509.ExtKeyUsageServerAuth, now)
	if err != nil || len(server.DNSNames) != 1 || server.DNSNames[0] != serverName || len(server.IPAddresses) != 0 {
		return nil, rejected
	}
	block, remainder := pem.Decode([]byte(clientPEM))
	if block == nil || block.Type != "CERTIFICATE" || len(bytes.TrimSpace(remainder)) != 0 {
		return nil, rejected
	}
	client, err := endpointCert(block.Bytes, x509.ExtKeyUsageClientAuth, now)
	if err != nil || bytes.Equal(client.RawSubjectPublicKeyInfo, server.RawSubjectPublicKeyInfo) {
		return nil, rejected
	}
	pin := sha256.Sum256(client.Raw)
	roots := x509.NewCertPool()
	roots.AddCert(client)
	return &tls.Config{
		MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{pair},
		ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: roots,
		SessionTicketsDisabled: true, NextProtos: []string{"http/1.1"},
		VerifyConnection: func(cs tls.ConnectionState) error {
			if cs.ServerName != serverName || len(cs.PeerCertificates) != 1 || sha256.Sum256(cs.PeerCertificates[0].Raw) != pin || !time.Now().Before(server.NotAfter) {
				return rejected
			}
			return nil
		},
	}, nil
}

func appAddress() (string, error) {
	addresses, err := net.InterfaceAddrs()
	if err != nil {
		return "", rejected
	}
	var found netip.Addr
	for _, item := range addresses {
		p, err := netip.ParsePrefix(item.String())
		if err != nil || !bridge.Contains(p.Addr()) {
			continue
		}
		if found.IsValid() {
			return "", rejected
		}
		found = p.Addr()
	}
	if !found.IsValid() || !appIPs.Contains(found) || found == netip.MustParseAddr("172.30.33.255") {
		return "", rejected
	}
	return net.JoinHostPort(found.String(), port), nil
}

func canary(dir, nonce string) error {
	if !nonceValid.MatchString(nonce) {
		return rejected
	}
	// Deliberately never used for key IO. O_EXCL refuses existing files/symlinks.
	for _, item := range [][2]string{{"server-key.pem", excludedPrefix + nonce}, {".server-key-canary.tmp", excludedPrefix + nonce}, {"backup-control.txt", includedPrefix + nonce}} {
		f, err := os.OpenFile(filepath.Join(dir, item[0]), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return rejected
		}
		_, err = io.WriteString(f, item[1]+"\n")
		closeErr := f.Close()
		if err != nil || closeErr != nil {
			return rejected
		}
	}
	return nil
}

type command struct {
	Op         string `json:"op"`
	ServerCert string `json:"server_cert,omitempty"`
	ServerKey  string `json:"server_key,omitempty"`
	ClientCert string `json:"client_cert,omitempty"`
	Nonce      string `json:"nonce,omitempty"`
}

func parse(raw []byte) (command, bool) {
	var c command
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if d.Decode(&c) != nil || d.Decode(new(any)) != io.EOF {
		return command{}, false
	}
	if c.Op != "provision" && (c.ServerCert != "" || c.ServerKey != "" || c.ClientCert != "") {
		return command{}, false
	}
	if c.Op != "canary" && c.Nonce != "" {
		return command{}, false
	}
	return c, true
}

func main() {
	debug.SetTraceback("none")
	if syscall.Setrlimit(syscall.RLIMIT_CORE, &syscall.Rlimit{}) != nil {
		log.Fatal("Fixture did not start: core dumps not disabled")
	}
	s := &store{}
	var running bool
	input := bufio.NewScanner(os.Stdin)
	input.Buffer(make([]byte, 32768), 32768)
	log.Print("Fixture App idle; network closed")
	for input.Scan() {
		c, ok := parse(input.Bytes())
		clear(input.Bytes())
		if !ok {
			log.Print("Fixture command refused")
			continue
		}
		switch {
		case c.Op == "canary" && !running && canary("/data", c.Nonce) == nil:
			log.Print("Fixture backup canary and control staged")
		case c.Op == "seed" && running:
			s.seed()
			log.Print("Fixture leases started")
		case c.Op == "provision" && !running:
			cfg, err := tlsConfig(c.ServerCert, c.ServerKey, c.ClientCert)
			addr, addrErr := appAddress()
			if err != nil || addrErr != nil {
				log.Print("Fixture TLS or network configuration refused")
				continue
			}
			listener, err := net.Listen("tcp4", addr)
			if err != nil {
				log.Print("Fixture internal listener refused")
				continue
			}
			running = true
			log.Print("Fixture internal TLS ready; leases absent")
			server := &http.Server{Handler: s, TLSConfig: cfg, ReadHeaderTimeout: time.Second,
				ReadTimeout: time.Second, WriteTimeout: 2 * time.Second, MaxHeaderBytes: 4096,
				ErrorLog: log.New(io.Discard, "", 0)}
			server.SetKeepAlivesEnabled(false)
			go func() {
				_ = server.ServeTLS(listener, "", "")
				log.Fatal("Fixture internal listener stopped")
			}()
		default:
			log.Print("Fixture command refused")
		}
	}
	// EOF and oversized/malformed stdin transport fail closed by process exit.
	log.Print("Fixture provisioning stream ended; stopping")
}
