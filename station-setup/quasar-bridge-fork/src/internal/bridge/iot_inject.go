package bridge

// station-llm fork: временный стенд инжекта директив умного дома (2026-11-13).
//
// Две части:
//
// 1) Съём формата: когда из облака приходит AliceResponse с директивой НЕ
//    client_action (например server_action/devices_action), мост пишет в service.log
//    строку cloud_directive_dump: по одной на директиву — type, name и directive_b64
//    (proto.Marshal+base64 всей TDirective). Это эталон для воспроизведения.
//
// 2) Инжект: файл iot.cases в рабочем каталоге моста, по одному JSON-объекту на строку:
//
//	{"id":"lamp-on","directive_b64":"<из cloud_directive_dump>"}
//	{"id":"lamp-on2","type":"server_action","name":"devices_action","payload_raw":"{\"...json...\"}","text":"Включаю"}
//
// Поля: id, directive_b64 (точная реплика снятой директивы) ИЛИ type/name/payload_raw
// (ручная сборка; payload_raw — сырая строка в PayloadRaw), опционально text (голосовой
// ответ, иначе пустой), ack (по умолчанию true — шлём InputStartAck до ответа).
// Мост забирает файл (iot.cases.taken), для каждой строки шлёт станции server→client
// AliceResponse с этой директивой вне активного диалога и пишет iot_case_result
// (outcome=sent|send_failed|bad_directive, bytes). Реакцию maind смотреть в его логе.

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"quasarbridge/internal/telemetry"
	"strings"
	"time"

	"github.com/coder/websocket"
	directives "github.com/freequasar/quasar-go-genproto/proto/alice/protos/api/alicekit/directives"
	response "github.com/freequasar/quasar-go-genproto/proto/alice/protos/api/alicekit/events/alice_response"
	header "github.com/freequasar/quasar-go-genproto/proto/alice/protos/api/alicekit/events/common/event_header"
	push "github.com/freequasar/quasar-go-genproto/proto/alice/protos/api/alicekit/events/push"
	server "github.com/freequasar/quasar-go-genproto/proto/alice/protos/api/alicekit/protocol/server"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/wrapperspb"

	"quasarbridge/internal/wire"
)

var iotCasesPath = "iot.cases"

// dumpCloudDirective вызывается из Native.Server для каждой директивы облачного ответа.
// client_action (tts_play_placeholder и звуки) не снимаем — они шумные и уже известны.
func dumpCloudDirective(index int, d *directives.TDirective) {
	if d == nil || d.GetType() == "client_action" {
		return
	}
	raw, err := proto.Marshal(d)
	if err != nil {
		slog.Warn("cloud_directive_dump", "index", index, "error", err)
		return
	}
	payload := ""
	switch p := d.GetPayloadType().(type) {
	case *directives.TDirective_PayloadRaw:
		payload = string(p.PayloadRaw)
	case *directives.TDirective_Payload:
		if b, err := proto.Marshal(p.Payload); err == nil {
			payload = string(b)
		}
	}
	if r := []rune(payload); len(r) > 300 {
		payload = string(r[:300]) + "…"
	}
	slog.Info("cloud_directive_dump", "index", index, "type", d.GetType(), "name", d.GetName(),
		"directive_b64", base64.StdEncoding.EncodeToString(raw), "payload_preview", payload)
}

type iotCase struct {
	ID           string `json:"id"`
	DirectiveB64 string `json:"directive_b64"`
	Type         string `json:"type"`
	Name         string `json:"name"`
	PayloadRaw   string `json:"payload_raw"`
	PayloadB64   string `json:"payload_b64"`
	EndpointID   string `json:"endpoint_id"`
	Text         string `json:"text"`
	Ack          *bool  `json:"ack"`
	// Via: "push" (по умолчанию — нативный транспорт devices_action) или "alice" (AliceResponse).
	Via string `json:"via"`
}

func parseIotCases(data []byte) []iotCase {
	var out []iotCase
	sc := bufio.NewScanner(bytes.NewReader(data))
	sc.Buffer(make([]byte, 0, 64*1024), 64*1024)
	for sc.Scan() && len(out) < 20 {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		var c iotCase
		if err := json.Unmarshal([]byte(line), &c); err != nil {
			continue
		}
		if c.ID == "" {
			c.ID = "case"
		}
		out = append(out, c)
	}
	return out
}

