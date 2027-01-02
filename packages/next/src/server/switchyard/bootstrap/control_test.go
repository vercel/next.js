package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/contracts"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/services/goworker"
)

func TestReadControlSkipsBadLinesAndStopsAtEOF(t *testing.T) {
	var got []string
	var errs int
	readControl(strings.NewReader("{\"event\":\"gone\",\"address\":\"a\",\"token\":\"t\"}\nnot json\n{\"event\":\"gone\",\"address\":\"b\",\"token\":\"t\"}"),
		func(m controlMessage) { got = append(got, m.Address) },
		func(error) { errs++ })
	if strings.Join(got, ",") != "a,b" || errs != 1 {
		t.Errorf("got %v, %d errors", got, errs)
	}
}

const enabledTable = `{"contract":{"version":"` + contracts.TableVersion + `"},"basePath":"","maxHeaderBytes":16384,"compress":false,
"nodePrefixes":[],"nodeRequestHeaders":[],"nodeExact":[],"goExact":{"/api/echo":"/api/echo/route"},"dynamic":[],
"direct":{"stripRequestHeaders":["x-name"],"stripRequestHeaderPrefixes":[]}}`

func TestApplyKeepsTheTableAndWorkersNodeReports(t *testing.T) {
	f := newSwitchyard(http.NotFoundHandler(), &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 3000}, time.Second)
	f.apply(controlMessage{Event: "table", Table: json.RawMessage(enabledTable)})
	f.apply(controlMessage{Event: "worker", Page: "/api/echo/route",
		Address: "127.0.0.1:51300", TokenHeader: "x-next-internal-go-token", Token: "secret"})
	s := f.state
	if s.table == nil {
		t.Fatal("no table")
	}
	up := s.workers["/api/echo/route"]
	if up == nil || up.Address != "127.0.0.1:51300" || up.TokenHeader != "X-Next-Internal-Go-Token" {
		t.Fatalf("worker %+v", up)
	}

	// A table Switchyard can't read keeps the previous one.
	for _, unreadable := range []string{
		strings.Replace(enabledTable, contracts.TableVersion, "different", 1),
		strings.Replace(enabledTable, "16384", "0", 1),
		strings.Replace(enabledTable, "false", `"yes"`, 1),
		strings.Replace(enabledTable, "/api/echo/route", "", 1),
		strings.Replace(enabledTable, `"dynamic":[]`, `"dynamic":[{"path":[""]}]`, 1),
		strings.Replace(enabledTable, `"dynamic":[]`, `"dynamic":[{"path":[{"rest":"a","min":1},"x"]}]`, 1),
		strings.Replace(enabledTable, `"dynamic":[]`, `"dynamic":[{"path":[{"param":"id","suffix":".json"}]}]`, 1),
	} {
		f.apply(controlMessage{Event: "table", Table: json.RawMessage(unreadable)})
		if f.state.table != s.table || f.state.settings != s.settings {
			t.Errorf("an unreadable table replaced the previous one: %s", unreadable)
		}
	}

	// A late gone for an earlier worker that had the same port leaves this
	// one in place.
	f.apply(controlMessage{Event: "gone", Address: "127.0.0.1:51300", Token: "earlier"})
	if f.state.workers["/api/echo/route"] == nil {
		t.Fatal("a gone for another worker's token removed this one")
	}

	f.apply(controlMessage{Event: "gone", Address: "127.0.0.1:51300", Token: "secret"})
	if len(f.state.workers) != 0 {
		t.Errorf("workers after gone: %v", f.state.workers)
	}
}

