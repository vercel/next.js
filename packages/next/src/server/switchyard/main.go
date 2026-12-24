// switchyard owns `next start`'s public port and forwards requests, unchanged,
// to the Node server on a private loopback port. Once Node sends it a route
// table, it sends route.go requests that Node would pass on unchanged straight
// to their Go workers instead (direct.go, and the routing package for the
// decision).
//
// Contract with Node (packages/next/src/server/lib/switchyard.ts):
//
//		switchyard --listen :3000 --upstream 127.0.0.1:51234 \
//		  --idle-timeout-ms 5000 --header-timeout-ms 60000 \
//		  --request-timeout-ms 300000 --upstream-idle-ms 4000 --max-header-bytes 16384 \
//		  --max-header-lines 1000
//
//	  - Every flag is required. Node passes every behavior value, read off its
//	    own server, so Switchyard has no defaults of its own.
//	  - Node passes the connection metadata secret in __NEXT_PRIVATE_SWITCHYARD_TOKEN.
//	  - Once it listens, it prints `NEXT_SWITCHYARD_READY <port>` on stdout.
//	  - If it can't listen, it prints the error on stderr and exits 1; Node
//	    reports "Failed to start server".
//	  - Node writes control messages to stdin, one JSON object per line
//	    (control.go): the route table, then route.go workers as they start
//	    and stop.
//	  - On stdin EOF (Node exited or asked it to stop), SIGINT or SIGTERM it
//	    stops accepting, finishes in-flight requests and exits 0.
//	  - It runs Go code on at most 4 threads at once; a GOMAXPROCS environment
//	    variable overrides that.
package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/http/httputil"
	"net/textproto"
	"os"
	"os/signal"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// config is the command line. Node sets every field.
type config struct {
	listen   string
	upstream string
	// Client keep-alive: Node's keepAliveTimeout, or --keepAliveTimeout.
	idleTimeout time.Duration
	// Node's headersTimeout: how long a client may take to send its request
	// headers. Without it, clients that never finish their headers would hold
	// Switchyard's connections forever, and Node, which only sees complete
	// requests, couldn't time them out.
	headerTimeout time.Duration
	// Node's requestTimeout: how long a client may take to send the whole
	// request, headers and body. Node's own limit doesn't cover Switchyard's
	// side of the connection: a request Go's server answers itself never
	// reaches Node, and Go keeps reading a body Node has stopped waiting for.
	// 0 means no limit, as in Node.
	requestTimeout time.Duration
	// How long Switchyard keeps an idle connection to Node: below Node's
	// keep-alive, so a request never goes out on a connection Node is
	// closing.
	upstreamIdle time.Duration
	// Node's effective public header budget, including --max-http-header-size,
	// counted as Node counts it (nodeHeaderBytes).
	maxHeaderBytes int
	// How many header lines Node reads from a request.
	maxHeaderLines int
}

// net/http adds this read-buffer allowance to Server.MaxHeaderBytes.
const headerReadAllowance = 4096
const connectionHeader = "X-Nextjs-Switchyard-Connection"

func parseConfig(args []string) (config, error) {
	flags := flag.NewFlagSet("switchyard", flag.ContinueOnError)
	listen := flags.String("listen", "", "public address, like :3000 or 127.0.0.1:3000")
	upstream := flags.String("upstream", "", "Node's private address, like 127.0.0.1:51234")
	idleMs := flags.Int("idle-timeout-ms", 0, "how long an idle client connection stays open")
	headerMs := flags.Int("header-timeout-ms", 0, "how long a client may take to send request headers")
	requestMs := flags.Int("request-timeout-ms", 0, "how long a client may take to send a whole request; 0 means no limit")
	upstreamIdleMs := flags.Int("upstream-idle-ms", 0, "how long an idle connection to Node stays pooled")
	maxHeaderBytes := flags.Int("max-header-bytes", 0, "Node's maximum request header size")
	maxHeaderLines := flags.Int("max-header-lines", 0, "how many request header lines Node reads")
	if err := flags.Parse(args); err != nil {
		return config{}, err
	}
	set := map[string]bool{}
	flags.Visit(func(f *flag.Flag) { set[f.Name] = true })
	var missing []string
	flags.VisitAll(func(f *flag.Flag) {
		if !set[f.Name] {
			missing = append(missing, "--"+f.Name)
		}
	})
	if len(missing) > 0 {
		return config{}, fmt.Errorf("missing %s", strings.Join(missing, ", "))
	}
	// A non-positive MaxHeaderBytes enables Go's 1 MiB default. Refuse budgets
	// smaller than Go can enforce, rather than silently increasing Node's limit.
	if *maxHeaderBytes <= headerReadAllowance {
		return config{}, fmt.Errorf("--max-header-bytes must be greater than %d", headerReadAllowance)
	}
	// Go reads 0 differently from Node for two of these: an idle timeout of 0
	// falls back to the request timeout, and an IdleConnTimeout of 0 keeps
	// idle connections to Node forever. The launcher never passes either, so
	// refuse them rather than guess. Negative values are always mistakes.
	for _, f := range []struct {
		name     string
		value    int
		positive bool
	}{
		{"max-header-lines", *maxHeaderLines, true},
		{"idle-timeout-ms", *idleMs, true},
		{"upstream-idle-ms", *upstreamIdleMs, true},
		{"header-timeout-ms", *headerMs, false},
		{"request-timeout-ms", *requestMs, false},
	} {
		if f.value < 0 || (f.positive && f.value == 0) {
			return config{}, fmt.Errorf("--%s can't be %d", f.name, f.value)
		}
	}
	ms := func(n int) time.Duration { return time.Duration(n) * time.Millisecond }
	return config{
		listen:         *listen,
		upstream:       *upstream,
		idleTimeout:    ms(*idleMs),
		headerTimeout:  ms(*headerMs),
		requestTimeout: ms(*requestMs),
		upstreamIdle:   ms(*upstreamIdleMs),
		maxHeaderBytes: *maxHeaderBytes,
		maxHeaderLines: *maxHeaderLines,
	}, nil
}

