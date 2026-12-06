package telemetry

import "testing"

func TestEndpoint(t *testing.T) {
	for _, base := range []string{"http://localhost:4100", "http://localhost:4100/v1", "http://localhost:4100/v1/"} {
		if got := Endpoint(base); got != "http://localhost:4100/v1/station-events" {
			t.Fatal(got)
		}
	}
}
