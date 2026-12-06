package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	haOrigin    = "https://ha.home.ru"
	controlFile = "backup-canary-control.txt"
	canary      = "dialogue-backup-canary-v1\n"
	csrfHeader  = "X-Dialogue-CSRF"
)

func singleHeader(r *http.Request, name string) string {
	if v := r.Header.Values(name); len(v) == 1 {
		return v[0]
	}
	return ""
}

func lowerHex(s string, n int) bool {
	return len(s) == n && strings.IndexFunc(s, func(r rune) bool {
		return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f')
	}) < 0
}

func isAdmin(r *http.Request) bool {
	if !lowerHex(singleHeader(r, "X-Remote-User-Id"), 32) {
		return false
	}
	for _, group := range strings.Split(singleHeader(r, "X-Remote-User-Groups"), ",") {
		if group == "system-admin" {
			return true
		}
	}
	return false
}

func session(r *http.Request) string {
	cookies := r.CookiesNamed("ingress_session")
	if len(cookies) != 1 || !lowerHex(cookies[0].Value, 128) {
		return ""
	}
	return singleHeader(r, "X-Remote-User-Id") + ":" + cookies[0].Value
}

func privateDir(path string) (*os.Root, error) {
	dir, err := os.OpenRoot(path)
	if err != nil {
		return nil, err
	}
	if f, err := dir.Open("."); err == nil {
		defer f.Close()
		if st, err := f.Stat(); err == nil {
			if sys, ok := st.Sys().(*syscall.Stat_t); ok && int(sys.Uid) == os.Geteuid() && int(sys.Gid) == os.Getegid() &&
				(st.Mode() == os.ModeDir|0700 || f.Chmod(0700) == nil) {
				if st, err := f.Stat(); err == nil && st.Mode() == os.ModeDir|0700 {
					return dir, nil
				}
			}
		}
	}
	dir.Close()
	return nil, denied
}

func optionCA(dir *os.Root) (*tls.Config, error) {
	b, err := readFile(dir, "options.json", 32768, false)
	if err != nil {
		return nil, denied
	}
	m, err := object(b, "adapter_ca_pem_b64", "adapter_ca_sha256")
	if err != nil {
		return nil, denied
	}
	var ca, fingerprint string
	if json.Unmarshal(m["adapter_ca_pem_b64"], &ca) != nil || json.Unmarshal(m["adapter_ca_sha256"], &fingerprint) != nil || !lowerHex(fingerprint, 64) {
		return nil, denied
	}
	pemBytes, err := base64.StdEncoding.Strict().DecodeString(ca)
	if err != nil {
		return nil, denied
	}
	conf, cert, err := parseCA(pemBytes)
	if err != nil || fmt.Sprintf("%x", sha256.Sum256(cert.Raw)) != fingerprint {
		return nil, denied
	}
	return conf, nil
}

// Exclusive final-path write: the private bytes never have a second filename.
// A crash or I/O error may leave a partial file; it is refused, not overwritten.
func writeExclusive(dir *os.Root, name string, b []byte) error {
	f, err := dir.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0400)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err = f.Write(b); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	d, err := dir.Open(".")
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

func keyState(dir *os.Root) string {
	control, err := readFile(dir, controlFile, 128, true)
	if errors.Is(err, denied) {
		if _, e := dir.Lstat(controlFile); !errors.Is(e, os.ErrNotExist) {
			return "blocked"
		}
	} else if !lowerHex(strings.TrimSuffix(string(control), "\n"), 64) || len(control) != 65 {
		return "blocked"
	}
	if _, e := dir.Lstat(keyFile); errors.Is(e, os.ErrNotExist) {
		if err != nil {
			return "initial"
		}
		return "restored"
	}
	if err != nil {
		return "blocked"
	} // e.g. unmanaged key from 0.6.0
	b, err := readFile(dir, keyFile, 1024, true)
	if err != nil {
		return "blocked"
	}
	isCanary := bytes.Equal(b, []byte(canary+string(control)))
	clear(b)
	if isCanary {
		return "canary"
	}
	k, err := loadKey(dir)
	if err != nil {
		return "blocked"
	}
	clear(k)
	return "key"
}

type provision struct {
	mu                       sync.Mutex
	ctx                      context.Context
	dir                      *os.Root
	conf                     *tls.Config // startup options only; saving new options requires Restart
	store                    *store
	secret                   [32]byte
	epoch                    uint64
	gate, verified           [32]byte
	verifiedUntil, nextProbe time.Time
	done                     chan struct{}
	probe                    func(context.Context, *tls.Config, string) error
	project                  func(*http.Client, ed25519.PrivateKey) fetcher
}

func newProvision(ctx context.Context, path string, s *store) *provision {
	p := &provision{ctx: ctx, store: s, probe: tlsProbe, project: projection}
	// crypto/rand.Read is fail-stop in Go 1.26.
	rand.Read(p.secret[:])
	p.dir, _ = privateDir(path)
	if p.dir != nil {
		p.conf, _ = optionCA(p.dir)
	}
	return p
}

