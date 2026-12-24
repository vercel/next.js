package dispatch

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/contracts"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/files"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/router"
)

// answer is a handler that answers with its name.
func answer(name string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, name) })
}

// tableFor is a route table in which route answers /api/echo.
func tableFor(route string) *router.Table {
	return router.Load(&contracts.Table{MaxHeaderBytes: 16384, GoExact: map[string]string{"/api/echo": route}})
}

func get(d *Dispatcher, path string) string {
	w := httptest.NewRecorder()
	d.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	return w.Body.String()
}

func TestSendsARequestToTheHandlerThatIsReadyForItsRoute(t *testing.T) {
	table := tableFor("echo")
	ready := map[string]http.Handler{"echo": answer("worker")}
	for _, c := range []struct {
		name  string
		table *router.Table
		ready map[string]http.Handler
		path  string
		want  string
	}{
		{"ready", table, ready, "/api/echo", "worker"},
		{"a path without a direct route", table, ready, "/about", "node"},
		{"no handler for the route yet", table, nil, "/api/echo", "node"},
		{"no table yet", nil, ready, "/api/echo", "node"},
	} {
		t.Run(c.name, func(t *testing.T) {
			d := New(answer("node"), nil)
			d.Update(c.table, c.ready)
			if got := get(d, c.path); got != c.want {
				t.Errorf("%s answered %s, want %s", got, c.path, c.want)
			}
		})
	}
}

func TestSendsEveryRequestToNodeBeforeTheFirstUpdate(t *testing.T) {
	if got := get(New(answer("node"), nil), "/api/echo"); got != "node" {
		t.Errorf("%s answered, want node", got)
	}
}

// Node handles 1,000 header lines at most, and counts Transfer-Encoding, which
// Go's server takes out of the headers. So the request comes over a real
// connection here.
func TestCountsTheTransferEncodingLineTowardNodesHeaderLimit(t *testing.T) {
	d := New(answer("node"), nil)
	d.Update(tableFor("echo"), map[string]http.Handler{"echo": answer("worker")})
	server := httptest.NewServer(d)
	defer server.Close()
	for _, c := range []struct {
		names int // besides Host and Transfer-Encoding
		last  string
		want  string
	}{
		{999, "\r\n", "worker"},
		{998, "Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n", "worker"},
		{999, "Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n", "node"},
	} {
		conn, err := net.Dial("tcp", server.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		var head strings.Builder
		head.WriteString("POST /api/echo HTTP/1.1\r\nHost: x\r\n")
		for i := range c.names {
			fmt.Fprintf(&head, "X-%d: 1\r\n", i)
		}
		io.WriteString(conn, head.String()+c.last)
		res, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatal(err)
		}
		if got, _ := io.ReadAll(res.Body); string(got) != c.want {
			t.Errorf("%d headers and %q: %s answered, want %s", c.names, c.last, got, c.want)
		}
	}
}

// Each table names a route that only its own handlers serve, so a request
// that saw the table of one update with the handlers of the other would go to
// Node.
func TestARequestNeverSeesHalfAnUpdate(t *testing.T) {
	d := New(answer("node"), nil)
	first, second := tableFor("first"), tableFor("second")
	d.Update(first, map[string]http.Handler{"first": answer("first")})

	stop := make(chan struct{})
	var updates sync.WaitGroup
	updates.Add(1)
	go func() {
		defer updates.Done()
		for {
			select {
			case <-stop:
				return
			default:
			}
			d.Update(second, map[string]http.Handler{"second": answer("second")})
			d.Update(first, map[string]http.Handler{"first": answer("first")})
		}
	}()
	for range 2000 {
		if got := get(d, "/api/echo"); got == "node" {
			t.Error("a request saw a table without its handlers")
			break
		}
	}
	close(stop)
	updates.Wait()
}

func TestMissingFileReturnsToNode(t *testing.T) {
	d := New(answer("node"), files.Serve)
	var why string
	d.Trace = func(_, _, _, reason string) { why = reason }
	table := router.Load(&contracts.Table{MaxHeaderBytes: 16384, Files: []contracts.Folder{{Root: t.TempDir(), Entries: map[string]contracts.Asset{"/missing": {Name: "gone"}}}}})
	d.Update(table, nil)
	if got := get(d, "/missing"); got != "node" || why != "file needs Node" {
		t.Fatalf("got %q (%s), want Node because of the file", got, why)
	}
}
