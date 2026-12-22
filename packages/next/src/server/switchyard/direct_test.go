package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/klauspost/compress/gzhttp"
)

// directFixture is Switchyard with a stub Node and a stub route.go worker.
type directFixture struct {
	addr       string
	switchyard *switchyard
	workerAddr string
	node       chan *http.Request // requests Node saw
	worker     chan *http.Request
}

const testTable = `{"contract":{"version":2},"basePath":"","maxHeaderBytes":16384,
"compress":true,"nodePrefixes":["/_next/"],"nodeRequestHeaders":["rsc"],
"nodeExact":["/"],"goExact":{"/api/echo":"/api/echo/route"},
"dynamic":[{"path":["api","users",{"param":"id"}],"go":"/api/users/[id]/route"}],
"direct":{"stripRequestHeaders":["x-matched-path"],
"stripRequestHeaderPrefixes":["x-next-internal-"],
"mimeTypes":{"application/json":true,"text/plain":true,"image/png":false}}}`

func startDirect(t *testing.T, worker http.HandlerFunc) *directFixture {
	t.Helper()
	return startDirectWithTimeout(t, worker, time.Minute)
}

// startDirectWithTimeout is startDirect with the given request timeout.
func startDirectWithTimeout(t *testing.T, worker http.HandlerFunc, requestTimeout time.Duration) *directFixture {
	t.Helper()
	fx := &directFixture{node: make(chan *http.Request, 16), worker: make(chan *http.Request, 16)}
	node := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if early, ok := r.URL.Query()["early"]; ok {
			// Refuses an upload before reading it, as Node can: 403, with the
			// query's value as its body.
			fx.node <- r.Clone(r.Context())
			http.NewResponseController(w).EnableFullDuplex()
			if early[0] != "" {
				w.Header().Set("Content-Length", strconv.Itoa(len(early[0])))
			}
			w.WriteHeader(http.StatusForbidden)
			if early[0] != "" {
				io.WriteString(w, early[0])
				w.(http.Flusher).Flush()
			}
			return
		}
		body, _ := io.ReadAll(r.Body)
		r = r.Clone(r.Context())
		r.Body = io.NopCloser(strings.NewReader(string(body)))
		fx.node <- r
		if r.URL.Query().Has("big") {
			// A compressible answer Node chose not to compress.
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-transform")
			io.WriteString(w, strings.Repeat("n", 2048))
			return
		}
		io.WriteString(w, "node")
	}))
	t.Cleanup(node.Close)
	ws := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Next-Internal-Go-Token") != "secret" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		fx.worker <- r.Clone(r.Context())
		worker(w, r)
	}))
	t.Cleanup(ws.Close)
	fx.workerAddr = ws.Listener.Addr().String()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	public := ln.Addr().(*net.TCPAddr)
	fx.switchyard = newSwitchyard(newProxy(node.Listener.Addr().String(), public, 4*time.Second, testToken), public, 4*time.Second)
	srv := newServer(fx.switchyard, 4*time.Second, time.Minute, requestTimeout, 16<<10)
	go srv.Serve(clientSocketListener{ln})
	t.Cleanup(func() { srv.Close() })
	fx.addr = ln.Addr().String()

	fx.switchyard.apply(controlMessage{Event: "table", Table: json.RawMessage(testTable)})
	fx.announce(fx.workerAddr, "/api/echo/route", "/api/users/[id]/route")
	return fx
}

func (fx *directFixture) announce(address string, pages ...string) {
	for _, page := range pages {
		fx.switchyard.apply(controlMessage{Event: "worker", Page: page,
			Route:   strings.TrimSuffix(page, "/route"),
			Address: address, TokenHeader: "x-next-internal-go-token", Token: "secret"})
	}
}

// raw sends head over a new connection and returns the whole response.
func (fx *directFixture) raw(t *testing.T, head string) string {
	t.Helper()
	conn, err := net.Dial("tcp", fx.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	fmt.Fprintf(conn, "%s\r\nHost: example.com\r\nConnection: close\r\n\r\n", head)
	out, _ := io.ReadAll(bufio.NewReader(conn))
	return string(out)
}

// rawWithBody is raw for a request with a body.
func (fx *directFixture) rawWithBody(t *testing.T, head, body string) string {
	t.Helper()
	conn, err := net.Dial("tcp", fx.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	fmt.Fprintf(conn, "%s\r\nHost: example.com\r\nConnection: close\r\n\r\n%s", head, body)
	out, _ := io.ReadAll(bufio.NewReader(conn))
	return string(out)
}

func TestDirectRequestReachesTheWorkerAsNodeWouldSendIt(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "go") })
	res := fx.raw(t, "GET /api/users/42?sort=asc HTTP/1.1\r\nX-Matched-Path: /x\r\nX-Next-Internal-Go-Token: forged\r\nX-Custom: kept")
	if !strings.HasSuffix(res, "go") {
		t.Fatalf("response %q", res)
	}
	r := <-fx.worker
	if r.RequestURI != "/api/users/42?sort=asc" || r.Host != "example.com" {
		t.Errorf("target %q host %q", r.RequestURI, r.Host)
	}
	for name, want := range map[string]string{
		// The route ID Node names, not the client's value.
		"X-Custom": "kept", "X-Matched-Path": "/api/users/[id]", "X-Forwarded-Host": "example.com",
		"X-Forwarded-Proto": "http", "X-Forwarded-For": "127.0.0.1", "Connection": "keep-alive",
	} {
		if got := r.Header.Get(name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
}

func TestRequestsOutsideTheGateGoToNode(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "go") })
	for _, head := range []string{
		"GET /api/users/42/ HTTP/1.1",
		"GET /api/users/a%20b HTTP/1.1",
		"GET /api/echo HTTP/1.1\r\nRsc: 1",
		"GET / HTTP/1.1",
	} {
		if res := fx.raw(t, head); !strings.HasSuffix(res, "node") {
			t.Errorf("%q: %q", head, res)
		}
		<-fx.node
	}
}

