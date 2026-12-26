package tests

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

// client is one connection to Switchyard, for tests that write a request in
// parts or send several.
type client struct {
	net.Conn
	t  *testing.T
	in *bufio.Reader
}

func (fx *directFixture) connect(t *testing.T) *client {
	t.Helper()
	conn, err := net.Dial("tcp", fx.addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	return &client{conn, t, bufio.NewReader(conn)}
}

func (c *client) send(text string) {
	c.t.Helper()
	if _, err := io.WriteString(c, text); err != nil {
		c.t.Fatal(err)
	}
}

func (c *client) response() (*http.Response, string) {
	c.t.Helper()
	res, err := http.ReadResponse(c.in, nil)
	if err != nil {
		c.t.Fatal(err)
	}
	body, err := io.ReadAll(res.Body)
	if err != nil {
		c.t.Fatal(err)
	}
	return res, string(body)
}

// closed checks that Switchyard ends the connection without another response.
// io.ReadAll returns a nil error only at the end of the stream, so a read
// that is still waiting when the deadline passes fails here instead of
// passing as a closed connection.
func (c *client) closed() {
	c.t.Helper()
	rest, err := io.ReadAll(c.in)
	if err != nil {
		c.t.Errorf("the connection was not closed: %v", err)
	}
	if len(rest) > 0 {
		c.t.Errorf("after the response: %q", rest)
	}
}

// noNode checks that Node got nothing.
func (fx *directFixture) noNode(t *testing.T) {
	t.Helper()
	select {
	case r := <-fx.node:
		t.Errorf("Node got %s %s", r.Method, r.RequestURI)
	default:
	}
}

func echoBody(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	fmt.Fprintf(w, "%s %d %s", r.Method, r.ContentLength, body)
}

// refuse answers 403 without reading the upload.
func refuse(w http.ResponseWriter) {
	http.NewResponseController(w).EnableFullDuplex()
	w.Header().Set("Content-Length", "2")
	w.WriteHeader(http.StatusForbidden)
	io.WriteString(w, "no")
	w.(http.Flusher).Flush()
}

const post = "POST /api/echo HTTP/1.1\r\nHost: example.com\r\n"

func TestRequestsWithABodyGoToTheWorker(t *testing.T) {
	fx := startDirect(t, echoBody)
	c := fx.connect(t)
	// All on one connection: each body ends where the next request starts.
	for _, method := range []string{"POST", "PUT", "PATCH", "DELETE", "OPTIONS", "GET"} {
		head := method + " /api/echo HTTP/1.1\r\nHost: example.com\r\n"
		c.send(head + "Content-Length: 5\r\n\r\nhello")
		if _, body := c.response(); body != method+" 5 hello" {
			t.Errorf("%s with a length: %q", method, body)
		}
		c.send(head + "Transfer-Encoding: chunked\r\n\r\n3\r\nhel\r\n2\r\nlo\r\n0\r\n\r\n")
		if _, body := c.response(); body != method+" -1 hello" {
			t.Errorf("%s chunked: %q", method, body)
		}
	}
	fx.noNode(t)
}

func TestAnUploadWithTrailersGoesToNode(t *testing.T) {
	fx := startDirect(t, echoBody)
	c := fx.connect(t)
	c.send(post + "Transfer-Encoding: chunked\r\nTrailer: X-Checksum\r\n\r\n5\r\nhello\r\n0\r\nX-Checksum: abc\r\n\r\n")
	if _, body := c.response(); body != "node" {
		t.Fatalf("answer %q", body)
	}
	if body, _ := io.ReadAll((<-fx.node).Body); string(body) != "hello" {
		t.Errorf("Node got the body %q", body)
	}
}

func TestAWorkerThatCannotBeReachedHandsTheBodyToNode(t *testing.T) {
	fx := startWithoutWorker(t)
	outcomes := make(chan string, 2)
	fx.goworker.Trace = func(_ string, target, route, why string) {
		outcomes <- target + " " + why
	}
	fx.update()
	c := fx.connect(t)
	for _, framing := range []string{"Content-Length: 5\r\n\r\nhello", "Transfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n"} {
		c.send(post + framing)
		if _, body := c.response(); body != "node" {
			t.Fatalf("answer %q", body)
		}
		select {
		case got := <-outcomes:
			if got != "node worker connection failed" {
				t.Errorf("reported %q", got)
			}
		default:
			t.Error("no outcome for the failed connection")
		}
		if body, _ := io.ReadAll((<-fx.node).Body); string(body) != "hello" {
			t.Errorf("Node got the body %q", body)
		}
	}
}

// Node's answer can overtake an upload that was handed to it, as one that went
// to Node from the start.
func TestNodeCanRefuseAnUploadHandedToIt(t *testing.T) {
	fx := startWithoutWorker(t)
	c := fx.connect(t)
	c.send("POST /api/echo?refuse=1 HTTP/1.1\r\nHost: example.com\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nx\r\n")
	if res, body := c.response(); res.StatusCode != http.StatusForbidden || body != "no" {
		t.Errorf("%d %q", res.StatusCode, body)
	}
	// "zz" isn't a chunk length, so nothing after it is a request.
	c.send("zz\r\nGET /api/echo HTTP/1.1\r\nHost: example.com\r\n\r\n")
	c.closed()
}

// Go's server closes the worker's connection after a handler that leaves a long
// upload unread, and says so. That isn't about the client's connection: the
// client can finish its upload and use the connection again.
func TestAWorkerThatClosesItsConnectionLeavesTheClientsOpen(t *testing.T) {
	fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			io.WriteString(w, "next")
			return
		}
		w.Header().Set("Content-Length", "2")
		w.WriteHeader(http.StatusForbidden)
		io.WriteString(w, "no")
	})
	c := fx.connect(t)
	// The upload looks like requests, which must never be answered.
	part := strings.Repeat("GET / HTTP/1.1\r\nHost: example.com\r\n\r\n", 400)
	const parts = 30
	c.send(fmt.Sprintf("%sContent-Length: %d\r\n\r\n", post, parts*len(part)))
	sent := make(chan error, 1)
	go func() {
		for range parts {
			if _, err := io.WriteString(c, part); err != nil {
				sent <- err
				return
			}
			time.Sleep(time.Millisecond)
		}
		sent <- nil
	}()
	if res, body := c.response(); res.StatusCode != http.StatusForbidden || body != "no" || res.Close {
		t.Errorf("%d %q, closes %v", res.StatusCode, body, res.Close)
	}
	if err := <-sent; err != nil {
		t.Fatalf("the upload was cut off: %v", err)
	}
	c.send("GET /api/echo HTTP/1.1\r\nHost: example.com\r\n\r\n")
	if _, body := c.response(); body != "next" {
		t.Errorf("the next request got %q", body)
	}
	fx.noNode(t)
}

