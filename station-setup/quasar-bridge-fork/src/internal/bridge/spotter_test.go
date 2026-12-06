package bridge

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	asr "github.com/freequasar/quasar-go-genproto/proto/alice/protos/api/alicekit/events/asr_result"
	recognition "github.com/freequasar/quasar-go-genproto/proto/alice/protos/api/alicekit/events/asr_result/common"
	header "github.com/freequasar/quasar-go-genproto/proto/alice/protos/api/alicekit/events/common/event_header"
	stat "github.com/freequasar/quasar-go-genproto/proto/alice/protos/api/alicekit/events/request_stat"
	spotter "github.com/freequasar/quasar-go-genproto/proto/alice/protos/api/alicekit/events/spotter_validation"
	client "github.com/freequasar/quasar-go-genproto/proto/alice/protos/api/alicekit/protocol/client"
	server "github.com/freequasar/quasar-go-genproto/proto/alice/protos/api/alicekit/protocol/server"
	"quasarbridge/internal/wire"
)

func TestNativeSpotterArbitration(t *testing.T) {
	for _, order := range []string{"stat_before_asr", "reject_before_asr", "asr_before_reject", "asr_before_accept"} {
		t.Run(order, func(t *testing.T) {
			var calls atomic.Int32
			called := make(chan struct{}, 1)
			n, _, _ := soundSession(t, resolverFunc(func(context.Context, string) (Resolution, error) {
				calls.Add(1)
				called <- struct{}{}
				return Resolution{Route: "llm", Answer: "OK"}, nil
			}))
			input := wire.Decode(soundInput("activation"), wire.ClientToServer).Client
			e := input.GetEvent()
			req := e.GetTextInput()
			req.EnableSpotterValidation = true
			req.Request.Event.Text = nil
			e.Event = &client.TClientMessage_TEvent_VoiceInput{VoiceInput: req}
			if err := n.Client(t.Context(), websocket.MessageBinary, aa(input)); err != nil {
				t.Fatal(err)
			}
			final := func() {
				msg := &server.TServerMessage{Message: &server.TServerMessage_Event{Event: &server.TServerMessage_TEvent{Header: &header.TEventHeader{RefMessageId: "activation"}, Event: &server.TServerMessage_TEvent_AsrResult{AsrResult: &asr.TAsrResult{EndOfUtt: new(true), Recognition: []*recognition.TAsrRecognition{{Normalized: new("выключи свет в спальне")}}}}}}}
				if err := n.Server(t.Context(), websocket.MessageBinary, aa(msg)); err != nil {
					t.Fatal(err)
				}
			}
			validate := func(accepted bool) {
				result := spotter.TSpotterValidation_SpottingRejected
				if accepted {
					result = spotter.TSpotterValidation_Ok
				}
				msg := &server.TServerMessage{Message: &server.TServerMessage_Event{Event: &server.TServerMessage_TEvent{Header: &header.TEventHeader{RefMessageId: "activation"}, Event: &server.TServerMessage_TEvent_SpotterValidation{SpotterValidation: &spotter.TSpotterValidation{Result: result, CanceledCauseOfMultiactivation: new(!accepted)}}}}}
				if err := n.Server(t.Context(), websocket.MessageBinary, aa(msg)); err != nil {
					t.Fatal(err)
				}
			}
			switch order {
			case "stat_before_asr":
				msg := &client.TClientMessage{Message: &client.TClientMessage_Event{Event: &client.TClientMessage_TEvent{Header: &header.TEventHeader{MessageId: "stat"}, Event: &client.TClientMessage_TEvent_RequestStat{RequestStat: &stat.TRequestStat{RequestMessageId: "activation", Error: new("asr:SpottingRejectedError")}}}}}
				if err := n.Client(t.Context(), websocket.MessageBinary, aa(msg)); err != nil {
					t.Fatal(err)
				}
				final()
			case "reject_before_asr":
				validate(false)
				final()
			default:
				final()
				if calls.Load() != 0 {
					t.Fatal("LLM started before spotter arbitration")
				}
				validate(order == "asr_before_accept")
			}
			if order == "asr_before_accept" {
				select {
				case <-called:
				case <-time.After(time.Second):
					t.Fatal("accepted request not resolved")
				}
			} else {
				n.mu.Lock()
				canceled := n.requests["activation"].canceled
				n.mu.Unlock()
				if !canceled {
					t.Fatal("activation not canceled")
				}
				if calls.Load() != 0 {
					t.Fatal("rejected activation reached LLM")
				}
			}
		})
	}
}

func TestNormalNativeCancellation(t *testing.T) {
	for _, s := range []string{"asr:SpottingRejectedError", "ASR:NoSpeechDetectedError", "SpotterRejected", "Canceled", "Interrupted", "asr:CancelledError"} {
		if !normalNativeCancellation(s) {
			t.Fatal(s)
		}
	}
	for _, s := range []string{"", "TIMEOUT", "tts:ProviderError"} {
		if normalNativeCancellation(s) {
			t.Fatal(s)
		}
	}
}