func TestFirstRequestGoesToNodeUntilTheWorkerIsAnnounced(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "go") })
	fx.switchyard.apply(controlMessage{Event: "gone", Address: fx.workerAddr, Token: "secret"})
	if res := fx.raw(t, "GET /api/echo HTTP/1.1"); !strings.HasSuffix(res, "node") {
		t.Fatalf("after gone: %q", res)
	}
	fx.announce(fx.workerAddr, "/api/echo/route")
	if res := fx.raw(t, "GET /api/echo HTTP/1.1"); !strings.HasSuffix(res, "go") {
		t.Fatalf("after worker: %q", res)
	}
}

func TestAWorkerThatCannotBeReachedHandsTheRequestToNode(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {})
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	dead := ln.Addr().String()
	ln.Close()
	fx.announce(dead, "/api/echo/route")
	for _, c := range []struct{ request, body string }{
		{"GET /api/echo HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n", ""},
		{"POST /api/echo HTTP/1.1\r\nHost: example.com\r\nContent-Length: 4\r\nConnection: close\r\n\r\nbody", "body"},
	} {
		// The request goes to the dead worker first, then to Node.
		req, err := http.ReadRequest(bufio.NewReader(strings.NewReader(c.request)))
		if err != nil {
			t.Fatal(err)
		}
		req.RequestURI = "/api/echo"
		if fx.switchyard.state.Load().choose(req) == nil {
			t.Fatalf("%q doesn't take the direct path", c.request)
		}
		conn, err := net.Dial("tcp", fx.addr)
		if err != nil {
			t.Fatal(err)
		}
		conn.SetDeadline(time.Now().Add(5 * time.Second))
		io.WriteString(conn, c.request)
		out, err := io.ReadAll(conn)
		conn.Close()
		if err != nil || !strings.HasSuffix(string(out), "node") {
			t.Fatalf("%q: %q, %v", c.request, out, err)
		}
		got := <-fx.node
		body, _ := io.ReadAll(got.Body)
		if got.RequestURI != "/api/echo" || string(body) != c.body {
			t.Errorf("Node got %q with body %q", got.RequestURI, body)
		}
		for _, name := range []string{"X-Next-Internal-Go-Token", "X-Forwarded-Host", "X-Forwarded-Proto"} {
			if value := got.Header.Get(name); value != "" {
				t.Errorf("fallback added %s: %q", name, value)
			}
		}
	}
}

// Node already chose whether to compress its answer, and adds its own Vary:
// the compressor around the direct path leaves both alone.
func TestNodesAnswerToAHandedBackRequestIsNotRecompressed(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {})
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	dead := ln.Addr().String()
	ln.Close()
	fx.announce(dead, "/api/echo/route")
	res := fx.raw(t, "GET /api/echo?big=1 HTTP/1.1\r\nAccept-Encoding: gzip")
	<-fx.node
	if strings.Contains(res, "Content-Encoding") || strings.Contains(res, "Vary") || strings.Contains(res, gzhttp.HeaderNoCompression) {
		t.Fatalf("Node's answer was changed: %q", res)
	}
	if !strings.HasSuffix(res, strings.Repeat("n", 2048)) {
		t.Fatalf("body %q", res)
	}
}

func TestAWorkerFailingBeforeHeadersGetsAPlain500(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) { panic(http.ErrAbortHandler) })
	res := fx.raw(t, "GET /api/echo HTTP/1.1")
	if !strings.HasPrefix(res, "HTTP/1.1 500 Internal Server Error\r\n") || !strings.HasSuffix(res, "Internal Server Error") {
		t.Fatalf("%q", res)
	}
	// Node's error page can't be stored by a shared cache; neither can this.
	if !strings.Contains(res, "\r\nCache-Control: private, no-cache, no-store, max-age=0, must-revalidate\r\n") {
		t.Errorf("no Cache-Control like Node's error page: %q", res)
	}
	select {
	case r := <-fx.node:
		t.Errorf("Node got %s, but the worker may have run the request", r.RequestURI)
	default:
	}
}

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