func main() {
	// runtime.GOMAXPROCS(0) reads the current limit without changing it. Only
	// a different value is set: from Go 1.25, any call that sets the limit
	// also turns off Go's own updates of it.
	current := runtime.GOMAXPROCS(0)
	if threads := threadsToUse(os.Getenv("GOMAXPROCS"), current); threads != current {
		runtime.GOMAXPROCS(threads)
	}

	cfg, err := parseConfig(os.Args[1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, "switchyard:", err)
		os.Exit(2)
	}
	token := os.Getenv("__NEXT_PRIVATE_SWITCHYARD_TOKEN")
	if token == "" {
		fmt.Fprintln(os.Stderr, "switchyard: missing connection authentication token")
		os.Exit(2)
	}

	ln, err := net.Listen("tcp", cfg.listen)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	addr := ln.Addr().(*net.TCPAddr)

	f := newSwitchyard(newProxy(cfg.upstream, addr, cfg.upstreamIdle, token), addr, cfg.upstreamIdle)
	srv := newServer(f, cfg.idleTimeout, cfg.headerTimeout, cfg.requestTimeout, cfg.maxHeaderBytes, cfg.maxHeaderLines)

	fmt.Printf("NEXT_SWITCHYARD_READY %d\n", addr.Port)

	stopped := make(chan struct{})
	go func() {
		<-stopRequested(f.apply)
		// No deadline: like Node's server.close(), wait for every in-flight
		// request, however long it streams. Shutdown doesn't wait for
		// connections taken over for a WebSocket upgrade, so those end when
		// the process exits.
		if err := srv.Shutdown(context.Background()); err != nil {
			fmt.Fprintln(os.Stderr, "switchyard: shutdown:", err)
		}
		close(stopped)
	}()

	if err := srv.Serve(clientSocketListener{ln}); !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintln(os.Stderr, "switchyard:", err)
		os.Exit(1)
	}
	<-stopped
}

// maxThreads is Switchyard's default limit on threads running Go code at once.
const maxThreads = 4

// threadsToUse returns how many threads may run Switchyard's Go code at once:
// at most maxThreads, unless the user chose a limit with GOMAXPROCS.
// Go runs Go code on as many threads at once as there are cores the process
// may use (GOMAXPROCS). On a machine with many cores, most of those threads
// spend their CPU waking each other and in the scheduler, which costs more per
// request than the forwarding itself. Four threads keep that overhead low and
// still serve route.go requests, which Switchyard sends to the Go worker
// without Node, as fast as no limit does; with two, Switchyard itself became
// the bottleneck for those requests under load.
// env is the GOMAXPROCS environment variable, and current is the limit Go
// already applied: GOMAXPROCS when it holds a number Go accepts, otherwise one
// per core.
func threadsToUse(env string, current int) int {
	if goAcceptsGOMAXPROCS(env) {
		return current // the user chose the limit; keep it
	}
	return min(current, maxThreads) // Go's default (one per core), at most maxThreads
}

// goAcceptsGOMAXPROCS reports whether Go's runtime uses env as the limit: a
// whole number above 0 that fits in 32 bits, written with digits only (Go's
// parser rejects a leading +, which strconv would accept).
func goAcceptsGOMAXPROCS(env string) bool {
	if env == "" || env[0] < '0' || env[0] > '9' {
		return false
	}
	n, err := strconv.ParseInt(env, 10, 32)
	return err == nil && n > 0
}

// Node parity: Go's server must not refuse a request head that Node's count
// accepts, so its own limit sits above Node's.
//
// goHeaderBytes is the most request-head bytes Go's server reads before it
// answers 431 itself: more than any request whose headers are within Node's
// limits (maxHeaderBytes by Node's count, maxHeaderLines lines) can take on
// the wire. Node's count leaves out the method, the protocol version, ": "
// and the line endings (at most 4 bytes a line); the rest covers the request
// line and extra spaces. Requests below it get Node's own checks
// (withNodeHeaderLimits).
func goHeaderBytes(maxHeaderBytes, maxHeaderLines int) int {
	return maxHeaderBytes + 4*maxHeaderLines + 1024
}

// newServer is the public server. It times out what Node times out: idle
// keep-alive connections, request headers, and whole requests. Responses
// aren't limited, so long streams aren't cut off, as in Node. Requests whose
// headers are over Node's limits are refused as Node refuses them.
func newServer(handler http.Handler, idleTimeout, headerTimeout, requestTimeout time.Duration, maxHeaderBytes, maxHeaderLines int) *http.Server {
	// Each client connection gets its own connections to Node (see
	// clientUpstream). ConnContext hands the request handler that client's
	// set, and ConnState closes the set's idle connections to Node as soon
	// as the client's connection closes or is taken over for an upgrade.
	var upstreams sync.Map // net.Conn -> *clientUpstream
	return &http.Server{
		// Node parity: refuse requests over Node's header limits as Node does.
		Handler: withNodeHeaderLimits(handler, maxHeaderBytes, maxHeaderLines),
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			upstream := newClientUpstream()
			upstreams.Store(c, upstream)
			if socket, ok := c.(*clientSocket); ok {
				ctx = context.WithValue(ctx, clientSocketKey{}, socket)
			}
			return context.WithValue(ctx, clientUpstreamKey{}, upstream)
		},
		ConnState: func(c net.Conn, state http.ConnState) {
			if state != http.StateClosed && state != http.StateHijacked {
				return
			}
			if upstream, ok := upstreams.LoadAndDelete(c); ok {
				if u, ok := upstream.(*clientUpstream); ok {
					u.close()
				}
			}
		},
		IdleTimeout:       idleTimeout,
		ReadHeaderTimeout: headerTimeout,
		MaxHeaderBytes:    goHeaderBytes(maxHeaderBytes, maxHeaderLines) - headerReadAllowance,
		// Reading a request, body included, must finish within Node's
		// requestTimeout. Go clears the deadline when a connection is taken
		// over for a WebSocket upgrade, so those aren't cut off.
		ReadTimeout: requestTimeout,
		// Go's server answers "OPTIONS *" itself by default, reading the body
		// with no deadline and never calling the handler. Forward it to Node
		// instead, as without Switchyard.
		DisableGeneralOptionsHandler: true,
		ErrorLog:                     log.New(os.Stderr, "switchyard: ", 0),
	}
}

