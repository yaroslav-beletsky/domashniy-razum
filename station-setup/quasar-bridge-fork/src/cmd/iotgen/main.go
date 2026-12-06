// iotgen: генерация base64 proto-пейлоадов для iot.cases
package main

import (
	"encoding/base64"
	"fmt"

	directives "github.com/freequasar/quasar-go-genproto/proto/alice/protos/api/alicekit/directives"
	localiot "github.com/freequasar/quasar-go-genproto/proto/alice/protos/endpoint/capabilities/local_iot"
	onoff "github.com/freequasar/quasar-go-genproto/proto/alice/protos/endpoint/capabilities/on_off"
	"google.golang.org/protobuf/proto"
)

const dev = "iot_zigbee_47906071A538C1A4"

func must(m proto.Message) []byte {
	b, err := proto.Marshal(m)
	if err != nil {
		panic(err)
	}
	return b
}

func b64(m proto.Message) string {
	return base64.StdEncoding.EncodeToString(must(m))
}

func main() {
	off := &onoff.TOnOffCapability_TOnOffDirective{On: false}

	a1 := &localiot.TLocalIoTCapability_TAction{
		ID: "alice.iot.action.capability.on_off",
		Directives: []*directives.TDirective{{
			Name:        "on_off",
			PayloadType: &directives.TDirective_PayloadRaw{PayloadRaw: must(off)},
		}},
	}
	fmt.Println("ACTION1:", b64(a1))

	a2 := &localiot.TLocalIoTCapability_TAction{
		ID: "alice.iot.action.capability.on_off",
		Directives: []*directives.TDirective{{
			Type:        "client_action",
			Name:        "on_off",
			PayloadType: &directives.TDirective_PayloadRaw{PayloadRaw: must(off)},
		}},
	}
	fmt.Println("ACTION2:", b64(a2))

	r1 := &localiot.TLocalIoTCapability_TRouteDirective{
		Name: dev,
		Directive: &directives.TDirective{
			Name:        "on_off",
			PayloadType: &directives.TDirective_PayloadRaw{PayloadRaw: must(off)},
		},
	}
	fmt.Println("ROUTE1:", b64(r1))
}