func TestApplyKeepsTheTableAndWorkersNodeReports(t *testing.T) {
	f := newSwitchyard(http.NotFoundHandler(), &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 3000}, time.Second)
	f.apply(controlMessage{Event: "table", Table: json.RawMessage(`{"contract":{"version":2},"maxHeaderBytes":16384,"goExact":{"/api/echo":"/api/echo/route"}}`)})
	f.apply(controlMessage{Event: "worker", Page: "/api/echo/route",
		Address: "127.0.0.1:51300", TokenHeader: "x-next-internal-go-token", Token: "secret"})
	s := f.state.Load()
	if s.table == nil {
		t.Fatal("no table")
	}
	up := s.workers["/api/echo/route"]
	if up == nil || up.address != "127.0.0.1:51300" || up.tokenHeader != "X-Next-Internal-Go-Token" {
		t.Fatalf("worker %+v", up)
	}

	// A table Switchyard can't read keeps the previous one.
	f.apply(controlMessage{Event: "table", Table: json.RawMessage(`{"contract":{"version":2}}`)})
	if f.state.Load().table != s.table {
		t.Error("an unreadable table replaced the previous one")
	}

	// A late gone for an earlier worker that had the same port leaves this
	// one in place.
	f.apply(controlMessage{Event: "gone", Address: "127.0.0.1:51300", Token: "earlier"})
	if f.state.Load().workers["/api/echo/route"] == nil {
		t.Fatal("a gone for another worker's token removed this one")
	}

	f.apply(controlMessage{Event: "gone", Address: "127.0.0.1:51300", Token: "secret"})
	if len(f.state.Load().workers) != 0 {
		t.Errorf("workers after gone: %v", f.state.Load().workers)
	}
	// The state a request already read is unchanged.
	if s.workers["/api/echo/route"] == nil {
		t.Error("gone changed a state a request had already read")
	}
}

func TestABodyOfKnownLengthReachesTheClientChunkByChunk(t *testing.T) {
	sent := make(chan struct{})
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "6")
		io.WriteString(w, "abc")
		w.(http.Flusher).Flush()
		<-sent
		io.WriteString(w, "def")
	})
	// Registered after startDirect's cleanups, so it runs before them and
	// frees the handler even when the test fails.
	release := sync.OnceFunc(func() { close(sent) })
	t.Cleanup(release)
	conn, err := net.Dial("tcp", fx.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	fmt.Fprintf(conn, "GET /api/echo HTTP/1.1\r\nHost: example.com\r\n\r\n")
	res, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatal(err)
	}
	first := make([]byte, 3)
	if _, err := io.ReadFull(res.Body, first); err != nil || string(first) != "abc" {
		t.Fatalf("first chunk %q, %v", first, err)
	}
	release()
	if rest, err := io.ReadAll(res.Body); err != nil || string(rest) != "def" {
		t.Fatalf("rest %q, %v", rest, err)
	}
}

func TestBodylessRequestsWithAnIdempotencyKeyGoToNode(t *testing.T) {
	// Go's Transport resends a request whose reused connection closes before
	// a response arrives when it counts the request as replayable, which a
	// bodyless request with an Idempotency-Key is. Node's client never does.
	var mu sync.Mutex
	seen := map[string]int{}
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seen[r.Method]++
		mu.Unlock()
		if r.Method != "GET" {
			panic(http.ErrAbortHandler)
		}
	})
	// Leaves an idle connection to the worker for the next request to reuse.
	if res := fx.raw(t, "GET /api/echo HTTP/1.1"); !strings.HasPrefix(res, "HTTP/1.1 200 ") {
		t.Fatalf("%q", res)
	}
	for _, name := range []string{"Idempotency-Key", "X-Idempotency-Key"} {
		fx.raw(t, "POST /api/echo HTTP/1.1\r\n"+name+": k\r\nContent-Length: 0")
	}
	mu.Lock()
	defer mu.Unlock()
	if seen["POST"] > 0 {
		t.Errorf("the worker got the POST %d times, want it to go to Node", seen["POST"])
	}
}

func TestADirectResponseCanArriveBeforeTheUploadFinishes(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		// The stand-in for the worker answers after the first body byte, then
		// reads the rest of the upload, as a route.go behind Node can.
		controller := http.NewResponseController(w)
		if err := controller.EnableFullDuplex(); err != nil {
			t.Error(err)
			return
		}
		var first [1]byte
		if _, err := io.ReadFull(r.Body, first[:]); err != nil {
			t.Error(err)
			return
		}
		io.WriteString(w, "first")
		controller.Flush()
		rest, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("reading the rest of the upload: %v", err)
		}
		io.WriteString(w, "-"+string(rest))
	})
	conn, err := net.Dial("tcp", fx.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	io.WriteString(conn, "POST /api/echo HTTP/1.1\r\nHost: example.com\r\nContent-Length: 4\r\n\r\na")
	reader := bufio.NewReader(conn)
	res, err := http.ReadResponse(reader, &http.Request{Method: http.MethodPost})
	if err != nil {
		t.Fatalf("response before the upload finished: %v", err)
	}
	defer res.Body.Close()
	var first [5]byte
	if _, err := io.ReadFull(res.Body, first[:]); err != nil || string(first[:]) != "first" {
		t.Fatalf("first chunk %q, %v", first, err)
	}
	// Only now send the rest of the body.
	io.WriteString(conn, "bcd")
	rest, err := io.ReadAll(res.Body)
	if err != nil || string(rest) != "-bcd" {
		t.Fatalf("rest %q, %v", rest, err)
	}
}