// stopRequested is closed on stdin EOF, SIGINT or SIGTERM, whichever comes
// first. Stdin is a pipe from Node, so EOF also means Node has died. Until
// then, each line Node writes there is a control message for apply.
func stopRequested(apply func(controlMessage)) <-chan struct{} {
	stop := make(chan struct{})
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM)
	stdinClosed := make(chan struct{})
	go func() {
		readControl(os.Stdin, apply, func(err error) {
			proxyErrorLog.Printf("control message: %v", err)
		})
		close(stdinClosed)
	}()
	go func() {
		select {
		case <-signals:
		case <-stdinClosed:
		}
		close(stop)
	}()
	return stop
}

// newProxy forwards to Node at upstream. public is the address Switchyard
// listens on; upstreamIdle is how long an idle connection to Node stays
// pooled.
//
// Preserve request targets, application headers and response bodies. Ordinary
// response reason phrases use Go's built-in text. The options below compensate
// for other defaults in Go's server and proxy.
func newProxy(upstream string, public *net.TCPAddr, upstreamIdle time.Duration, token string) http.Handler {
	fw := newForwarding(public)

	proxy := &httputil.ReverseProxy{
		// Rewrite builds the request to Node (pr.Out) from the one the client
		// sent (pr.In). It runs once per request, before anything goes to Node.
		Rewrite: func(pr *httputil.ProxyRequest) {
			fw.rewrite(pr)
			// Node parity: Go's proxy also deletes the client's hop-by-hop
			// headers; put them back too. This runs before the connection metadata below is
			// set, so a client can't bring back a value of its own for that
			// header by naming it in Connection.
			restoreHopHeaders(pr.Out.Header, pr.In.Header)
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
			pr.Out.Header.Set(connectionHeader, token+";"+net.JoinHostPort(clientIP(pr.In.RemoteAddr, fw.mapIPv4), remotePort))
		},
		// By default the proxy only passes response bytes on when Go's write
		// buffer fills or the response ends (except for event streams and
		// responses of unknown length). -1 writes each chunk to the client as
		// soon as Node sends it, as without Switchyard.
		FlushInterval: -1,
		Transport:     nodeResponseTransport{newClientTransport(upstream, upstreamIdle)},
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
			// Node parity: put back the hop-by-hop headers the proxy removed
			// and Node sends its client (nodeResponseTransport).
			if node, ok := res.Request.Context().Value(nodeResponseKey{}).(*nodeResponse); ok {
				for name, values := range node.hopHeaders {
					res.Header[name] = values
				}
				// Node parity: Node's Connection header is what it decided
				// about the connection it shares with this one client
				// (clientUpstream): to keep it, with Keep-Alive saying how long,
				// or to close it. Without Switchyard Node says the same to the
				// client, so pass it on. Go's server closes the connection when
				// it says close, and replaces it with close when Go itself must.
				// Go's server decides an HTTP/1.0 client's connection itself, so
				// Node's keep-alive for its own HTTP/1.1 connection doesn't apply
				// there. Leaving out Node's Keep-Alive for HTTP/1.0 isn't
				// parity: Node sends it on an HTTP/1.0 connection it keeps.
				if !res.Request.ProtoAtLeast(1, 1) {
					delete(res.Header, "Keep-Alive")
				} else if node.connection != nil {
					res.Header["Connection"] = node.connection
				}
				// Node parity: after a non-101 answer to an upgrade request the
				// socket belongs to Node's upgrade handler, which ends it.
				if res.StatusCode != http.StatusSwitchingProtocols && isUpgradeRequest(res.Request.Header) {
					res.Header.Set("Connection", "close")
				}
			}
			if body, ok := res.Request.Context().Value(requestBodyKey{}).(*requestBody); ok && res.Close {
				body.upstreamCloses.Store(true)
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if body, ok := r.Context().Value(requestBodyKey{}).(*requestBody); ok {
				body.sendingDone()
			}
			// Node parity: Node took the connection and closed it without an
			// answer (the app destroyed the socket, or Next ended an upgrade
			// it doesn't handle). A client of Node alone sees its connection
			// close and Node logs nothing, so close the client's connection
			// the same way. Go's server closes it without writing anything
			// when the handler panics with ErrAbortHandler.
			// Only when the client's body, if any, was read to its end: a
			// failed read (a broken upload, or one that hit the request
			// timeout) isn't Node's doing, and gets the answers below. And a
			// panic with the upload still coming would make Go's server read
			// up to 256 KB more of it, with no deadline, before closing. Also
			// when Switchyard cut the upload off because Node dropped the
			// connection (cutUpload): reads of it end at once then, and Go's
			// server cancels the request when its own read of the connection
			// ends, so the cancellation is Switchyard's doing.
			if node, ok := r.Context().Value(nodeResponseKey{}).(*nodeResponse); ok && node.connected.Load() && (node.cutUpload.Load() || r.Context().Err() == nil && !bodyUnfinished(r)) {
				panic(http.ErrAbortHandler)
			}
			// When the request was cancelled on the client's side (the client
			// went away, as with a cancelled prefetch, or its upload hit the
			// request timeout), Node logs nothing, so Switchyard doesn't
			// either. The answer below still goes out, so a timed-out upload
			// gets its 502 and its connection closed.
			if !errors.Is(err, context.Canceled) || r.Context().Err() == nil {
				proxyErrorLog.Printf("proxy error: %v", err)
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
			if body, ok := r.Context().Value(requestBodyKey{}).(*requestBody); ok && body.timedOut() {
				status = http.StatusRequestTimeout
			}
			w.WriteHeader(status)
		},
		ErrorLog: proxyErrorLog,
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Go's server guesses a type from the body ("sniffs") when a response
		// has no Content-Type, and Node never does. Marking Content-Type as
		// present but empty stops the guess, so a response without one stays
		// without one. When Node sends one, the proxy's copyHeader adds
		// Node's value to this entry before the headers are written.
		w.Header()["Content-Type"] = nil
		// Go's HTTP/1 server reads the rest of the request body before it
		// sends any of the response. Node doesn't: it can answer (a 403, or a
		// streamed response) while the client is still uploading. Full-duplex
		// mode lets the response go out as Node sends it. It fails only for
		// HTTP/2, which Switchyard doesn't serve, so the error is ignored.
		_ = http.NewResponseController(w).EnableFullDuplex()
		node := newNodeResponse()
		r = r.WithContext(context.WithValue(r.Context(), nodeResponseKey{}, node))
		// The request is done with its connection to Node after this.
		defer node.answered()
		if r.ContentLength != 0 && r.Body != nil && r.Body != http.NoBody {
			// Track whether the body is read to its end before Node answers;
			// ModifyResponse closes the connection if it isn't.
			body := newRequestBody(r.Body)
			ctx := context.WithValue(r.Context(), requestBodyKey{}, body)
			// The Transport reports when it is done sending the request
			// (finishRequestBody waits for it).
			ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
				WroteRequest: func(httptrace.WroteRequestInfo) { body.sendingDone() },
			})
			r = r.WithContext(ctx)
			r.Body = body
			node.onUpstreamClose = cutUpload(body, node, r)
			// The proxy panics when a response breaks off (Node went away
			// mid-response). On a panic Go's server cuts off reads still
			// running and then reads up to 256 KB more of the body itself,
			// with no deadline, before it closes the connection, so stop
			// reading the body first.
			defer func() {
				if p := recover(); p != nil {
					stopReadingBody(body, r)
					panic(p)
				}
			}()
			proxy.ServeHTTP(&clientWriter{w}, r)
			finishRequestBody(body, w, r)
			return
		}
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

// Hijack hands the proxy the client's connection when Node accepts an
// upgrade, such as a WebSocket.
//
// Node parity: Node gives the upgrade handler the bytes the client sent right
// after the request (head) and everything after them. Go's server may have
// read some of those bytes already: they sit in the returned reader's buffer
// (Hijack's documentation says so). The proxy copies only from the
// connection itself, so those bytes would be lost. The returned connection
// reads from the buffer first.
func (c *clientWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(c.ResponseWriter).Hijack()
	if err != nil {
		return nil, nil, err
	}
	return &bufferedConn{Conn: conn, reader: rw.Reader}, rw, nil
}

// bufferedConn is a connection whose reads go through reader, which holds
// bytes already read from it.
type bufferedConn struct {
	net.Conn
	reader *bufio.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) { return c.reader.Read(p) }

type nodeResponseKey struct{}

// nodeResponse is what Switchyard keeps from Node's response before Go's
// proxy changes it.
type nodeResponse struct {
	// The hop-by-hop headers Node sends its client, which the proxy removes.
	hopHeaders http.Header
	// Node's Connection header.
	connection []string
	// Whether a connection to Node was made for the request. The Transport
	// reports it on its own goroutine.
	connected atomic.Bool

	// The rest of these fields serve cutUpload (Node parity) and go with it.
	// The connection to Node the request went out on, set by the Transport
	// on its own goroutine.
	upstreamMu sync.Mutex
	upstream   *keptConn
	// Set by the handler for a request with a body: run if the connection
	// to Node closes while the request is on it (keptConn.onClose).
	onUpstreamClose func()
	// Whether that cut off the client's upload (cutUpload in the handler).
	cutUpload atomic.Bool
}

func newNodeResponse() *nodeResponse {
	return &nodeResponse{hopHeaders: nil, connection: nil, connected: atomic.Bool{}, upstreamMu: sync.Mutex{}, upstream: nil, onUpstreamClose: nil, cutUpload: atomic.Bool{}}
}

// gotConn records the connection to Node the request goes out on, and has it
// report its close to the request (onUpstreamClose).
func (n *nodeResponse) gotConn(conn net.Conn) {
	n.connected.Store(true)
	kept, ok := conn.(*keptConn)
	if !ok {
		return // the shared transport, used only without newServer
	}
	if n.onUpstreamClose != nil {
		kept.onClose.Store(&n.onUpstreamClose)
	}
	n.upstreamMu.Lock()
	defer n.upstreamMu.Unlock()
	n.upstream = kept
}

// answered stops the connection to Node from reporting its close to this
// request.
func (n *nodeResponse) answered() {
	n.upstreamMu.Lock()
	defer n.upstreamMu.Unlock()
	if n.upstream != nil {
		n.upstream.onClose.CompareAndSwap(&n.onUpstreamClose, nil)
	}
}

// rearm has the connection to Node report its close to this request again,
// after answered.
func (n *nodeResponse) rearm() {
	n.upstreamMu.Lock()
	defer n.upstreamMu.Unlock()
	if n.upstream != nil && n.onUpstreamClose != nil {
		n.upstream.onClose.CompareAndSwap(nil, &n.onUpstreamClose)
	}
}

// nodeResponseTransport keeps, in the request's nodeResponse, the parts of
// Node's response that Go's proxy removes before ModifyResponse runs, and
// whether Node was reached at all.
//
// Node parity: Node's server sends its client every header the app set,
// Proxy-Authenticate on a 407 or Upgrade on a 426 included, and its own
// Connection and Keep-Alive.
type nodeResponseTransport struct {
	next http.RoundTripper
}

func (t nodeResponseTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	node, ok := r.Context().Value(nodeResponseKey{}).(*nodeResponse)
	if !ok {
		return t.next.RoundTrip(r)
	}
	// httptrace adds this hook to any the context already has.
	r = r.WithContext(httptrace.WithClientTrace(r.Context(), &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) { node.gotConn(info.Conn) },
		// Node has started answering. For an answer without a body the
		// Transport can close its connection to Node before RoundTrip returns
		// (it doesn't reuse a connection whose upload is still coming), so
		// the close must stop counting as a drop here already.
		GotFirstResponseByte: func() { node.answered() },
		// An informational answer (100 Continue, 103 Early Hints) isn't the
		// answer yet: Node may still drop the request. The final answer after
		// it is only seen once RoundTrip returns.
		Got1xxResponse: func(int, textproto.MIMEHeader) error {
			node.rearm()
			return nil
		},
	}))
	res, err := t.next.RoundTrip(r)
	if err == nil {
		// Node answered, so a close of its connection from now on isn't a
		// drop without an answer: the Transport closes it itself when the
		// upload is still coming after the response (cutUpload).
		node.answered()
		node.hopHeaders = keepHopHeaders(res.Header)
		node.connection = res.Header["Connection"]
		// The Transport takes "Connection: close" out of the header map and
		// reports it as res.Close.
		if res.Close {
			node.connection = []string{"close"}
		}
	}
	return res, err
}

