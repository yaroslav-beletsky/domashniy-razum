// xiva-sniff: подписка на pushd xiva-события (quasar.proto.QuasarMessage).
// Использование: go run ./cmd/xiva-sniff -addr 127.0.0.1:19881 [-seconds 300]
package main

import (
	"encoding/base64"
	"encoding/binary"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"time"

	quasar "github.com/freequasar/quasar-go-genproto/proto/yandex_io/protos"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

func writeMsg(conn net.Conn, m *quasar.QuasarMessage) error {
	b, err := proto.Marshal(m)
	if err != nil {
		return err
	}
	var hdr [4]byte
	binary.LittleEndian.PutUint32(hdr[:], uint32(len(b)))
	if _, err := conn.Write(hdr[:]); err != nil {
		return err
	}
	_, err = conn.Write(b)
	return err
}

func readMsg(conn net.Conn) (*quasar.QuasarMessage, error) {
	var hdr [4]byte
	if _, err := io.ReadFull(conn, hdr[:]); err != nil {
		return nil, err
	}
	n := binary.LittleEndian.Uint32(hdr[:])
	if n > 8<<20 {
		return nil, fmt.Errorf("frame too big: %d", n)
	}
	buf := make([]byte, n)
	if _, err := io.ReadFull(conn, buf); err != nil {
		return nil, err
	}
	m := &quasar.QuasarMessage{}
	return m, proto.Unmarshal(buf, m)
}

func main() {
	addr := flag.String("addr", "127.0.0.1:19881", "pushd addr")
	seconds := flag.Int("seconds", 300, "how long to listen")
	flag.Parse()

	conn, err := net.DialTimeout("tcp", *addr, 5*time.Second)
	if err != nil {
		fmt.Fprintln(os.Stderr, "dial:", err)
		os.Exit(1)
	}
	defer conn.Close()

	sub := &quasar.QuasarMessage{SubscribeToPushdXivaWebsocketEvents: &quasar.EmptyMessage{}}
	if err := writeMsg(conn, sub); err != nil {
		fmt.Fprintln(os.Stderr, "write:", err)
		os.Exit(1)
	}
	if err := writeMsg(conn, &quasar.QuasarMessage{ListXivaSubscriptions: &quasar.EmptyMessage{}}); err != nil {
		fmt.Fprintln(os.Stderr, "write2:", err)
		os.Exit(1)
	}
	fmt.Println("subscribed, listening...")

	deadline := time.Now().Add(time.Duration(*seconds) * time.Second)
	_ = conn.SetReadDeadline(deadline)
	for {
		m, err := readMsg(conn)
		if err != nil {
			fmt.Fprintln(os.Stderr, "read:", err)
			return
		}
		if len(m.GetXivaWebsocketRecvBinaryMessage()) > 0 {
			fmt.Println("XIVA_RECV", base64.StdEncoding.EncodeToString(m.GetXivaWebsocketRecvBinaryMessage()))
		} else {
			var fields []string
			m.ProtoReflect().Range(func(fd protoreflect.FieldDescriptor, v protoreflect.Value) bool {
				fields = append(fields, string(fd.Name()))
				return true
			})
			fmt.Println("MSG fields:", fields)
			if b, err := proto.Marshal(m); err == nil && len(b) < 4096 {
				fmt.Println("  raw:", base64.StdEncoding.EncodeToString(b))
			}
		}
	}
}
