package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/http/httputil"
	"net/textproto"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/routing"
)

// switchyard is the public handler. Each request goes either to Node, exactly
// as in step 1, or straight to a route.go worker when Node's route table says
// Node would have sent it there unchanged (see the routing package).
//
//	client ──► switchyard ──► Node              (default)
//	                    └───► route.go worker   (direct)
type switchyard struct {
	node http.Handler
	// Forwards direct requests, to whichever worker the request's
	// directAttempt names.
	direct *httputil.ReverseProxy
	// The current routing state, replaced whole on every control message
	// and read once per request, so a request never sees half an update.
	// apply, which writes it, runs on one goroutine only (readControl).
	state atomic.Pointer[directState]
}

// directState is what Switchyard knows from Node: the route table, what Node
// changes on the way to and from a worker, and the workers that are ready.
type directState struct {
	table *routing.Table
	// Request headers Node removes, by canonical name, and prefixes of the
	// canonical names it removes ("X-Next-Internal-").
	strip          map[string]bool
	stripPrefixes  []string
	compress       bool
	maxHeaderBytes int64
	// route id → worker serving it
	workers map[string]*goUpstream
}

// goUpstream is one route.go worker.
type goUpstream struct {
	address     string
	tokenHeader string
	token       []string // as a header value, set as is on each request
	// X-Matched-Path for the page's route ID, which picks the handler in a
	// worker that serves every route.go of the build; nil when Node gave
	// none.
	matchedPath []string
}

func newSwitchyard(node http.Handler, public *net.TCPAddr, upstreamIdle time.Duration) *switchyard {
	f := &switchyard{node: node}
	f.direct = f.newDirectProxy(public, upstreamIdle)
	f.state.Store(&directState{workers: map[string]*goUpstream{}})
	return f
}

func (f *switchyard) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s := f.state.Load()
	if up := s.choose(r); up != nil {
		f.serveDirect(w, r, s, up)
		return
	}
	f.node.ServeHTTP(w, r)
}

// choose returns the worker that answers r directly, or nil for Node.
func (s *directState) choose(r *http.Request) *goUpstream {
	if s.table == nil {
		return nil
	}
	d := s.table.Decide(routing.Request{
		Method:        r.Method,
		Target:        r.RequestURI,
		Proto:         r.Proto,
		Host:          r.Host,
		Header:        r.Header,
		ContentLength: r.ContentLength,
		Trailer:       r.Trailer,
	})
	// A route's worker is missing until Node has started it: the first
	// request to a route goes through Node, which starts it and then
	// announces it.
	return s.workers[d.Route]
}

// apply updates the state from one control message.
func (f *switchyard) apply(msg controlMessage) {
	next := *f.state.Load()
	switch msg.Event {
	case "table":
		if err := next.loadTable(msg.Table); err != nil {
			proxyErrorLog.Printf("route table: %v; sending every request to Node", err)
			return
		}
	case "worker":
		if msg.Page == "" || msg.Address == "" || msg.TokenHeader == "" || msg.Token == "" {
			proxyErrorLog.Printf("incomplete worker message for page %q", msg.Page)
			return
		}
		up := &goUpstream{
			address: msg.Address,
			// The header name as Go keys it, so nothing is converted per
			// request.
			tokenHeader: textproto.CanonicalMIMEHeaderKey(msg.TokenHeader),
			token:       []string{msg.Token},
		}
		if msg.Route != "" {
			up.matchedPath = []string{msg.Route}
		}
		next.workers = maps.Clone(next.workers)
		next.workers[msg.Page] = up
	case "gone":
		if msg.Token == "" {
			proxyErrorLog.Printf("gone message without a token for %s", msg.Address)
			return
		}
		next.workers = maps.Clone(next.workers)
		// Each worker has its own token. Matching on it, not the address,
		// keeps a late message for an exited worker from removing a new
		// worker that got the same port.
		for route, up := range next.workers {
			// slices.Contains, not up.token[0], so an entry without a
			// token can't panic the control loop.
			if slices.Contains(up.token, msg.Token) {
				delete(next.workers, route)
			}
		}
	default:
		proxyErrorLog.Printf("unknown control message %q", msg.Event)
		return
	}
	f.state.Store(&next)
}

