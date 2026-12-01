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
//		  --request-timeout-ms 300000 --upstream-idle-ms 4000 --max-header-bytes 16384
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
	"os"
	"os/signal"
	"runtime"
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
	// Node's effective public header budget, including --max-http-header-size.
	maxHeaderBytes int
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
	srv := newServer(f, cfg.idleTimeout, cfg.headerTimeout, cfg.requestTimeout, cfg.maxHeaderBytes)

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

	if err := srv.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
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

// newServer is the public server. It times out what Node times out: idle
// keep-alive connections, request headers, and whole requests. Responses
// aren't limited, so long streams aren't cut off, as in Node.
func newServer(handler http.Handler, idleTimeout, headerTimeout, requestTimeout time.Duration, maxHeaderBytes int) *http.Server {
	// Each client connection gets its own connections to Node (see
	// clientUpstream). ConnContext hands the request handler that client's
	// set, and ConnState closes the set's idle connections to Node as soon
	// as the client's connection closes or is taken over for an upgrade.
	var upstreams sync.Map // net.Conn -> *clientUpstream
	return &http.Server{
		Handler: handler,
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			upstream := newClientUpstream()
			upstreams.Store(c, upstream)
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
		MaxHeaderBytes:    maxHeaderBytes - headerReadAllowance,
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
		Transport:     newClientTransport(upstream, upstreamIdle),
		// The proxy copies each response body through a buffer. Without a
		// pool it allocates a new 32 KB buffer per response, most of what
		// Switchyard allocates, and Go's garbage collector then spends CPU
		// freeing them. The pool hands finished buffers to later responses.
		BufferPool: &bufferPool{pool: sync.Pool{}},
		// Node can answer before the client has finished sending the request
		// body. If the body hasn't been read cleanly to its end by then, the
		// rest of it is still on the client connection, and Go's server could
		// read those bytes as the next request. Close the connection after
		// such a response instead of reusing it.
		ModifyResponse: func(res *http.Response) error {
			closeIfBodyUnread(res)
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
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
			closeIfBodyRemains(w.Header(), r)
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
		r, body := withRequestBody(r, r.Context())
		if body != nil {
			defer body.release(w)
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

type requestBodyKey struct{}

// requestBody records how reading the client's request body ended: at a clean
// end (readToEnd), on the request timeout (deadline), or with another error
// such as broken chunked framing. The transport reads the body on its own
// goroutine while ModifyResponse and ErrorHandler check it, hence the atomics.
type requestBody struct {
	io.ReadCloser
	readToEnd atomic.Bool
	deadline  atomic.Bool
	// The read failed on the client's side for another reason: the body
	// ended before its Content-Length, or its chunked framing is broken.
	broken  atomic.Bool
	ended   chan struct{} // closed once a read returns any error, io.EOF included
	endOnce sync.Once
}

// withRequestBody wraps r's body, if it has one, in a requestBody that the
// proxy's handlers can find in ctx, and returns the request to send on.
// Both of Switchyard's proxies use it: ModifyResponse and ErrorHandler then
// know whether the body was read to its end.
func withRequestBody(r *http.Request, ctx context.Context) (*http.Request, *requestBody) {
	if r.ContentLength == 0 || r.Body == nil || r.Body == http.NoBody {
		return r.WithContext(ctx), nil
	}
	body := newRequestBody(r.Body)
	out := r.WithContext(context.WithValue(ctx, requestBodyKey{}, body))
	out.Body = body
	return out, body
}

// closeIfBodyUnread closes the client connection after a response that came
// before the request body was read to its end: the rest of the body is still
// on the connection, and Go's server would read it as the next request.
func closeIfBodyUnread(res *http.Response) {
	if body, ok := res.Request.Context().Value(requestBodyKey{}).(*requestBody); ok && !body.readToEnd.Load() {
		res.Header.Set("Connection", "close")
	}
}

// closeIfBodyRemains does the same for Switchyard's own answer when the proxy
// fails: part of the body may still be unread, and in full-duplex mode Go's
// server keeps the connection open after the answer.
func closeIfBodyRemains(h http.Header, r *http.Request) {
	if r.ContentLength != 0 {
		h.Set("Connection", "close")
	}
}

func newRequestBody(body io.ReadCloser) *requestBody {
	return &requestBody{
		ReadCloser: body,
		readToEnd:  atomic.Bool{},
		deadline:   atomic.Bool{},
		broken:     atomic.Bool{},
		ended:      make(chan struct{}),
		endOnce:    sync.Once{},
	}
}

// Close does nothing, so the proxy can return as soon as the response is
// written: when the upstream answered before the upload ended, the proxy's
// Transport may still be reading the body, and closing Go's server body
// waits for that read. The body is closed by release instead. Because the
// Transport can't close it, a request the direct path hands to Node keeps its
// body.
func (b *requestBody) Close() error { return nil }

// release closes a body the upstream didn't read to its end, before the
// handler returns. Left to Go's server, the body would be closed after the
// handler returns, and that close reads what is left of the upload with no
// deadline (finishRequest clears the read deadline first, Go 1.24), so a
// client that stops sending would hold the connection open. Node closes it at
// its request timeout. A read deadline in the past ends the Transport's
// pending read at once; closing the body then returns without waiting, and
// the connection closes with the response (ModifyResponse and ErrorHandler
// set Connection: close for such a body).
func (b *requestBody) release(w http.ResponseWriter) {
	if b.readToEnd.Load() {
		return
	}
	_ = http.NewResponseController(w).SetReadDeadline(time.Now())
	_ = b.ReadCloser.Close()
}

func (b *requestBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if err != nil {
		if err == io.EOF {
			b.readToEnd.Store(true)
		} else if errors.Is(err, os.ErrDeadlineExceeded) {
			b.deadline.Store(true)
		} else {
			b.broken.Store(true)
		}
		b.endOnce.Do(func() { close(b.ended) })
	}
	return n, err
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
}

func newKeptConn(conn net.Conn, kept *keptUpstreams) *keptConn {
	c := &keptConn{Conn: conn, kept: kept, once: sync.Once{}, slotted: atomic.Bool{}, upgraded: atomic.Bool{}}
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