// isUpgradeRequest reports whether h asks to switch protocols, as Go's proxy
// reads it: an Upgrade header, and upgrade among Connection's tokens.
func isUpgradeRequest(h http.Header) bool {
	return h.Get("Upgrade") != "" && slices.ContainsFunc(connectionNames(h), func(name string) bool { return name == "Upgrade" })
}

type requestBodyKey struct{}

// requestBody records how reading the client's request body ended: at a clean
// end (readToEnd), on the request timeout (deadline), or with another error
// such as broken chunked framing. The transport reads the body on its own
// goroutine while ModifyResponse and ErrorHandler check it, hence the atomics.
type requestBody struct {
	io.ReadCloser
	readToEnd atomic.Bool
	deadline  atomic.Bool
	ended     chan struct{} // closed once a read returns any error, io.EOF included
	endOnce   sync.Once
	// Closed once the Transport is done with the request: it has written all
	// of it, given up writing it, or failed (finishRequestBody).
	sent     chan struct{}
	sentOnce sync.Once
	// Reads come from the Transport and, at the end, from finishRequestBody.
	readMu sync.Mutex
	// The upstream's response said "Connection: close".
	upstreamCloses atomic.Bool
}

func newRequestBody(body io.ReadCloser) *requestBody {
	return &requestBody{
		ReadCloser:     body,
		readToEnd:      atomic.Bool{},
		deadline:       atomic.Bool{},
		ended:          make(chan struct{}),
		endOnce:        sync.Once{},
		sent:           make(chan struct{}),
		sentOnce:       sync.Once{},
		readMu:         sync.Mutex{},
		upstreamCloses: atomic.Bool{},
	}
}