// Table a sends the request to worker a and strips X-A; table b sends it to
// worker b and strips X-B. Both workers stay ready while the tables alternate,
// so a request handled by parts of both tables, or by a worker that kept its
// settings from an earlier table, arrives with the wrong header.
func TestARequestSeesOneTableWithItsSettingsWhileTablesAlternate(t *testing.T) {
	worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "worker %s, X-A %q, X-B %q", r.Header.Get("X-Matched-Path"), r.Header.Get("X-A"), r.Header.Get("X-B"))
	}))
	t.Cleanup(worker.Close)
	f := newSwitchyard(http.NotFoundHandler(), &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 3000}, time.Second)
	for _, name := range []string{"a", "b"} {
		f.apply(controlMessage{Event: "worker", Page: name, Route: name,
			Address: worker.Listener.Addr().String(), TokenHeader: "x-next-internal-go-token", Token: name})
	}
	applyTable := func(name string) {
		table := strings.NewReplacer("/api/echo/route", name, "x-name", "x-"+name).Replace(enabledTable)
		f.apply(controlMessage{Event: "table", Table: json.RawMessage(table)})
	}
	applyTable("a")

	stop, stopped := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(stopped)
		for {
			select {
			case <-stop:
				return
			default:
				applyTable("b")
				applyTable("a")
			}
		}
	}()
	defer func() {
		close(stop)
		<-stopped
	}()

	for range 1000 {
		r := httptest.NewRequest("GET", "/api/echo", nil)
		r.Header.Set("X-A", "1")
		r.Header.Set("X-B", "1")
		w := httptest.NewRecorder()
		f.dispatch.ServeHTTP(w, r)
		if got := w.Body.String(); got != `worker a, X-A "", X-B "1"` && got != `worker b, X-A "1", X-B ""` {
			t.Fatalf("a request saw parts of two tables: %s", got)
		}
	}
}

func TestFirstRequestGoesToNodeUntilTheWorkerIsAnnounced(t *testing.T) {
	toNode := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "node") })
	worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Next-Internal-Go-Token") != "secret" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		io.WriteString(w, "go")
	}))
	t.Cleanup(worker.Close)
	f := newSwitchyard(toNode, &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 3000}, time.Second)
	f.apply(controlMessage{Event: "table", Table: json.RawMessage(enabledTable)})
	announced := controlMessage{Event: "worker", Page: "/api/echo/route", Route: "/api/echo",
		Address: worker.Listener.Addr().String(), TokenHeader: "x-next-internal-go-token", Token: "secret"}
	request := func() string {
		w := httptest.NewRecorder()
		f.dispatch.ServeHTTP(w, httptest.NewRequest("GET", "/api/echo", nil))
		return w.Body.String()
	}

	f.apply(announced)
	f.apply(controlMessage{Event: "gone", Address: announced.Address, Token: "secret"})
	if res := request(); res != "node" {
		t.Fatalf("after gone: %q", res)
	}
	f.apply(announced)
	if res := request(); res != "go" {
		t.Fatalf("after worker: %q", res)
	}
}

func TestApplyIgnoresIncompleteWorkerMessages(t *testing.T) {
	f := newSwitchyard(http.NotFoundHandler(), &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 3000}, time.Second)
	complete := controlMessage{Event: "worker", Page: "/api/echo/route",
		Address: "127.0.0.1:51300", TokenHeader: "x-next-internal-go-token", Token: "secret"}
	for _, drop := range []func(*controlMessage){
		func(m *controlMessage) { m.Page = "" },
		func(m *controlMessage) { m.Address = "" },
		func(m *controlMessage) { m.TokenHeader = "" },
		func(m *controlMessage) { m.Token = "" },
	} {
		msg := complete
		drop(&msg)
		f.apply(msg)
	}
	if len(f.state.workers) != 0 {
		t.Errorf("workers from incomplete messages: %v", f.state.workers)
	}
	f.apply(complete)
	f.apply(controlMessage{Event: "gone", Address: "127.0.0.1:51300"})
	if f.state.workers["/api/echo/route"] == nil {
		t.Error("a gone without a token removed a worker")
	}
}

func TestApplyGoneSkipsWorkersWithoutAToken(t *testing.T) {
	f := newSwitchyard(http.NotFoundHandler(), &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 3000}, time.Second)
	f.state = directState{workers: map[string]*goworker.Worker{
		"/api/echo/route": {Address: "127.0.0.1:51300"},
	}}
	f.apply(controlMessage{Event: "gone", Address: "127.0.0.1:51300", Token: "secret"})
	if f.state.workers["/api/echo/route"] == nil {
		t.Error("a gone removed a worker with no token")
	}
}
