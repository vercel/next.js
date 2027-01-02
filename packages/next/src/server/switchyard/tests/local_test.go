package tests

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/contracts"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/dispatch"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/files"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/httpserver"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/router"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/services/node"
)

func localServer(t *testing.T, table *contracts.Table, handler http.HandlerFunc) (*http.Server, *client) {
	t.Helper()
	upstream := httptest.NewServer(handler)
	t.Cleanup(upstream.Close)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	toNode := node.New(upstream.Listener.Addr().String(), ln.Addr().(*net.TCPAddr), 4*time.Second, testToken)
	d := dispatch.New(toNode, files.Serve)
	d.Update(router.Load(table), nil)
	srv := newServer(d, time.Minute, time.Minute, time.Minute, 16384)
	go func() { _ = srv.Serve(httpserver.Listener{Listener: ln}) }()
	t.Cleanup(func() { _ = srv.Close() })
	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if err := conn.SetDeadline(time.Now().Add(3 * time.Second)); err != nil {
		t.Fatal(err)
	}
	return srv, &client{conn, t, bufio.NewReader(conn)}
}

func fileTable(t *testing.T) *contracts.Table {
	t.Helper()
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "one.txt"), []byte(strings.Repeat("one", 512)), 0600); err != nil {
		t.Fatal(err)
	}
	return &contracts.Table{MaxHeaderBytes: 16384, Compress: true, Files: []contracts.Folder{{
		Root: root, CacheControl: "public",
		Entries: map[string]contracts.Asset{"/one.txt": {Name: "one.txt", ContentType: "text/plain", Compressible: true}},
	}}}
}

func TestFileWithRequestBodyGoesToNode(t *testing.T) {
	for name, body := range map[string]string{
		"length":  "Content-Length: 3\r\n\r\nabc",
		"chunked": "Transfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n",
	} {
		t.Run(name, func(t *testing.T) {
			srv, c := localServer(t, fileTable(t), func(w http.ResponseWriter, r *http.Request) {
				data, err := io.ReadAll(r.Body)
				if err != nil {
					t.Error(err)
				}
				w.WriteHeader(http.StatusAccepted)
				fmt.Fprintf(w, "%s %s", r.RequestURI, data)
			})
			head := "GET /one.txt HTTP/1.1\r\nHost: localhost\r\n"
			c.send(head + body)
			res, got := c.response()
			if res.StatusCode != http.StatusAccepted || got != "/one.txt abc" {
				t.Fatalf("Node response: %d %q", res.StatusCode, got)
			}
			// The same path without a body still gets a direct answer.
			c.send(head + "\r\n")
			if res, _ := c.response(); res.StatusCode != http.StatusOK {
				t.Fatalf("direct response: %d", res.StatusCode)
			}
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			defer cancel()
			if err := srv.Shutdown(ctx); err != nil {
				t.Fatal(err)
			}
		})
	}
}