func TestADirectAnswerSentMidUploadClosesTheConnection(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		// The worker answers without reading the rest of the body (the
		// stand-in has to allow that, as a route.go behind Node can).
		controller := http.NewResponseController(w)
		if err := controller.EnableFullDuplex(); err != nil {
			t.Error(err)
		}
		w.WriteHeader(http.StatusForbidden)
		controller.Flush()
	})
	conn, err := net.Dial("tcp", fx.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	io.WriteString(conn, "POST /api/echo HTTP/1.1\r\nHost: example.com\r\nContent-Length: 10\r\n\r\na")
	res, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: http.MethodPost})
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	// The rest of the body is still on the connection; reusing it would read
	// those bytes as the next request.
	if res.StatusCode != http.StatusForbidden || !res.Close {
		t.Fatalf("status %d, close %v", res.StatusCode, res.Close)
	}
}

func TestADirectUploadThatHitsTheRequestTimeoutGets408(t *testing.T) {
	fx := startDirectWithTimeout(t, func(w http.ResponseWriter, r *http.Request) {
		io.ReadAll(r.Body)
		io.WriteString(w, "worker")
	}, 300*time.Millisecond)
	conn, err := net.Dial("tcp", fx.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	// Headers announce a 10-byte body; only 1 byte ever comes.
	io.WriteString(conn, "POST /api/echo HTTP/1.1\r\nHost: example.com\r\nContent-Length: 10\r\n\r\nx")
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	answer, err := io.ReadAll(conn)
	if err != nil {
		t.Fatalf("connection not closed by the server: %v", err)
	}
	// Node answers a request that hits its requestTimeout with 408, from its
	// HTTP server, outside the compression middleware: no Vary.
	if !strings.HasPrefix(string(answer), "HTTP/1.1 408 Request Timeout\r\n") {
		t.Errorf("answered %q, want 408 Request Timeout", answer)
	}
	if strings.Contains(string(answer), "Vary:") {
		t.Errorf("answered %q, want no Vary", answer)
	}
	select {
	case <-fx.worker:
	default:
		t.Error("the upload went to Node, want the worker")
	}
}

func TestADirectEarlyAnswerLetsTheUploadFinishAndKeepsTheConnection(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		// Answers before reading the upload, as Node's worker can.
		http.NewResponseController(w).EnableFullDuplex()
		w.Header().Set("Content-Length", "2")
		w.WriteHeader(http.StatusForbidden)
		io.WriteString(w, "no")
		w.(http.Flusher).Flush()
	})
	conn, err := net.Dial("tcp", fx.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(10 * time.Second))
	const size = 100 << 10
	io.WriteString(conn, "POST /api/echo HTTP/1.1\r\nHost: example.com\r\nContent-Length: "+strconv.Itoa(size)+"\r\n\r\n")
	reader := bufio.NewReader(conn)
	done := make(chan error, 1)
	go func() {
		chunk := strings.Repeat("x", 1<<10)
		for sent := 0; sent < size; sent += len(chunk) {
			if _, err := io.WriteString(conn, chunk); err != nil {
				done <- err
				return
			}
			time.Sleep(2 * time.Millisecond)
		}
		done <- nil
	}()
	res, err := http.ReadResponse(reader, &http.Request{Method: http.MethodPost})
	if err != nil {
		t.Fatalf("no answer: %v", err)
	}
	io.Copy(io.Discard, res.Body)
	if res.StatusCode != http.StatusForbidden || res.Close {
		t.Errorf("got %d with Close=%v, want 403 keeping the connection", res.StatusCode, res.Close)
	}
	// Node reads and discards the rest of the upload, so the client finishes
	// sending and can use the connection again.
	if err := <-done; err != nil {
		t.Fatalf("upload cut off after the answer: %v", err)
	}
	io.WriteString(conn, "GET /api/echo HTTP/1.1\r\nHost: example.com\r\n\r\n")
	if _, err := http.ReadResponse(reader, nil); err != nil {
		t.Errorf("connection not kept after the answer: %v", err)
	}
}

func TestABrokenDirectUploadGets400AsFromNode(t *testing.T) {
	for name, upload := range map[string]string{
		// The client stops after 4 of the 10 bytes it announced.
		"short body": "POST /api/echo HTTP/1.1\r\nHost: example.com\r\nContent-Length: 10\r\n\r\nabcd",
		// "zz" isn't a chunk length.
		"bad chunk": "POST /api/echo HTTP/1.1\r\nHost: example.com\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\nabcd\r\n0\r\n\r\n",
	} {
		t.Run(name, func(t *testing.T) {
			fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
				io.ReadAll(r.Body)
				io.WriteString(w, "worker")
			})
			conn, err := net.Dial("tcp", fx.addr)
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			io.WriteString(conn, upload)
			conn.(*net.TCPConn).CloseWrite()
			conn.SetReadDeadline(time.Now().Add(5 * time.Second))
			answer, err := io.ReadAll(conn)
			if err != nil {
				t.Fatalf("connection not closed by the server: %v", err)
			}
			// Node's HTTP server answers a body it can't read with 400 and
			// closes the connection.
			if !strings.HasPrefix(string(answer), "HTTP/1.1 400 Bad Request\r\n") || !strings.Contains(string(answer), "Connection: close\r\n") {
				t.Errorf("answered %q, want 400 Bad Request and Connection: close", answer)
			}
		})
	}
}