func (b *requestBody) sendingDone() { b.sentOnce.Do(func() { close(b.sent) }) }

// Close does nothing. The proxy closes the request body when it returns, and
// closing Go's body waits for a read in progress, which is the Transport's,
// still waiting for the client's upload. The proxy would not return, and a
// response without a length would not end, until the upload did.
// finishRequestBody decides what happens to the rest of the body, and Go's
// server closes the body after the handler returns.
func (b *requestBody) Close() error { return nil }

// finishRequestBody decides what happens to the part of the client's request
// body that hasn't been read when the response is done. w is the server's
// ResponseWriter for the request r.
//
// Node parity: Node can answer before it has read the body (an upload
// refused with a 403, say). It ends the response at once, then reads and
// discards the rest of the body (IncomingMessage._dump), and keeps the
// connection unless the response closes it.
//   - The response has a length and keeps the connection, so the client
//     already has all of it: wait until the body ends, as the Transport keeps
//     sending it on, and the upstream discards it. If the Transport stops
//     first (the upstream stopped reading), read and discard the rest here.
//     Then the connection stays open.
//   - The response closes the connection, or has no length (Go's server
//     writes its end only after the handler returns, so the handler must
//     return now): shut down reading on the client's connection, wait until
//     the Transport has stopped reading the body, and return. Go's server
//     then ends the response and closes the connection. Known difference: for
//     an answer with no length, Node would read the rest and keep the
//     connection open.
//
// Nothing may read the body after the handler returns (Go's reverse proxy
// notes this, golang.org/issue/46866): Go's server would cut off that read
// and then wait for the client's next bytes with no deadline. Ending the read
// with a deadline in the past instead makes Go's server close the socket at
// once, and a client still sending gets a reset.
//
// In every case, a body that wasn't read cleanly to its end (it broke off,
// its chunked framing was bad, it hit the request timeout, or reading it was
// stopped) closes the connection after the response: whatever is left on the
// connection must not be read as another request.
func finishRequestBody(body *requestBody, w http.ResponseWriter, r *http.Request) {
	defer func() {
		if !body.readToEnd.Load() {
			closeAfterResponse(w)
		}
	}()
	select {
	case <-body.ended:
		return
	default:
	}
	header := w.Header()
	if !body.upstreamCloses.Load() && !connectionCloses(header) && header.Get("Content-Length") != "" {
		// The proxy flushes after each write of the body, so an answer without
		// one (a 403 with Content-Length: 0) would otherwise wait in Go's
		// buffer until the handler returns.
		_ = http.NewResponseController(w).Flush()
		select {
		case <-body.ended:
			return
		case <-body.sent:
		}
		_, _ = io.Copy(io.Discard, body) // how it ended is in body.readToEnd
		return
	}
	stopReadingBody(body, r)
}

