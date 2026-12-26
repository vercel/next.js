package main

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/contracts"
)

func TestReadControlSkipsBadLinesAndStopsAtEOF(t *testing.T) {
	f := newSwitchyard(http.NotFoundHandler(), &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 3000}, time.Second)
	var errs []string
	readControl(strings.NewReader(strings.Join([]string{
		`{"event":"worker","page":"/a","address":"127.0.0.1:1","token":"a","headers":{"x-token":"a"},"later":1}`,
		`not json`,
		`{"event":"later"}`,
		`{"event":"worker","page":"/c","address":"127.0.0.1:3","token":"c","headers":{"x-token":"c"}}`,
	}, "\n")), f.apply, func(err error) { errs = append(errs, err.Error()) })

	workers := f.state.workers
	if len(workers) != 2 || workers["/a"] == nil || workers["/c"] == nil {
		t.Errorf("workers %v, want /a and /c", workers)
	}
	// The first error is the JSON decoder's, for "not json".
	if len(errs) != 2 || errs[1] != `unknown event "later"` {
		t.Errorf("errors %q", errs)
	}
}

const enabledTable = `{"contract":{"version":"` + contracts.TableVersion + `"},"basePath":"","maxHeaderBytes":16384,"compress":false,
"nodePrefixes":[],"nodeRequestHeaders":[],"nodeExact":[],"goExact":{"/api/echo":"/api/echo/route"},"dynamic":[],
"files":[],"direct":{"stripRequestHeaders":["x-name"],"stripRequestHeaderPrefixes":[]}}`

// sendTable gives f a table on a line as Node writes it, and returns the error
// f reports.
func sendTable(f *switchyard, table string) (reported error) {
	line := `{"event":"table","table":` + strings.ReplaceAll(table, "\n", "") + `}`
	readControl(strings.NewReader(line), f.apply, func(err error) { reported = err })
	return reported
}

func TestApplyKeepsTheTableAndWorkersNodeReports(t *testing.T) {
	f := newSwitchyard(http.NotFoundHandler(), &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 3000}, time.Second)
	if err := sendTable(f, enabledTable); err != nil {
		t.Fatal(err)
	}
	f.apply(contracts.WorkerReady{Page: "/api/echo/route", Address: "127.0.0.1:51300", Token: "secret"})
	s := f.state
	if s.table == nil {
		t.Fatal("no table")
	}
	up := s.workers["/api/echo/route"]
	if up == nil || up.Address != "127.0.0.1:51300" {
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
		if err := sendTable(f, unreadable); err == nil || f.state.table != s.table || f.state.settings != s.settings {
			t.Errorf("an unreadable table replaced the previous one: %s", unreadable)
		}
	}

	// A late gone for an earlier worker that had the same port leaves this
	// one in place.
	f.apply(contracts.WorkerGone{Address: "127.0.0.1:51300", Token: "earlier"})
	if f.state.workers["/api/echo/route"] == nil {
		t.Fatal("a gone for another worker's token removed this one")
	}

	f.apply(contracts.WorkerGone{Address: "127.0.0.1:51300", Token: "secret"})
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
		f.apply(contracts.WorkerReady{Page: name, Address: worker.Listener.Addr().String(), Token: name,
			Headers: map[string]string{"x-matched-path": name}})
	}
	applyTable := func(name string) {
		table := strings.NewReplacer("/api/echo/route", name, "x-name", "x-"+name).Replace(enabledTable)
		if err := sendTable(f, table); err != nil {
			t.Error(err)
		}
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
	if err := sendTable(f, enabledTable); err != nil {
		t.Fatal(err)
	}
	announced := contracts.WorkerReady{Page: "/api/echo/route", Address: worker.Listener.Addr().String(), Token: "secret",
		Headers: map[string]string{"x-next-internal-go-token": "secret"}}
	request := func() string {
		w := httptest.NewRecorder()
		f.dispatch.ServeHTTP(w, httptest.NewRequest("GET", "/api/echo", nil))
		return w.Body.String()
	}

	f.apply(announced)
	f.apply(contracts.WorkerGone{Address: announced.Address, Token: "secret"})
	if res := request(); res != "node" {
		t.Fatalf("after gone: %q", res)
	}
	f.apply(announced)
	if res := request(); res != "go" {
		t.Fatalf("after worker: %q", res)
	}
}