func TestAnEmptyHostGetsTheForwardedHostNodeWouldSend(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "go") })
	conn, err := net.Dial("tcp", fx.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	io.WriteString(conn, "GET /api/echo HTTP/1.1\r\nHost:\r\nConnection: close\r\n\r\n")
	io.ReadAll(conn)
	r := <-fx.worker
	// Through Node, Switchyard's public host replaces the empty Host, and
	// Node fills X-Forwarded-Host with it.
	if r.Host == "" || r.Header.Get("X-Forwarded-Host") != r.Host {
		t.Errorf("Host %q, X-Forwarded-Host %q", r.Host, r.Header.Get("X-Forwarded-Host"))
	}
}

func TestAnEmptyBodyOfUnknownLengthGetsContentLengthZero(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		// Sends the headers chunked, then no body.
		w.(http.Flusher).Flush()
	})
	// Node sends the headers with the first chunk or at the end, so an
	// empty body goes out with Content-Length: 0. With compression on,
	// Node's middleware sends it chunked instead; through gzhttp it gets
	// Content-Length: 0 too.
	for _, compress := range []string{`"compress":true`, `"compress":false`} {
		fx.switchyard.apply(controlMessage{Event: "table", Table: json.RawMessage(strings.Replace(testTable, `"compress":true`, compress, 1))})
		res := fx.raw(t, "GET /api/echo HTTP/1.1\r\nAccept-Encoding: gzip")
		if !strings.Contains(res, "\r\nContent-Length: 0\r\n") || strings.Contains(res, "chunked") {
			t.Errorf("%s: response %q", compress, res)
		}
	}
}

// When a reused connection closes after the worker read the request, Go's
// Transport sends a GET again on a new connection. If the worker is gone by
// then, that dial fails, but the worker already handled the request: it must
// not run again in Node.
func TestARequestTheWorkerAlreadyGotIsNotHandedToNode(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {})
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	worker := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			io.WriteString(w, "go")
			return
		}
		// The worker exits after reading the request, before answering.
		ln.Close()
		conn, _, _ := w.(http.Hijacker).Hijack()
		conn.Close()
	})}
	go worker.Serve(ln)
	t.Cleanup(func() { worker.Close() })
	fx.announce(ln.Addr().String(), "/api/echo/route")

	if res := fx.raw(t, "GET /api/echo HTTP/1.1"); !strings.HasSuffix(res, "go") {
		t.Fatalf("first response %q", res)
	}
	res := fx.raw(t, "GET /api/echo HTTP/1.1")
	if !strings.HasPrefix(res, "HTTP/1.1 500 ") {
		t.Errorf("second response %q", res)
	}
	select {
	case got := <-fx.node:
		t.Errorf("Node ran %s after the worker had it", got.RequestURI)
	default:
	}
	if n := calls.Load(); n != 2 {
		t.Errorf("worker saw %d requests, want 2", n)
	}
}

func TestNodesInternalHeadersAreStrippedWithoutATableDirectBlock(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "go") })
	fx.switchyard.apply(controlMessage{Event: "table", Table: json.RawMessage(`{"contract":{"version":2},"maxHeaderBytes":16384,"goExact":{"/api/echo":"/api/echo/route"}}`)})
	fx.raw(t, "GET /api/echo HTTP/1.1\r\nX-Next-Internal-Forged: 1")
	if got := (<-fx.worker).Header.Get("X-Next-Internal-Forged"); got != "" {
		t.Errorf("worker got X-Next-Internal-Forged: %q", got)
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
	if len(f.state.Load().workers) != 0 {
		t.Errorf("workers from incomplete messages: %v", f.state.Load().workers)
	}
	f.apply(complete)
	f.apply(controlMessage{Event: "gone", Address: "127.0.0.1:51300"})
	if f.state.Load().workers["/api/echo/route"] == nil {
		t.Error("a gone without a token removed a worker")
	}
}

func TestApplyGoneSkipsWorkersWithoutAToken(t *testing.T) {
	f := newSwitchyard(http.NotFoundHandler(), &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 3000}, time.Second)
	f.state.Store(&directState{workers: map[string]*goUpstream{
		"/api/echo/route": {address: "127.0.0.1:51300"},
	}})
	f.apply(controlMessage{Event: "gone", Address: "127.0.0.1:51300", Token: "secret"})
	if f.state.Load().workers["/api/echo/route"] == nil {
		t.Error("a gone removed a worker with no token")
	}
}

func TestADirectResponseDropsEarlyHintsAsNodeDoes(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Link", "</a.css>; rel=preload")
		w.WriteHeader(http.StatusEarlyHints)
		w.Header()["Content-Type"] = nil
		io.WriteString(w, "<html>go</html>")
	})
	res := fx.raw(t, "GET /api/echo HTTP/1.1")
	if !strings.HasPrefix(res, "HTTP/1.1 200 OK\r\n") {
		t.Fatalf("first status line isn't the final response: %q", res)
	}
	// Go's server would guess text/html; Node sends no Content-Type.
	if strings.Contains(res, "Content-Type") {
		t.Errorf("Content-Type after an early hint: %q", res)
	}
}