// connectionCloses reports whether a response's Connection header asks for
// the connection to close.
func connectionCloses(header http.Header) bool {
	for _, field := range header["Connection"] {
		for _, token := range strings.Split(field, ",") {
			if strings.EqualFold(strings.TrimSpace(token), "close") {
				return true
			}
		}
	}
	return false
}

// closeAfterResponse makes Go's server close the client's connection once the
// response is done, even after the response's headers have gone out. Go's
// server has no direct way for a handler to ask for that then; MaxBytesReader
// is documented to tell the ResponseWriter to close the connection once its
// limit is reached, so reading one byte past a limit of 0 does it. w must be
// the server's own ResponseWriter, not a wrapper around it.
func closeAfterResponse(w http.ResponseWriter) {
	_, _ = io.Copy(io.Discard, http.MaxBytesReader(w, io.NopCloser(strings.NewReader("x")), 0))
}

// cutUpload returns what to do when the connection to Node closes while r,
// whose client body is body, is on it.
//
// Node parity: when Node drops a connection (the app destroys the socket, or
// Node goes away), the client's connection closes at once, because it is the
// same socket. Through Switchyard, Go's Transport reports the drop only once
// its write of the request is done, and while the client's upload is still
// coming that write waits for the client. Shutting down reading on the
// client's connection ends that wait, so the client's connection closes then
// too, without an answer, as Node's would.
//
// The request timeout closes the connection to Node too: Go's server cancels
// the request, and the Transport closes the connection, a moment before the
// read that hit the timeout ends the body. Such a request gets its 408, so
// the cut waits for that read first (timedOut), on its own goroutine, as the
// close it runs from is the Transport's.
func cutUpload(body *requestBody, node *nodeResponse, r *http.Request) func() {
	return func() {
		go func() {
			if body.timedOut() {
				return
			}
			select {
			case <-body.ended:
				return
			default:
			}
			if socket, ok := r.Context().Value(clientSocketKey{}).(*clientSocket); ok {
				node.cutUpload.Store(true)
				// An error means the connection is closed already, which
				// ends the reads as well.
				_ = socket.CloseRead()
			}
		}()
	}
}

// stopReadingBody shuts down reading on the client's connection, which ends
// every read of r's body at once, the Transport's included, and waits until
// the Transport has stopped. The connection then closes after the response.
func stopReadingBody(body *requestBody, r *http.Request) {
	select {
	case <-body.ended:
		return
	default:
	}
	socket, ok := r.Context().Value(clientSocketKey{}).(*clientSocket)
	if !ok {
		return
	}
	socket.CloseRead()
	select {
	case <-body.sent:
	case <-time.After(time.Second):
		// The Transport is stuck writing to the upstream instead: don't hold
		// the response's end any longer.
	}
}

// clientSocketListener hands Go's server clientSockets, so a request's
// handler can reach the client's connection (clientSocketKey).
type clientSocketListener struct{ net.Listener }

func (l clientSocketListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return &clientSocket{Conn: conn}, nil
}

// clientSocket is a client's connection.
type clientSocket struct{ net.Conn }