func (p *provision) close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.done != nil {
		<-p.done
	} // caller has already cancelled ctx
	if p.dir != nil {
		p.dir.Close()
	}
	clear(p.secret[:])
}

func (p *provision) token(s string, slot int64) string {
	m := hmac.New(sha256.New, p.secret[:])
	fmt.Fprintf(m, "%s\n%d\n%d", s, slot, p.epoch)
	return hex.EncodeToString(m.Sum(nil))
}

type provisionView struct {
	State       string `json:"state"`
	CA          bool   `json:"ca"`
	Gate        bool   `json:"gate"`
	TLS         bool   `json:"tls"`
	CSRF        string `json:"csrf"`
	Public      string `json:"public_hex,omitempty"`
	Fingerprint string `json:"public_sha256,omitempty"`
	Control     string `json:"backup_control,omitempty"`
}

func (p *provision) serve(w http.ResponseWriter, r *http.Request) {
	s := session(r)
	if s == "" || (r.Method == "POST" && singleHeader(r, "Origin") != haOrigin) {
		w.WriteHeader(403)
		return
	}
	if !p.mu.TryLock() {
		w.WriteHeader(409)
		return
	}
	defer p.mu.Unlock()
	if p.ctx.Err() != nil {
		w.WriteHeader(503)
		return
	}
	now := time.Now()
	slot := now.Unix() / 120
	binding := sha256.Sum256([]byte(s))
	state := "blocked"
	if p.done != nil {
		state = "live"
	} else if p.dir != nil {
		state = keyState(p.dir)
	}
	if r.Method == "POST" {
		token := singleHeader(r, csrfHeader)
		if !lowerHex(token, 64) || !(hmac.Equal([]byte(token), []byte(p.token(s, slot))) || hmac.Equal([]byte(token), []byte(p.token(s, slot-1)))) {
			w.WriteHeader(403)
			return
		}
		p.epoch++ // consumable even on failure; no queue or replay
		if !p.apply(r.RequestURI, state, binding, now) {
			w.WriteHeader(409)
			return
		}
		if p.done != nil {
			state = "live"
		} else {
			state = keyState(p.dir)
		}
	} else if r.Method != "GET" {
		w.WriteHeader(405)
		return
	}
	v := provisionView{State: state, CA: p.conf != nil, Gate: p.gate == binding, TLS: p.verified == binding && time.Now().Before(p.verifiedUntil), CSRF: p.token(s, time.Now().Unix()/120)}
	if state == "canary" || state == "restored" {
		if b, err := readFile(p.dir, controlFile, 128, true); err == nil {
			v.Control = strings.TrimSuffix(string(b), "\n")
		}
	}
	if state == "key" || state == "live" {
		if k, err := loadKey(p.dir); err == nil {
			pub := k.Public().(ed25519.PublicKey)
			clear(k)
			v.Public, v.Fingerprint = hex.EncodeToString(pub), fmt.Sprintf("%x", sha256.Sum256(pub))
		}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func (p *provision) apply(action, state string, binding [32]byte, now time.Time) bool {
	switch action {
	case "/provision/canary":
		if state != "initial" || p.conf == nil {
			return false
		}
		var marker [32]byte
		rand.Read(marker[:])
		control := hex.EncodeToString(marker[:]) + "\n"
		return writeExclusive(p.dir, keyFile, []byte(canary+control)) == nil &&
			writeExclusive(p.dir, controlFile, []byte(control)) == nil
	case "/provision/confirm-backup":
		if state != "restored" {
			return false
		}
		p.gate, p.verified = binding, [32]byte{}
		return true
	case "/provision/tls":
		if p.conf == nil || now.Before(p.nextProbe) || !(state == "key" || state == "restored" && p.gate == binding) {
			return false
		}
		p.nextProbe = now.Add(5 * time.Second)
		p.verified = [32]byte{}
		ctx, cancel := context.WithTimeout(p.ctx, deadline)
		defer cancel()
		if p.probe(ctx, p.conf, addr) != nil || ctx.Err() != nil {
			return false
		}
		p.verified, p.verifiedUntil = binding, time.Now().Add(5*time.Minute)
		return true
	case "/provision/generate":
		if state != "restored" || p.gate != binding || p.verified != binding || !now.Before(p.verifiedUntil) {
			return false
		}
		p.gate = [32]byte{}
		_, k, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			return false
		}
		defer clear(k)
		der, err := x509.MarshalPKCS8PrivateKey(k)
		if err != nil {
			return false
		}
		defer clear(der)
		b := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
		defer clear(b)
		return writeExclusive(p.dir, keyFile, b) == nil
	case "/provision/enable-live":
		if p.conf == nil || state != "key" || p.verified != binding || !now.Before(p.verifiedUntil) || p.ctx.Err() != nil {
			return false
		}
		k, err := loadKey(p.dir)
		if err != nil {
			return false
		}
		p.done = make(chan struct{})
		go func() {
			defer close(p.done)
			defer clear(k)
			worker(p.ctx, p.project(client(p.conf), k), p.store)
		}()
		return true
	}
	return false
}