func TestACompressedResponseAfterEarlyHintsKeepsItsVary(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Link", "</a.css>; rel=preload")
		w.WriteHeader(http.StatusEarlyHints)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Vary", "Origin")
		io.WriteString(w, strings.Repeat("x", 4096))
	})
	res := fx.raw(t, "GET /api/echo HTTP/1.1\r\nAccept-Encoding: gzip")
	if !strings.HasPrefix(res, "HTTP/1.1 200 OK\r\n") || !strings.Contains(res, "Content-Encoding: gzip\r\n") {
		t.Fatalf("response %q, want a gzip 200", res)
	}
	// Node's compression adds Vary: Accept-Encoding to a compressible
	// response whether or not there was an early hint; the worker's own Vary
	// stays too.
	head, _, _ := strings.Cut(res, "\r\n\r\n")
	if !strings.Contains(head, "Vary: Accept-Encoding\r\n") || !strings.Contains(head, "Vary: Origin") {
		t.Errorf("headers %q, want Vary: Accept-Encoding and Origin", head)
	}
}

func TestDirectCompressionVary(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Vary", "Origin")
		if r.URL.Query().Get("case") == "no-transform" {
			w.Header().Add("Cache-Control", "public")
			w.Header().Add("Cache-Control", "no-transform")
		}
		// Above the 1 KiB threshold, so only no-transform keeps it as it is.
		io.WriteString(w, `{"padding":"`+strings.Repeat("x", 2048)+`"}`)
	})
	// gzhttp adds its Vary as a line of its own, where Node's middleware
	// writes one line, "Origin, Accept-Encoding": the same to a cache.
	res := fx.raw(t, "GET /api/echo HTTP/1.1\r\nAccept-Encoding: gzip")
	if !strings.Contains(res, "Content-Encoding: gzip\r\n") || !strings.Contains(res, "Vary: Accept-Encoding\r\n") || !strings.Contains(res, "Vary: Origin\r\n") {
		t.Fatalf("Vary lines: %q", res)
	}
	res = fx.raw(t, "GET /api/echo?case=no-transform HTTP/1.1\r\nAccept-Encoding: gzip")
	if strings.Contains(res, "Content-Encoding") || strings.Contains(res, gzhttp.HeaderNoCompression) {
		t.Fatalf("ignored no-transform in repeated Cache-Control: %q", res)
	}
}

// The compressor holds a response's status until its body's first write or
// its own end. An answer without a body must still reach a gzip client with
// its status while the upload goes on.
func TestADirectEarlyAnswerWithoutABodyKeepsItsStatus(t *testing.T) {
	for _, accept := range []string{"", "Accept-Encoding: gzip\r\n"} {
		fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
			http.NewResponseController(w).EnableFullDuplex()
			w.WriteHeader(http.StatusForbidden)
		})
		conn, err := net.Dial("tcp", fx.addr)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		conn.SetDeadline(time.Now().Add(5 * time.Second))
		io.WriteString(conn, "POST /api/echo HTTP/1.1\r\nHost: example.com\r\n"+accept+"Content-Length: 1000\r\n\r\na")
		res, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: http.MethodPost})
		if err != nil {
			t.Fatalf("%q: no answer: %v", accept, err)
		}
		if res.StatusCode != http.StatusForbidden {
			t.Errorf("%q: status %d, want 403", accept, res.StatusCode)
		}
	}
}

// A request handed to Node is answered on the server's own writer, as on
// Node's path, whether or not the client accepts gzip.
func TestNodeAnswersAHandedBackUploadAsOnItsOwnPath(t *testing.T) {
	start := func(t *testing.T) *directFixture {
		fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {})
		ln, _ := net.Listen("tcp", "127.0.0.1:0")
		dead := ln.Addr().String()
		ln.Close()
		fx.announce(dead, "/api/echo/route")
		return fx
	}
	for _, accept := range []string{"", "Accept-Encoding: gzip\r\n"} {
		t.Run("early answer without a body "+accept, func(t *testing.T) {
			fx := start(t)
			conn, err := net.Dial("tcp", fx.addr)
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			io.WriteString(conn, "POST /api/echo?early= HTTP/1.1\r\nHost: example.com\r\n"+accept+"Content-Length: 1000\r\n\r\na")
			conn.SetDeadline(time.Now().Add(time.Second))
			res, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: http.MethodPost})
			if err != nil {
				t.Fatalf("no answer while the upload goes on: %v", err)
			}
			if res.StatusCode != http.StatusForbidden {
				t.Errorf("status %d, want 403", res.StatusCode)
			}
		})
	}
	t.Run("a body that breaks after the answer closes the connection", func(t *testing.T) {
		fx := start(t)
		conn, err := net.Dial("tcp", fx.addr)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		conn.SetDeadline(time.Now().Add(4 * time.Second))
		io.WriteString(conn, "POST /api/echo?early=no HTTP/1.1\r\nHost: example.com\r\nTransfer-Encoding: chunked\r\n\r\n1\r\na\r\n")
		reader := bufio.NewReader(conn)
		res, err := http.ReadResponse(reader, &http.Request{Method: http.MethodPost})
		if err != nil {
			t.Fatalf("no answer: %v", err)
		}
		io.Copy(io.Discard, res.Body)
		// "zz" isn't a chunk length, so nothing after it may be read as a
		// request.
		io.WriteString(conn, "zz\r\nGET /api/echo HTTP/1.1\r\nHost: example.com\r\n\r\n")
		conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		if _, err := http.ReadResponse(reader, nil); err == nil {
			t.Errorf("the bytes after a broken chunk were answered as a request")
		}
	})
}