// CloseWrite passes on Go's server's graceful close (closeWriteAndWait),
// which it skips for a connection without one.
func (c *clientSocket) CloseWrite() error {
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

// CloseRead shuts down reading on the connection (stopReadingBody).
func (c *clientSocket) CloseRead() error {
	if cr, ok := c.Conn.(interface{ CloseRead() error }); ok {
		return cr.CloseRead()
	}
	return nil
}

type clientSocketKey struct{}

func (b *requestBody) Read(p []byte) (int, error) {
	b.readMu.Lock()
	defer b.readMu.Unlock()
	n, err := b.ReadCloser.Read(p)
	if err != nil {
		if err == io.EOF {
			b.readToEnd.Store(true)
		} else if errors.Is(err, os.ErrDeadlineExceeded) {
			b.deadline.Store(true)
		}
		b.endOnce.Do(func() { close(b.ended) })
	}
	return n, err
}

// bodyUnfinished reports whether r has a body that hasn't been read to its
// end: it is still coming, broke off, or hit the request timeout.
func bodyUnfinished(r *http.Request) bool {
	body, ok := r.Context().Value(requestBodyKey{}).(*requestBody)
	return ok && !body.readToEnd.Load()
}

// timedOut reports whether the body read stopped at the request timeout.
// When the timeout fires, Go's server cancels the request before the read
// that hit the deadline has returned here, so the proxy can report the
// cancellation first; waiting a moment for that read keeps the two in order.
// A body that isn't being read never ends, so the wait is bounded.
func (b *requestBody) timedOut() bool {
	select {
	case <-b.ended:
	case <-time.After(50 * time.Millisecond):
	}
	return b.deadline.Load()
}

var proxyErrorLog = log.New(os.Stderr, "switchyard: ", 0)

// newUpstreamTransport connects to Node at upstream, keeping up to maxIdle
// idle connections for upstreamIdle. When wrap isn't nil, every connection
// the transport opens passes through it.
func newUpstreamTransport(upstream string, upstreamIdle time.Duration, maxIdle int, wrap func(net.Conn) net.Conn) *http.Transport {
	return &http.Transport{
		// Connect to Node directly, never through an HTTP_PROXY. A new
		// Transport already does that (only http.DefaultTransport reads
		// HTTP_PROXY); this says so.
		Proxy: nil,
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			conn, err := (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext(ctx, network, upstream)
			if err != nil || wrap == nil {
				return conn, err
			}
			return wrap(conn), nil
		},
		MaxIdleConns:        maxIdle,
		MaxIdleConnsPerHost: maxIdle,
		IdleConnTimeout:     upstreamIdle,
		// When the client sent no Accept-Encoding, Go adds "Accept-Encoding:
		// gzip" to the request to Node and unzips the response itself. This
		// turns that off, so compression stays between the client and Node.
		DisableCompression:    true,
		ExpectContinueTimeout: 1 * time.Second,
	}
}

type clientUpstreamKey struct{}

// maxKeptUpstreams is how many connections to Node may be open at once with
// keep-alive across all clients, as Go's shared pool allowed before
// connections to Node were split per client. A variable so tests can lower
// it.
var maxKeptUpstreams int64 = 512

// keptUpstreams counts the connections to Node that may stay open for reuse
// between requests. A connection takes a slot when it is opened, if one is
// free, and gives it back when it closes (its client left, it sat idle too
// long, or Node closed it) or when it leaves HTTP for an upgrade. A connection
// without a slot is closed as soon as the transport would park it as idle, so
// at most limit connections to Node are ever kept between requests.
type keptUpstreams struct {
	count atomic.Int64
	limit int64
}

func (k *keptUpstreams) take() bool {
	if k.count.Add(1) <= k.limit {
		return true
	}
	k.count.Add(-1)
	return false
}

// keptConn is a connection to Node. slotted reports whether it still holds a
// slot; release gives the slot back once, however often it is called.
// upgraded reports whether it now carries an upgraded protocol.
type keptConn struct {
	net.Conn
	kept     *keptUpstreams
	once     sync.Once
	slotted  atomic.Bool
	upgraded atomic.Bool
	// Called once if the connection closes while a request is on it, then
	// cleared (see nodeResponse.onUpstreamClose). Serves cutUpload (Node
	// parity) and goes with it.
	onClose atomic.Pointer[func()]
}

func newKeptConn(conn net.Conn, kept *keptUpstreams) *keptConn {
	c := &keptConn{Conn: conn, kept: kept, once: sync.Once{}, slotted: atomic.Bool{}, upgraded: atomic.Bool{}, onClose: atomic.Pointer[func()]{}}
	c.slotted.Store(kept.take())
	return c
}

// upgrade marks the connection as carrying an upgraded protocol, such as a
// WebSocket. It is never reused for HTTP, so its slot goes back.
func (c *keptConn) upgrade() {
	c.upgraded.Store(true)
	c.release()
}

func (c *keptConn) release() {
	if c.slotted.Load() {
		c.once.Do(func() {
			c.slotted.Store(false)
			c.kept.count.Add(-1)
		})
	}
}

// Close ends the connection with a TCP reset instead of the usual FIN
// handshake. After a FIN close, the side that closed first keeps the
// connection's address pair in TIME_WAIT for up to a few minutes, and
// Switchyard is nearly always that side. Every client connection gets its own
// connections to Node, so clients that connect, send one request and leave
// would each leave behind a loopback port that can't be used to reach Node
// again for that long, and enough of them use up the range. A reset leaves no
// TIME_WAIT, so the port is free again at once.
//
// Switchyard closes a connection to Node when it is idle (its client left, it
// sat idle too long, or it holds no slot), when its request was abandoned, or
// after Node closed its side, so nothing it still had to send is lost. Node
// sees the same reset it sees when a client resets its connection to Node
// without Switchyard. A connection carrying an upgraded protocol is the
// exception: the reset could drop the last bytes the client sent through the
// tunnel, so it closes as usual.
func (c *keptConn) Close() error {
	if onClose := c.onClose.Swap(nil); onClose != nil {
		(*onClose)()
	}
	c.release()
	if tcp, ok := c.Conn.(*net.TCPConn); ok && !c.upgraded.Load() {
		// An error leaves the default close, which is still correct.
		_ = tcp.SetLinger(0)
	}
	return c.Conn.Close()
}

// clientUpstream holds one client connection's connections to Node. Go's
// HTTP/1 server handles one request at a time per client connection, so one
// idle connection to Node is enough to reuse between that client's requests.
// When the client's connection closes, close drops it at once instead of
// leaving it idle until IdleConnTimeout, so connections to Node never outlive
// the clients they serve.
type clientUpstream struct {
	mu        sync.Mutex
	transport *http.Transport
}

func newClientUpstream() *clientUpstream {
	return &clientUpstream{mu: sync.Mutex{}, transport: nil}
}

// get returns the client's transport, creating it on first use.
func (u *clientUpstream) get(newTransport func() *http.Transport) *http.Transport {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.transport == nil {
		u.transport = newTransport()
	}
	return u.transport
}

// close drops the client's idle connection to Node, which gives its slot
// back. A connection still serving a response when the client leaves isn't
// idle yet: the client's request context is cancelled then, and the
// transport closes that connection instead of keeping it.
func (u *clientUpstream) close() {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.transport != nil {
		u.transport.CloseIdleConnections()
	}
}

// clientTransport sends each request on its client connection's own
// transport (clientUpstream), or on shared when the request didn't come
// through newServer.
type clientTransport struct {
	shared       *http.Transport
	newTransport func() *http.Transport
}

func newClientTransport(upstream string, upstreamIdle time.Duration) clientTransport {
	kept := &keptUpstreams{count: atomic.Int64{}, limit: maxKeptUpstreams}
	return clientTransport{
		shared: newUpstreamTransport(upstream, upstreamIdle, int(maxKeptUpstreams), nil),
		newTransport: func() *http.Transport {
			return newUpstreamTransport(upstream, upstreamIdle, 1, func(conn net.Conn) net.Conn {
				return newKeptConn(conn, kept)
			})
		},
	}
}

func (t clientTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	u, ok := r.Context().Value(clientUpstreamKey{}).(*clientUpstream)
	if !ok {
		return t.shared.RoundTrip(r)
	}
	transport := u.get(t.newTransport)
	// The connection this request goes out on, and what happens to it after
	// the response: a connection without a slot is closed when the transport
	// parks it as idle, instead of being kept for this client's next request.
	var conn atomic.Pointer[keptConn]
	trace := &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) {
			if c, ok := info.Conn.(*keptConn); ok {
				conn.Store(c)
			}
		},
		PutIdleConn: func(err error) {
			if c := conn.Load(); err == nil && c != nil && !c.slotted.Load() {
				transport.CloseIdleConnections()
			}
		},
	}
	res, err := transport.RoundTrip(r.WithContext(httptrace.WithClientTrace(r.Context(), trace)))
	if err == nil && res.StatusCode == http.StatusSwitchingProtocols {
		// The connection now carries the upgraded protocol, such as a
		// WebSocket, and is never reused for HTTP, so its slot goes back. The
		// connection itself stays open until the tunnel ends.
		if c := conn.Load(); c != nil {
			c.upgrade()
		}
	}
	return res, err
}

