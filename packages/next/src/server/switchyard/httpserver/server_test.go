package httpserver

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

// newTestServer is New for a test that doesn't follow the clients.
func newTestServer(handler http.Handler, idleTimeout, headerTimeout, requestTimeout time.Duration, maxHeaderBytes int) *http.Server {
	connected := func(ctx context.Context, _ net.Conn) context.Context { return ctx }
	return New(handler, connected, func(net.Conn) {}, idleTimeout, headerTimeout, requestTimeout, maxHeaderBytes)
}

func TestRejectsOversizedIncompleteHeadersBeforeReachingNode(t *testing.T) {
	for _, limit := range []int{8192, 16384, 32768} {
		t.Run(fmt.Sprint(limit), func(t *testing.T) {
			seen := make(chan struct{}, 1)
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			srv := newTestServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				seen <- struct{}{}
			}), time.Second, 30*time.Second, 0, limit)
			go srv.Serve(Listener{ln})
			defer srv.Close()
			conn, err := net.Dial("tcp", ln.Addr().String())
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			conn.SetDeadline(time.Now().Add(5 * time.Second))
			// No terminating blank line: rejection must happen while reading,
			// without waiting for either Node or the 30-second header deadline.
			io.WriteString(conn, "GET / HTTP/1.1\r\nHost: shop.example.com\r\nX-Large: "+strings.Repeat("a", limit))
			res, err := http.ReadResponse(bufio.NewReader(conn), nil)
			if err != nil {
				t.Fatalf("oversized incomplete headers were not rejected: %v", err)
			}
			res.Body.Close()
			if res.StatusCode != http.StatusRequestHeaderFieldsTooLarge {
				t.Fatalf("status = %d, want 431", res.StatusCode)
			}
			select {
			case <-seen:
				t.Fatal("oversized headers reached the handler")
			default:
			}
		})
	}
}

func TestClosesAConnectionWhoseHeadersNeverFinish(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	upstreamHit := make(chan struct{}, 1)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { upstreamHit <- struct{}{} })
	switchyard := newTestServer(handler, 5*time.Second, 200*time.Millisecond, 0, 16<<10)
	go switchyard.Serve(Listener{ln})
	t.Cleanup(func() { switchyard.Close() })

	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	// Headers without the blank line that ends them.
	io.WriteString(conn, "GET / HTTP/1.1\r\nHost: shop.example.com\r\n")

	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	start := time.Now()
	_, err = io.ReadAll(conn)
	if err != nil {
		t.Fatalf("connection not closed by the server: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Errorf("closed after %v, want about the 200ms header timeout", elapsed)
	}
	select {
	case <-upstreamHit:
		t.Error("an incomplete request reached the handler")
	default:
	}
}