// loadTable reads the route table: the routing part, and the "direct" part
// that says what Node changes on the way to and from a worker.
func (s *directState) loadTable(data []byte) error {
	table, err := routing.Load(data)
	if err != nil {
		return err
	}
	var raw struct {
		Compress       bool  `json:"compress"`
		MaxHeaderBytes int64 `json:"maxHeaderBytes"`
		Direct         struct {
			StripRequestHeaders        []string `json:"stripRequestHeaders"`
			StripRequestHeaderPrefixes []string `json:"stripRequestHeaderPrefixes"`
		} `json:"direct"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	s.strip = map[string]bool{}
	for _, name := range raw.Direct.StripRequestHeaders {
		s.strip[textproto.CanonicalMIMEHeaderKey(name)] = true
	}
	// Node always removes x-next-internal-* (proxyNativeRequest), so the
	// prefix is stripped even from a table that doesn't list it.
	s.stripPrefixes = []string{"X-Next-Internal-"}
	for _, prefix := range raw.Direct.StripRequestHeaderPrefixes {
		// "x-next-internal-" → "X-Next-Internal-", how Go keys such headers.
		s.stripPrefixes = append(s.stripPrefixes, textproto.CanonicalMIMEHeaderKey(prefix))
	}
	s.compress = raw.Compress
	s.maxHeaderBytes = raw.MaxHeaderBytes
	s.table = table
	return nil
}

// keepAlive is the Connection header Node's client sends the worker; Go's
// Transport keeps connections open without it.
var keepAlive = []string{"keep-alive"}

type directAttemptKey struct{}

// directAttempt follows one direct request through the proxy. It is also
// the ResponseWriter the proxy writes to, wrapping the client's, so the
// client gets the response as Node would write it (WriteHeader and Write
// below).
type directAttempt struct {
	http.ResponseWriter
	state *directState
	up    *goUpstream
	// The worker's response headers that Go's proxy removes and Node passes
	// on (keepWorkerHopHeaders).
	hopHeaders http.Header

	// Whether the Transport has written the request to a worker, on any
	// attempt. The Transport sends it on its own goroutine.
	sent atomic.Bool
	// Whether any of the body has been written, so Flush has something
	// to send.
	wrote bool
	// The worker couldn't be reached and never got the request, so Node
	// answers it instead (see ErrorHandler).
	toNode bool
	// The client's response headers before the proxy ran (the compressor's
	// Vary, the Content-Type marker), and whether a 1xx response has since
	// cleared them.
	before   http.Header
	after1xx bool
}

func (f *switchyard) serveDirect(w http.ResponseWriter, r *http.Request, s *directState, up *goUpstream) {
	if f.proxyDirect(w, r, s, up) {
		return
	}
	// Node answers on the server's own writer, after the compressor has
	// returned: Node compresses its own responses, and finishRequestBody on
	// Node's path needs that writer. The compressor wrote nothing, but it
	// added its Vary to the headers.
	w.Header().Del("Vary")
	f.node.ServeHTTP(w, r)
}

// proxyDirect sends r to the worker up and reports whether the client has
// its answer; false means the request goes to Node. w is Go's server's own
// ResponseWriter for the request.
func (f *switchyard) proxyDirect(w http.ResponseWriter, r *http.Request, s *directState, up *goUpstream) bool {
	attempt := &directAttempt{ResponseWriter: w, state: s, up: up}
	ctx := context.WithValue(r.Context(), directAttemptKey{}, attempt)
	// Go's Transport can send a request again on a new connection, so a
	// failed dial doesn't mean no worker got it. The trace records whether
	// any attempt wrote it; a write that failed counts too, since the worker
	// may still have read it.
	ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		WroteRequest: func(httptrace.WroteRequestInfo) { attempt.sent.Store(true) },
		// Node parity: Node's client applies its header limit to each 1xx
		// response too (nodeHeaderLimitTransport checks the final one).
		// Returning an error ends the request, as Node's parser does.
		Got1xxResponse: func(code int, header textproto.MIMEHeader) error {
			if nodeHeaderSize(http.StatusText(code), header) >= s.maxHeaderBytes {
				return errNodeHeaderLimit(s.maxHeaderBytes)
			}
			return nil
		},
	})
	// Node never guesses a Content-Type (see newProxy).
	w.Header()["Content-Type"] = nil
	// Node parity, as in newProxy: Node's proxy to the worker lets the
	// worker answer while the client is still uploading; Go's server doesn't
	// unless asked.
	_ = http.NewResponseController(w).EnableFullDuplex()
	out, body := withRequestBody(r, ctx)
	if body != nil {
		// As in newProxy: stop reading the body on a panic.
		defer func() {
			if p := recover(); p != nil {
				stopReadingBody(body, out)
				panic(p)
			}
		}()
	}
	if s.compress {
		// The compressor sits between the attempt and the client, so the
		// attempt's choices (which headers and when) apply before it. It
		// holds the status until the body's first write or its own return,
		// so whatever writes to w itself comes after it returns.
		compressDirect(http.HandlerFunc(func(cw http.ResponseWriter, _ *http.Request) {
			attempt.ResponseWriter = cw
			attempt.before = cw.Header().Clone()
			f.direct.ServeHTTP(attempt, out)
		}))(w, out)
	} else {
		attempt.before = w.Header().Clone()
		f.direct.ServeHTTP(attempt, out)
	}
	if attempt.toNode {
		return false
	}
	// Decide what happens to the rest of the body once the response is
	// done. A request handed to Node gets its own body wrapper there, which
	// does this.
	if body != nil {
		finishRequestBody(body, w, out)
	}
	return true
}

func attemptOf(ctx context.Context) *directAttempt {
	return ctx.Value(directAttemptKey{}).(*directAttempt)
}

// newDirectProxy forwards to route.go workers. The worker must get the
// request Node would have sent it, and the client the response Node would
// have written.
func (f *switchyard) newDirectProxy(public *net.TCPAddr, upstreamIdle time.Duration) *httputil.ReverseProxy {
	fw := newForwarding(public)
	return &httputil.ReverseProxy{
		// Node builds a worker's request in three places; Rewrite does the
		// same in one. The client's Host, target and forwarded headers, and
		// X-Forwarded-For and -Port, as for requests to Node (forwarding).
		Rewrite: func(pr *httputil.ProxyRequest) {
			attempt := attemptOf(pr.In.Context())
			fw.rewrite(pr)
			pr.Out.URL.Host = attempt.up.address
			// Node removes its internal headers from every request
			// (filterInternalHeaders in server-ipc/utils.ts, called from
			// router-server.ts), and proxyNativeRequest
			// (native-route-proxy.ts) also drops x-next-internal-*. Go's
			// proxy already drops hop-by-hop headers, as proxyNativeRequest
			// does.
			for name := range pr.Out.Header {
				if attempt.state.strip[name] || hasAnyPrefix(name, attempt.state.stripPrefixes) {
					delete(pr.Out.Header, name)
				}
			}
			// Node also fills these when the client sent none
			// (base-server.ts, where it updates the x-forwarded-* headers).
			setIfMissing(pr.Out.Header, "X-Forwarded-Host", pr.Out.Host)
			setIfMissing(pr.Out.Header, "X-Forwarded-Proto", "http")
			// proxyNativeRequest sends the worker keep-alive, its token and
			// the route ID as x-matched-path (the client's was stripped
			// above). Node writes the ID's UTF-8 bytes as they are, as Go
			// does with a header value.
			pr.Out.Header["Connection"] = keepAlive
			pr.Out.Header[attempt.up.tokenHeader] = attempt.up.token
			if attempt.up.matchedPath != nil {
				pr.Out.Header["X-Matched-Path"] = attempt.up.matchedPath
			}
		},
		// directAttempt.Write flushes after every write, as Node does.
		FlushInterval: 0,
		// One Transport for every worker: it keeps idle connections per
		// address.
		//
		// Known difference from Node: when a reused connection closes before
		// the worker answers, Go's Transport sends a bodyless GET, HEAD,
		// OPTIONS or TRACE request again on a new connection. Node's client
		// (native-route-proxy.ts) never resends; the request fails and Node
		// answers its error page. So a GET handler that does its work and
		// then crashes can run twice here. Requests Go would also resend for
		// their Idempotency-Key header go to Node (routing.headersNodeHandles).
		Transport: nodeHeaderLimitTransport{&http.Transport{
			Proxy:               nil,
			DialContext:         (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
			MaxIdleConns:        0,
			MaxIdleConnsPerHost: 512,
			IdleConnTimeout:     upstreamIdle,
			// Node's client doesn't ask the worker for compression either.
			DisableCompression:    true,
			ExpectContinueTimeout: 1 * time.Second,
			// Node parity: Go's Transport rejects a trailer section longer
			// than its read buffer (4 KiB by default) and cuts the response
			// short; Node reads trailers up to its header limit (16 KiB by
			// default) and drops them. Known difference: an app that raises
			// that limit above 64 KiB still has longer trailers cut short here.
			ReadBufferSize: 64 << 10,
		}},
		ModifyResponse: func(res *http.Response) error {
			attempt := attemptOf(res.Request.Context())
			for name, values := range attempt.hopHeaders {
				res.Header[name] = values
			}
			skipCompression(res)
			// Node passes the worker's Trailer header on but never the trailer
			// fields themselves. After the body the proxy would write the
			// fields the Transport put in res.Trailer; trailerDropper clears
			// them first. The Transport reads a
			// chunked body's trailer section whether or not the Trailer header
			// announced it (a handler can send fields under
			// http.TrailerPrefix), so every chunked body is wrapped.
			if len(res.Trailer) > 0 || len(res.TransferEncoding) > 0 {
				res.Body = &trailerDropper{ReadCloser: res.Body, res: res}
			}
			// Go's Transport has already turned the worker's Trailer header
			// into res.Trailer's names, and the proxy would write them back
			// joined in map order, which changes between responses. Writing
			// them sorted keeps the header stable. Known difference: Node
			// passes the worker's value as sent, while here the names are in
			// Go's canonical case and sorted.
			if len(res.Trailer) > 0 {
				res.Header["Trailer"] = []string{strings.Join(slices.Sorted(maps.Keys(res.Trailer)), ", ")}
				res.Trailer = nil
			}
			// Node parity: unlike Switchyard's proxy to Node, this doesn't
			// record a worker's "Connection: close" (noteUpstreamCloses).
			// Go's server sends one when a handler leaves a long upload
			// unread; Node's worker proxy drops it (native-route-proxy.ts),
			// reads the rest of the upload, and keeps the client's
			// connection, as finishRequestBody then does.
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			attempt := attemptOf(r.Context())
			if body, ok := r.Context().Value(requestBodyKey{}).(*requestBody); ok {
				body.sendingDone()
			}
			// Node parity: the client's upload failed. It hit the request
			// timeout, or the body ended early or had broken chunked framing
			// (reading it then cancels the request). Node answers these
			// itself, before the worker: 408 Request Timeout or 400 Bad
			// Request, with the connection closed and no body. They are
			// Switchyard's answers, not the worker's, so they aren't logged as
			// worker failures and get no Vary from the compressor.
			if body, ok := r.Context().Value(requestBodyKey{}).(*requestBody); ok {
				status := 0
				// timedOut waits a moment for the body's read to end, so it
				// runs only once the request was cancelled.
				if r.Context().Err() != nil && body.timedOut() {
					status = http.StatusRequestTimeout
				} else if body.broken.Load() {
					status = http.StatusBadRequest
				}
				if status != 0 {
					attempt.Header().Del("Vary")
					attempt.Header().Set("Connection", "close")
					attempt.WriteHeader(status)
					return
				}
			}
			// Any other cancellation means the client went away, and nobody
			// reads an answer.
			if r.Context().Err() != nil {
				return
			}
			// The worker is gone and never saw the request (Node hasn't told
			// us yet): hand it to Node, as if the worker weren't ready. No
			// attempt wrote the request, so none of its body was read either:
			// the Transport sends a request again only without a body, and the
			// body (requestBody) ignores the Transport's Close, so Node can
			// still read it.
			//
			// Known difference: if a new worker for another route has already
			// taken the exited worker's port, the dial succeeds and the new
			// worker answers 403 to the old token, which reaches the client.
			// That needs the operating system to hand out the same port
			// before Node's "gone" arrives, a window of milliseconds.
			if isDialError(err) && !attempt.sent.Load() {
				attempt.toNode = true
				return
			}
			closeIfBodyRemains(attempt.Header(), r)
			proxyErrorLog.Printf("route.go worker %s: %v", attempt.up.address, err)
			// TODO: answer with Node's error page, as without Switchyard. Node
			// renders that page per request, so Switchyard would have to hand
			// the request back to Node together with a report that the worker
			// failed, which Node must be able to trust is from Switchyard.
			// Until then the client gets a plain 500 here, where Node sends
			// its error page.
			writeInternalError(attempt.ResponseWriter)
		},
		ErrorLog: proxyErrorLog,
	}
}

// nodeHeaderLimitTransport applies Node's limit on a worker's response
// headers (Node parity): Node's parser counts the status text and every header
// name and value, without the wire delimiters, and fails at the limit. Go's
// MaxResponseHeaderBytes counts the delimiters too, so it would reject
// responses Node accepts; it stays at Go's default (10 MB), far above Node's
// limit, and this check runs before ReverseProxy removes hop-by-hop headers.
//
// The count is close, not exact: it sees the headers after Go's Transport
// parsed them, which can add a field (Cache-Control for a bare Pragma:
// no-cache) or drop one (Connection, a duplicate Content-Length, the
// Content-Length of a chunked body). Like Node, it fails at exactly the
// limit.
//
// Also keep the hop-by-hop headers Node passes on, for ModifyResponse to put
// back.
type nodeHeaderLimitTransport struct {
	transport *http.Transport
}

func (t nodeHeaderLimitTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	res, err := t.transport.RoundTrip(r)
	if err != nil {
		return nil, err
	}
	attempt := attemptOf(r.Context())
	limit := attempt.state.maxHeaderBytes
	_, statusText, _ := strings.Cut(res.Status, " ")
	size := nodeHeaderSize(statusText, res.Header)
	// Transport moves these fields out of Header while parsing the response.
	if len(res.TransferEncoding) > 0 {
		size += int64(len("Transfer-Encoding") + len(strings.Join(res.TransferEncoding, ", ")))
	}
	if len(res.Trailer) > 0 {
		size += int64(len("Trailer") + 2*(len(res.Trailer)-1))
		for name := range res.Trailer {
			size += int64(len(name))
		}
	}
	if size >= limit {
		// The response is thrown away, so there's nothing to do with an
		// error from closing its body.
		_ = res.Body.Close()
		return nil, errNodeHeaderLimit(limit)
	}
	attempt.hopHeaders = keepWorkerHopHeaders(res.Header)
	return res, nil
}

// The hop-by-hop headers Go's proxy removes from every response (hopHeaders
// in net/http/httputil) that are put back. Not among them: Transfer-Encoding
// and Connection, which Node drops too, and Trailer. For a chunked response
// the Transport has already moved Trailer out of the header map, and
// ModifyResponse writes it back from the trailer names. With Content-Length it stays,
// the proxy removes it, and it isn't put back: Node can't send that response
// at all (ServerResponse.end throws ERR_HTTP_TRAILER_INVALID).
var workerHopHeaders = []string{"Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization", "Proxy-Connection", "Te", "Upgrade"}

// Node parity: keepWorkerHopHeaders returns the response headers Go's proxy
// is about to remove but Node's worker proxy passes on, since it drops only
// Connection and Transfer-Encoding (native-route-proxy.ts): the hop-by-hop
// headers, and any header Connection names. Go's server writes each of them
// as is.
//
// TODO: #102333, which does the same for Switchyard's path to Node, adds
// keepHopHeaders, hopHeaders and connectionNames in nodehttp.go. Once it
// lands, use those here and delete workerHopHeaders and this function; the
// names differ until then so both changes build when they meet.
//
// Known difference: Switchyard's proxy to Node still drops these headers, so
// a request that goes through Node (a route's first request, or one Decide
// sends to Node) doesn't get them. Putting them back there too would also
// forward Node's own Keep-Alive: timeout=5.
func keepWorkerHopHeaders(h http.Header) http.Header {
	var kept http.Header
	keep := func(name string) {
		values, ok := h[name]
		// Trailer stays out for the reasons above, also when Connection names
		// it.
		if !ok || name == "Connection" || name == "Transfer-Encoding" || name == "Trailer" {
			return
		}
		if kept == nil {
			kept = http.Header{}
		}
		kept[name] = values
	}
	for _, name := range workerHopHeaders {
		keep(name)
	}
	// Named as Go's proxy reads them (removeHopByHopHeaders).
	for _, field := range h["Connection"] {
		for _, name := range strings.Split(field, ",") {
			keep(textproto.CanonicalMIMEHeaderKey(textproto.TrimString(name)))
		}
	}
	return kept
}

// nodeHeaderSize counts a response head as Node's parser does: the status
// text plus every header name and value, without delimiters.
func nodeHeaderSize(statusText string, header map[string][]string) int64 {
	size := int64(len(statusText))
	for name, values := range header {
		for _, value := range values {
			size += int64(len(name) + len(value))
		}
	}
	return size
}

func errNodeHeaderLimit(limit int64) error {
	return fmt.Errorf("route.go response headers reach Node's %d-byte limit", limit)
}

// writeInternalError is Switchyard's own answer when a worker fails after it
// may have received the request: a plain 500, with the Cache-Control Node's
// error page has, so no shared cache keeps it.
func writeInternalError(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "private, no-cache, no-store, max-age=0, must-revalidate")
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusInternalServerError)
	io.WriteString(w, "Internal Server Error")
}

func isDialError(err error) bool {
	var op *net.OpError
	return errors.As(err, &op) && op.Op == "dial"
}

func hasAnyPrefix(s string, prefixes []string) bool {
	for _, p := range prefixes {
		if strings.HasPrefix(s, p) {
			return true
		}
	}
	return false
}

// Node parity: WriteHeader hides 1xx responses (such as 103 Early Hints)
// from the client: Go's proxy passes them on, Node's proxy to the worker
// (native-route-proxy.ts) doesn't.
func (a *directAttempt) WriteHeader(code int) {
	if code >= 100 && code < 200 {
		a.after1xx = true
		return
	}
	// The proxy clears the client's header map after each 1xx response,
	// which also removes what was set before it ran: the compressor's Vary
	// and the marker that stops Go from guessing a Content-Type. Put them
	// back, before the worker's own values, as they are without a 1xx.
	if a.after1xx {
		h := a.Header()
		for name, values := range a.before {
			if name == "Content-Type" {
				if _, ok := h[name]; !ok {
					h[name] = nil
				}
				continue
			}
			h[name] = append(slices.Clone(values), h[name]...)
		}
	}
	a.ResponseWriter.WriteHeader(code)
}

// Write sends each chunk to the client as soon as the worker sends it, as
// Node's pipe does. The headers wait in Go's buffer until then, so they go
// out with the first chunk, and a one-chunk response in a single write.
// With compression on, the compressor decides when its bytes go out.
func (a *directAttempt) Write(p []byte) (int, error) {
	n, err := a.ResponseWriter.Write(p)
	a.wrote = true
	a.Flush()
	return n, err
}

// Flush sends what has been written to the client so far. Before the first
// body byte it does nothing: Node sends a response's headers with its first
// chunk, or at its end, with Content-Length: 0 when there was no body, while
// the proxy flushes the headers of a response of unknown length right away,
// which would send an empty body chunked.
func (a *directAttempt) Flush() {
	if !a.wrote {
		return
	}
	if f, ok := a.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (a *directAttempt) Unwrap() http.ResponseWriter { return a.ResponseWriter }

// trailerDropper clears the response's trailer fields once the body ends, so
// the proxy has none to send on (Node parity: Node never passes a worker's
// trailer fields on).
type trailerDropper struct {
	io.ReadCloser
	res *http.Response
}

func (t *trailerDropper) Read(p []byte) (int, error) {
	n, err := t.ReadCloser.Read(p)
	if err != nil {
		t.res.Trailer = nil
	}
	return n, err
}