// keepRequestTarget makes the outgoing request line carry the target exactly
// as the client sent it. Go writes the request line from the
// URL it parsed, which can differ: it re-escapes some paths (raw "/é" becomes
// "/%C3%A9"), and with Rewrite it drops query parameters it can't parse.
func keepRequestTarget(out *http.Request, requestURI string) {
	path, query, hasQuery := strings.Cut(requestURI, "?")
	// The query string as the client sent it, a bare "?" included, instead of
	// Go's cleaned-up copy.
	out.URL.RawQuery = query
	out.URL.ForceQuery = hasQuery && query == ""
	// When Go would write the path differently, send the client's path text
	// instead (Opaque is sent as is). Only for paths starting with
	// a single "/": Go sends an Opaque starting with "//" as a full URL
	// ("//x" becomes "http://x"), and for those Go's own output already
	// matches the client's.
	if strings.HasPrefix(path, "/") && !strings.HasPrefix(path, "//") && out.URL.EscapedPath() != path {
		out.URL.Opaque = path
	}
}

// With Rewrite set, ReverseProxy removes these from the outgoing request before
// Rewrite runs. restoreForwardedHeaders puts back exactly what the client sent.
var forwardedHeaders = []string{"Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto"}

func restoreForwardedHeaders(out, in http.Header) {
	for _, name := range forwardedHeaders {
		if values, ok := in[name]; ok {
			out[name] = values
		}
	}
}

func setIfMissing(h http.Header, name, value string) {
	if _, ok := h[name]; !ok && value != "" {
		h[name] = []string{value}
	}
}

// forwarding holds what both of Switchyard's proxies, to Node and to route.go
// workers, need from Switchyard's public address to forward a request as the
// client sent it.
type forwarding struct {
	publicPort string
	// The Host to send for a request that came without one (HTTP/1.0
	// allows that). Go would otherwise fill in the upstream's private
	// address, which would end up in request.url and redirects. Without
	// Switchyard, Node falls back to its own hostname, localhost unless one
	// was given.
	publicHost string
	// Go reports an IPv4 client as plain IPv4 (10.0.0.5), but Node, listening
	// on all interfaces, reports it as IPv4-mapped IPv6 (::ffff:10.0.0.5).
	// clientIP uses Node's form when this is set, so X-Forwarded-For has the
	// same value as without Switchyard.
	mapIPv4 bool
}

func newForwarding(public *net.TCPAddr) forwarding {
	port := strconv.Itoa(public.Port)
	host := net.JoinHostPort(public.IP.String(), port)
	if public.IP.IsUnspecified() {
		host = net.JoinHostPort("localhost", port)
	}
	return forwarding{publicPort: port, publicHost: host, mapIPv4: public.IP.To4() == nil}
}

// rewrite does the part of a ReverseProxy's Rewrite that both proxies share:
// it builds the outgoing request (pr.Out) from the client's (pr.In) with the
// client's Host, target and forwarded headers, and fills in the
// X-Forwarded-For and X-Forwarded-Port the upstream would have set itself.
// The caller then sets where the request goes (pr.Out.URL.Host).
func (fw forwarding) rewrite(pr *httputil.ProxyRequest) {
	pr.Out.URL.Scheme = "http"
	// Keep the client's Host header. pr.Out starts as a copy of pr.In, so it
	// already has it; this guards against ProxyRequest's SetURL helper, which
	// would clear it and make Go send the upstream's address instead. For a
	// target in absolute form ("GET http://other.example/p"), Go's server has
	// already replaced the Host header with the target's host, and the
	// upstream gets the path ("/p") as the target; the client's own Host
	// header can't be recovered here.
	pr.Out.Host = pr.In.Host
	if pr.Out.Host == "" {
		pr.Out.Host = fw.publicHost
	}
	// Go re-escapes some request paths and drops query parameters it can't
	// parse; keepRequestTarget sends the target as the client did, so the
	// upstream sees the same URL as without Switchyard.
	keepRequestTarget(pr.Out, pr.In.RequestURI)
	// With Rewrite, Go deletes the client's forwarded headers before this
	// function runs; put them back, as without Switchyard.
	restoreForwardedHeaders(pr.Out.Header, pr.In.Header)
	// The upstream now sees Switchyard's connection (127.0.0.1 and a private
	// port) instead of the client's, so pass on the client's address and the
	// public port when no proxy in front of us already did.
	setIfMissing(pr.Out.Header, "X-Forwarded-For", clientIP(pr.In.RemoteAddr, fw.mapIPv4))
	setIfMissing(pr.Out.Header, "X-Forwarded-Port", fw.publicPort)
}

// clientIP formats the client address the way Node reports
// socket.remoteAddress, rather than Go's form.
func clientIP(remoteAddr string, mapIPv4 bool) string {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		return ""
	}
	if ip := net.ParseIP(host); ip != nil && ip.To4() != nil && mapIPv4 {
		return "::ffff:" + ip.To4().String()
	}
	return host
}
