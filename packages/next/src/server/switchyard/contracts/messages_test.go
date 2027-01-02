package contracts

import (
	"reflect"
	"strings"
	"testing"
)

func TestReadMessage(t *testing.T) {
	const worker = `{"event":"worker","page":"/a/route","address":"127.0.0.1:1","token":"secret","headers":{"x-token":"secret"}}`
	const gone = `{"event":"gone","address":"127.0.0.1:1","token":"secret"}`
	for _, c := range []struct {
		line string
		want Message
	}{
		{worker, WorkerReady{Page: "/a/route", Address: "127.0.0.1:1", Token: "secret", Headers: map[string]string{"x-token": "secret"}}},
		{gone, WorkerGone{Address: "127.0.0.1:1", Token: "secret"}},
	} {
		if got, err := ReadMessage([]byte(c.line)); err != nil || !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: got %+v, %v", c.line, got, err)
		}
	}
	for _, line := range []string{
		strings.Replace(worker, `"token":"secret"`, `"token":1`, 1),
		strings.Replace(gone, `"token":"secret"`, `"token":1`, 1),
		`{"event":"other"}`,
		`{}`,
	} {
		if got, err := ReadMessage([]byte(line)); err == nil {
			t.Errorf("%s: read as %+v, want an error", line, got)
		}
	}
}