func TestUploadsGoDirectly(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		fmt.Fprintf(w, "%s %s", r.Method, body)
	})
	for _, c := range []struct{ head, body, want string }{
		{"POST /api/echo HTTP/1.1\r\nContent-Length: 5", "hello", "POST hello"},
		{"POST /api/echo HTTP/1.1\r\nTransfer-Encoding: chunked", "5\r\nhello\r\n0\r\n\r\n", "POST hello"},
		{"PUT /api/echo HTTP/1.1\r\nContent-Length: 5", "hello", "PUT hello"},
		{"PATCH /api/echo HTTP/1.1\r\nContent-Length: 5", "hello", "PATCH hello"},
	} {
		if res := fx.rawWithBody(t, c.head, c.body); !strings.HasSuffix(res, c.want) {
			t.Errorf("%q: answered %q, want the worker's %q", c.head, res, c.want)
		}
	}
}

// Go's server moves a chunked request's Trailer header out of its headers;
// such a request still goes to Node, as one with a length does.
func TestUploadsThatDeclareATrailerGoToNode(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "go") })
	for _, c := range []struct{ head, body string }{
		{"POST /api/echo HTTP/1.1\r\nTransfer-Encoding: chunked\r\nTrailer: X-Checksum", "5\r\nhello\r\n0\r\nX-Checksum: abc\r\n\r\n"},
		{"POST /api/echo HTTP/1.1\r\nContent-Length: 5\r\nTrailer: X-Checksum", "hello"},
	} {
		if res := fx.rawWithBody(t, c.head, c.body); !strings.HasSuffix(res, "node") {
			t.Errorf("%q: %q", c.head, res)
		}
	}
}

// Go's server closes the connection after a handler that didn't read a long
// upload, and says so. Node's worker proxy drops that Connection header and
// reads the rest of the upload, so the client keeps its connection.
func TestAWorkerThatClosesItsConnectionDoesNotCutTheUpload(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "2")
		w.WriteHeader(http.StatusForbidden)
		io.WriteString(w, "no")
	})
	conn, err := net.Dial("tcp", fx.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(10 * time.Second))
	const size = 400 << 10
	io.WriteString(conn, "POST /api/echo HTTP/1.1\r\nHost: example.com\r\nContent-Length: "+strconv.Itoa(size)+"\r\n\r\n")
	reader := bufio.NewReader(conn)
	done := make(chan error, 1)
	go func() {
		chunk := strings.Repeat("x", 16<<10)
		for sent := 0; sent < size; sent += len(chunk) {
			if _, err := io.WriteString(conn, chunk); err != nil {
				done <- err
				return
			}
			time.Sleep(time.Millisecond)
		}
		done <- nil
	}()
	res, err := http.ReadResponse(reader, &http.Request{Method: http.MethodPost})
	if err != nil {
		t.Fatalf("no answer: %v", err)
	}
	io.Copy(io.Discard, res.Body)
	if res.StatusCode != http.StatusForbidden || res.Close {
		t.Errorf("got %d with Close=%v, want 403 keeping the connection", res.StatusCode, res.Close)
	}
	if err := <-done; err != nil {
		t.Fatalf("upload cut off after the answer: %v", err)
	}
	io.WriteString(conn, "GET /api/echo HTTP/1.1\r\nHost: example.com\r\n\r\n")
	if _, err := http.ReadResponse(reader, nil); err != nil {
		t.Errorf("connection not kept after the answer: %v", err)
	}
}

func TestDirectWorkerResponseHeaderLimit(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Large", strings.Repeat("x", 20*1024))
		io.WriteString(w, "worker response")
	})
	res := fx.raw(t, "GET /api/echo HTTP/1.1")
	if !strings.HasPrefix(res, "HTTP/1.1 500 ") || strings.Contains(res, "worker response") {
		t.Fatalf("oversized response reached the client: %q", res)
	}
	select {
	case <-fx.node:
		t.Error("replayed a request after the worker already handled it")
	default:
	}
}

func TestDirectWorkerResponseBelowNodeHeaderLimit(t *testing.T) {
	const date = "Wed, 18 Nov 2026 10:00:00 GMT"
	// Node counts 16383 bytes, one under its limit. Counting the wire
	// delimiters too would put it over.
	const padding = 16384 - (len("OK") + len("X-Large") + len("Date") + len(date) + len("Content-Type") + len("application/json") + len("Content-Length") + len("2")) - 1
	for name, extra := range map[string]int{"one under": 0, "at the limit": 1} {
		t.Run(name, func(t *testing.T) {
			fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Date", date)
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Content-Length", "2")
				w.Header().Set("X-Large", strings.Repeat("x", padding+extra))
				io.WriteString(w, `{}`)
			})
			res := fx.raw(t, "GET /api/echo HTTP/1.1")
			// Like Node, the check fails at exactly the limit.
			want := "HTTP/1.1 200 OK\r\n"
			if extra == 1 {
				want = "HTTP/1.1 500 "
			}
			if !strings.HasPrefix(res, want) {
				t.Fatalf("response %q, want %q", res, want)
			}
		})
	}
}