// Go's server ends an answer without a length only once the handler returns,
// so Switchyard can't wait for the rest of the upload and closes the
// connection. The status goes out even though the compressor holds it until
// the body's first byte.
func TestARefusalWithoutALengthClosesTheConnection(t *testing.T) {
	for _, accept := range []string{"", "Accept-Encoding: gzip\r\n"} {
		fx := startDirect(t, func(w http.ResponseWriter, r *http.Request) {
			controller := http.NewResponseController(w)
			controller.EnableFullDuplex()
			w.WriteHeader(http.StatusForbidden)
			controller.Flush()
		})
		c := fx.connect(t)
		c.send(post + accept + "Content-Length: 1000\r\n\r\nx")
		if res, body := c.response(); res.StatusCode != http.StatusForbidden || body != "" || !res.Close {
			t.Errorf("%q: %d %q, closes %v", accept, res.StatusCode, body, res.Close)
		}
		c.closed()
		fx.noNode(t)
	}
}

// Whatever went wrong, the request ends with a 500, and nothing after the
// upload is read as another request.
func TestAnUploadThatFailsGetsA500(t *testing.T) {
	read := func(w http.ResponseWriter, r *http.Request) { io.ReadAll(r.Body) }
	for name, test := range map[string]struct {
		upload string
		ends   bool // the client ends its side after the upload
		worker http.HandlerFunc
	}{
		"ends early": {"Content-Length: 10\r\n\r\nhello", true, read},
		"bad chunk":  {"Transfer-Encoding: chunked\r\n\r\nzz\r\nGET / HTTP/1.1\r\nHost: example.com\r\n\r\n", false, read},
		"times out":  {"Accept-Encoding: gzip\r\nContent-Length: 10\r\n\r\nhello", false, read},
		"worker fails": {"Content-Length: 5\r\n\r\nhello", true, func(w http.ResponseWriter, r *http.Request) {
			io.ReadAll(r.Body)
			panic(http.ErrAbortHandler)
		}},
	} {
		t.Run(name, func(t *testing.T) {
			fx := startDirectWithTimeout(t, 300*time.Millisecond, test.worker)
			c := fx.connect(t)
			c.send(post + test.upload)
			if test.ends {
				c.Conn.(*net.TCPConn).CloseWrite()
			}
			if res, _ := c.response(); res.StatusCode != http.StatusInternalServerError {
				t.Errorf("status %d", res.StatusCode)
			}
			c.closed()
			fx.noNode(t)
		})
	}
}
