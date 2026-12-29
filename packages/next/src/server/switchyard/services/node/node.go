// Package node forwards requests to the Node server.
package node

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	"sync"
	"time"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/httpserver"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/services"
)

const connectionHeader = "X-Nextjs-Switchyard-Connection"

// New forwards to Node at upstream. public is the address Switchyard
// listens on; upstreamIdle is how long an idle connection to Node stays
// pooled.
//
// Preserve request targets, application headers and response bodies. Ordinary
// response reason phrases use Go's built-in text. The options below compensate
// for other defaults in Go's server and proxy.
func New(upstream string, public *net.TCPAddr, upstreamIdle time.Duration, token string) http.Handler {
	fw := services.NewForwarding(public)

	proxy := &httputil.ReverseProxy{
		// Rewrite builds the request to Node (pr.Out) from the one the client
		// sent (pr.In). It runs once per request, before anything goes to Node.
		Rewrite: func(pr *httputil.ProxyRequest) {
			fw.Rewrite(pr)
			// Connect to Node. Node sees the client's address on the socket it reads the request
			// from (restoreSwitchyardConnection), so a connection to Node must
			// only ever carry one client's requests. Each client connection has
			// its own transport for that (clientTransport); using the client's
			// address as the URL host keeps the shared fallback transport
			// keyed the same way. DialContext below always connects to Node.
			pr.Out.URL.Host = pr.In.RemoteAddr
			_, remotePort, _ := net.SplitHostPort(pr.In.RemoteAddr)
			// Always replace caller-supplied metadata, including headers named
			// in Connection. Node authenticates and removes this before routing.
			pr.Out.Header.Set(connectionHeader, token+";"+net.JoinHostPort(services.ClientIP(pr.In.RemoteAddr, fw.MapIPv4), remotePort))
		},
		// By default the proxy only passes response bytes on when Go's write
		// buffer fills or the response ends (except for event streams and
		// responses of unknown length). -1 writes each chunk to the client as
		// soon as Node sends it, as without Switchyard.
		FlushInterval: -1,
		Transport:     newClientTransport(upstream, upstreamIdle),
		// The proxy copies each response body through a buffer. Without a
		// pool it allocates a new 32 KB buffer per response, most of what
		// Switchyard allocates, and Go's garbage collector then spends CPU
		// freeing them. The pool hands finished buffers to later responses.
		BufferPool: &bufferPool{pool: sync.Pool{}},
		// What happens to a request body Node didn't read to its end is up
		// to finishRequestBody, after the proxy returns. Go's Transport takes
		// a "Connection: close" out of the response's headers (res.Close);
		// finishRequestBody needs to know it was there.
		ModifyResponse: func(res *http.Response) error {
			if body, ok := httpserver.BodyOf(res.Request); ok && res.Close {
				body.UpstreamCloses.Store(true)
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if body, ok := httpserver.BodyOf(r); ok {
				body.SendingDone()
			}
			// When the request was cancelled on the client's side (the client
			// went away, as with a cancelled prefetch, or its upload hit the
			// request timeout), Node logs nothing, so Switchyard doesn't
			// either. The answer below still goes out, so a timed-out upload
			// gets its 502 and its connection closed.
			if !errors.Is(err, context.Canceled) || r.Context().Err() == nil {
				services.ErrorLog.Printf("proxy error: %v", err)
			}
			// If the request had a body, part of it may still be unread (the
			// request timed out mid-upload, or Node went away). In full-duplex
			// mode Go's server keeps the connection open after this answer, and
			// would read the rest of the body as the next request. Closing the
			// connection avoids that, as Go's server does by itself without
			// full-duplex mode.
			if r.ContentLength != 0 {
				w.Header().Set("Connection", "close")
			}
			// When the client's upload hit the request timeout, answer as Node
			// does: 408 Request Timeout. Every other failure is a 502.
			status := http.StatusBadGateway
			if body, ok := httpserver.BodyOf(r); ok && body.TimedOut() {
				status = http.StatusRequestTimeout
			}
			w.WriteHeader(status)
		},
		ErrorLog: services.ErrorLog,
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Go's server guesses a type from the body ("sniffs") when a response
		// has no Content-Type, and Node never does. Marking Content-Type as
		// present but empty stops the guess, so a response without one stays
		// without one. When Node sends one, the proxy's copyHeader adds
		// Node's value to this entry before the headers are written.
		w.Header()["Content-Type"] = nil
		proxy.ServeHTTP(&clientWriter{w}, r)
	})
}

// bufferPool reuses the proxy's 32 KB copy buffers (the size the proxy
// allocates without a pool). sync.Pool lets the garbage collector free
// buffers that sit unused, so an idle Switchyard doesn't keep them.
type bufferPool struct{ pool sync.Pool }

func (b *bufferPool) Get() []byte {
	if buf, ok := b.pool.Get().(*[]byte); ok {
		return *buf
	}
	return make([]byte, 32*1024)
}

// Put zeroes the buffer before shelving it, so bytes from one response never
// sit in a buffer that a later response, possibly another client's, is handed.
// The proxy only ever writes out the bytes it just read into the buffer, so
// the old bytes aren't sent today; clearing keeps it that way if that code
// changes. It costs about 0.2 µs per response for 32 KB (a new zeroed buffer
// from make costs about 3 µs plus garbage collection), so most of the pool's
// saving remains. If the proxy's copy can be shown never to expose bytes past
// what it read, removing the clear saves that 0.2 µs.
func (b *bufferPool) Put(buf []byte) {
	clear(buf)
	b.pool.Put(&buf)
}

// clientWriter is the client's ResponseWriter as the proxy sees it.
type clientWriter struct {
	http.ResponseWriter
}

// WriteHeader puts back the marker that stops Go from guessing a
// Content-Type (see the handler above): the proxy clears the header map after
// each 1xx response it passes on, such as 103 Early Hints.
func (c *clientWriter) WriteHeader(code int) {
	if _, ok := c.Header()["Content-Type"]; !ok && code >= 200 {
		c.Header()["Content-Type"] = nil
	}
	c.ResponseWriter.WriteHeader(code)
}

func (c *clientWriter) Unwrap() http.ResponseWriter { return c.ResponseWriter }