func TestDirectHeaderLimitCountsTheFieldsGoMovesOutOfTheHeader(t *testing.T) {
	const date = "Wed, 18 Nov 2026 10:00:00 GMT"
	// With Transfer-Encoding: chunked and Trailer: X-Checksum, which Go's
	// Transport moves out of the header map, Node counts exactly its limit.
	const padding = 16384 - (len("OK") + len("X-Large") + len("Date") + len(date) + len("Content-Type") + len("application/json") + len("Transfer-Encoding") + len("chunked") + len("Trailer") + len("X-Checksum"))
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Date", date)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Trailer", "X-Checksum")
		w.Header().Set("X-Large", strings.Repeat("x", padding))
		io.WriteString(w, `{}`)
		w.Header().Set("X-Checksum", "abc")
	})
	if res := fx.raw(t, "GET /api/echo HTTP/1.1"); !strings.HasPrefix(res, "HTTP/1.1 500 ") {
		t.Fatalf("response %q, want 500", res)
	}
}

func TestDirectHeaderLimitAppliesToEarlyHints(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Link", strings.Repeat("x", 17*1024))
		w.WriteHeader(http.StatusEarlyHints)
		w.Header().Del("Link")
		io.WriteString(w, "worker response")
	})
	// Node's client fails on the oversized 103 before the final response.
	if res := fx.raw(t, "GET /api/echo HTTP/1.1"); !strings.HasPrefix(res, "HTTP/1.1 500 ") || strings.Contains(res, "worker response") {
		t.Fatalf("response %q, want 500", res)
	}
}

func TestADirectResponseDropsTrailerValuesAsNodeDoes(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Query().Get("case") {
		case "announced":
			w.Header().Set("Trailer", "x-b, x-a")
			io.WriteString(w, "body")
			w.Header().Set("X-A", "first-value")
			w.Header().Set("X-B", "second-value")
		case "unannounced":
			io.WriteString(w, "body")
			w.(http.Flusher).Flush()
			// Go's documented way to send a trailer the header didn't announce.
			w.Header().Set(http.TrailerPrefix+"X-Late", "secret-value")
		}
	})
	if res := fx.raw(t, "GET /api/echo?case=unannounced HTTP/1.1"); !strings.HasPrefix(res, "HTTP/1.1 200 OK\r\n") || strings.Contains(res, "secret-value") {
		t.Errorf("unannounced trailer reached the client: %q", res)
	}
	// The Trailer header stays, its names sorted (Go canonicalizes them);
	// the values don't come.
	for i := 0; i < 5; i++ {
		res := fx.raw(t, "GET /api/echo?case=announced HTTP/1.1")
		if !strings.Contains(res, "Trailer: X-A, X-B\r\n") || strings.Contains(res, "-value") {
			t.Fatalf("trailers: %q", res)
		}
	}
}

func TestADirectTrailerSectionUpToNodesLimitDoesNotCutTheResponse(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Trailer", "X-Big")
		io.WriteString(w, "whole body")
		// Larger than Go's default 4 KiB read buffer, below Node's 16 KiB.
		w.Header().Set("X-Big", strings.Repeat("x", 6*1024))
	})
	res := fx.raw(t, "GET /api/echo HTTP/1.1")
	if !strings.HasPrefix(res, "HTTP/1.1 200 OK\r\n") || !strings.Contains(res, "whole body") || !strings.HasSuffix(res, "0\r\n\r\n") {
		t.Errorf("response %q, want the whole chunked body", res)
	}
	if strings.Contains(res, "xxxx") {
		t.Errorf("trailer value reached the client: %q", res)
	}
}

func TestDirectResponsesKeepTheHopByHopHeadersNodePassesOn(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Keep-Alive", "timeout=7")
		w.Header().Set("Proxy-Authenticate", "Basic")
		w.Header().Set("Proxy-Authorization", "Basic eA==")
		w.Header().Set("Proxy-Connection", "keep-alive")
		w.Header().Set("Te", "trailers")
		w.Header().Set("Upgrade", "h2c")
		w.Header().Set("Connection", "X-Hop, Vary")
		w.Header().Set("X-Hop", "listed")
		w.Header().Set("Vary", "Origin")
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{}`)
	})
	res := fx.raw(t, "GET /api/echo HTTP/1.1")
	for _, line := range []string{
		"Keep-Alive: timeout=7", "Proxy-Authenticate: Basic", "Proxy-Authorization: Basic eA==",
		"Proxy-Connection: keep-alive", "Te: trailers", "Upgrade: h2c", "X-Hop: listed",
		// A header Connection names is the worker's, so it's kept next to
		// the compressor's own Vary line.
		"Vary: Origin", "Vary: Accept-Encoding", "Connection: close",
	} {
		if !strings.Contains(res, "\r\n"+line+"\r\n") {
			t.Errorf("missing %q: %q", line, res)
		}
	}
	if strings.Contains(res, "X-Hop, Vary") {
		t.Errorf("worker's Connection header reached the client: %q", res)
	}
}

func TestATrailerHeaderConnectionNamesIsNotPutBack(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Connection", "Trailer")
		w.Header().Set("Trailer", "X-Sum")
		w.Header().Set("Content-Length", "2")
		io.WriteString(w, "ok")
	})
	if res := fx.raw(t, "GET /api/echo HTTP/1.1"); !strings.HasSuffix(res, "ok") || strings.Contains(res, "Trailer:") {
		t.Errorf("response %q", res)
	}
}