// runIotCases — аналог runTtsCases: вызывается раз в пару секунд из вотчера.
func (n *Native) runIotCases() {
	st, err := os.Stat(iotCasesPath)
	if err != nil || st.Size() == 0 || st.Size() > 64*1024 {
		return
	}
	taken := iotCasesPath + ".taken"
	if err := os.Rename(iotCasesPath, taken); err != nil {
		return
	}
	data, err := os.ReadFile(taken)
	if err != nil {
		return
	}
	cases := parseIotCases(data)
	slog.Info("iot_cases_start", "count", len(cases))
	for _, c := range cases {
		select {
		case <-n.ctx.Done():
			return
		default:
		}
		n.runIotCase(c)
		select {
		case <-time.After(600 * time.Millisecond):
		case <-n.ctx.Done():
			return
		}
	}
	slog.Info("iot_cases_done", "count", len(cases))
}

func (c iotCase) buildDirective() (*directives.TDirective, error) {
	if c.DirectiveB64 != "" {
		raw, err := base64.StdEncoding.DecodeString(c.DirectiveB64)
		if err != nil {
			return nil, err
		}
		d := &directives.TDirective{}
		if err := proto.Unmarshal(raw, d); err != nil {
			return nil, err
		}
		return d, nil
	}
	if c.Type == "" || c.Name == "" {
		return nil, errBadDirective
	}
	d := &directives.TDirective{Type: c.Type, Name: c.Name}
	if c.EndpointID != "" {
		d.EndpointId = &wrapperspb.StringValue{Value: c.EndpointID}
	}
	switch {
	case c.PayloadB64 != "":
		raw, err := base64.StdEncoding.DecodeString(c.PayloadB64)
		if err != nil {
			return nil, err
		}
		d.PayloadType = &directives.TDirective_PayloadRaw{PayloadRaw: raw}
	case c.PayloadRaw != "":
		d.PayloadType = &directives.TDirective_PayloadRaw{PayloadRaw: []byte(c.PayloadRaw)}
	}
	return d, nil
}

var errBadDirective = errors.New("bad directive: need directive_b64 or type+name")

// runIotCase шлёт станции AliceResponse с одной инжектированной директивой вне диалога.
// Результат «проглотил ли maind» мост не видит — реакцию искать в логе maind.
func (n *Native) runIotCase(c iotCase) {
	d, err := c.buildDirective()
	if err != nil {
		slog.Warn("iot_case_result", "id", c.ID, "outcome", "bad_directive", "error", err)
		telemetry.Report("iot_case_result", "bad_directive", err.Error(), c.ID, "")
		return
	}
	requestID := newID()
	ack := c.Ack == nil || *c.Ack
	if ack {
		if err := n.ack(&nativeRequest{id: requestID, ctx: n.ctx}); err != nil {
			slog.Warn("iot_case_result", "id", c.ID, "outcome", "ack_failed", "error", err)
			telemetry.Report("iot_case_result", "ack_failed", err.Error(), c.ID, "")
			return
		}
	}
	var event *server.TServerMessage_TEvent
	if c.Via == "alice" {
		text := c.Text
		event = &server.TServerMessage_TEvent{
			Header: &header.TEventHeader{MessageId: newID(), RefMessageId: requestID},
			Event: &server.TServerMessage_TEvent_AliceResponse{AliceResponse: &response.TAliceResponseProto{
				Header: &response.TAliceResponseProto_THeader{
					RequestId:  new(requestID),
					ResponseId: new(newID()),
					DialogId:   new("iot-inject"),
				},
				VoiceResponse: &response.TAliceResponseProto_TVoiceResponse{
					OutputSpeech:     &response.TAliceResponseProto_TVoiceResponse_TOutputSpeech{Text: new(text)},
					HasVoiceResponse: text != "",
				},
				Response: &response.TAliceResponseProto_TResponse{
					Directives: []*directives.TDirective{d},
				},
			}},
		}
	} else {
		// Нативный транспорт IoT: server Push с директивами вне диалога.
		event = &server.TServerMessage_TEvent{
			Header: &header.TEventHeader{MessageId: newID(), RefMessageId: requestID},
			Event: &server.TServerMessage_TEvent_Push{Push: &push.TPush{
				PushIds:    []string{"iot-inject-" + c.ID},
				Directives: []*directives.TDirective{d},
			}},
		}
	}
	m := &server.TServerMessage{Message: &server.TServerMessage_Event{Event: event}}
	b, err := (wire.Frame{Server: m, Prefix: []byte("AAPI")}).Marshal()
	if err != nil {
		slog.Warn("iot_case_result", "id", c.ID, "outcome", "marshal_failed", "error", err)
		telemetry.Report("iot_case_result", "marshal_failed", err.Error(), c.ID, "")
		return
	}
	if err := n.down(n.ctx, websocket.MessageBinary, b); err != nil {
		slog.Warn("iot_case_result", "id", c.ID, "outcome", "send_failed", "error", err)
		telemetry.Report("iot_case_result", "send_failed", err.Error(), c.ID, "")
		return
	}
	slog.Info("iot_case_result", "id", c.ID, "outcome", "sent", "bytes", len(b),
		"type", d.GetType(), "name", d.GetName())
}
