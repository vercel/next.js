// Package goworker forwards requests to the workers that run the app's
// route.go files.
package goworker

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/http/httputil"
	"net/textproto"
	"strings"
	"sync/atomic"
	"time"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/contracts"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/httpserver"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/services"
)

// Forwarder forwards requests to route.go workers.
type Forwarder struct {
	// Trace is called with the outcome of each direct request. nil unless
	// debugging.
	Trace func(uri, target, route, why string)
	// Answers a request whose worker can't be reached.
	node http.Handler
	// Forwards direct requests, to whichever worker the request's
	// directAttempt names.
	direct *httputil.ReverseProxy
}

// New forwards to the route.go workers of a Switchyard that listens on
// public. upstreamIdle is how long an idle connection to a worker stays
// pooled.
func New(node http.Handler, public *net.TCPAddr, upstreamIdle time.Duration) *Forwarder {
	f := &Forwarder{node: node}
	f.direct = f.newDirectProxy(public, upstreamIdle)
	return f
}

// Handler answers requests with the worker up.
func (f *Forwarder) Handler(settings *Settings, up *Worker) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.serveDirect(w, r, settings, up)
	})
}

// Settings is what Node changes on the way to and from a worker.
type Settings struct {
	// Request headers Node removes, by canonical name, and prefixes of the
	// canonical names it removes ("X-Next-Internal-").
	strip         map[string]bool
	stripPrefixes []string
	compress      bool
}

// Worker is one route.go worker.
type Worker struct {
	Page        string
	Address     string
	TokenHeader string
	Token       []string // as a header value, set as is on each request
	// X-Matched-Path for the page's route ID, which picks the handler in a
	// worker that serves every route.go of the build; nil when Node gave
	// none.
	MatchedPath []string
}

// LoadSettings prepares the worker header rules once for each table.
func LoadSettings(compress bool, direct contracts.Direct) *Settings {
	s := &Settings{}
	s.strip = map[string]bool{}
	for _, name := range direct.StripRequestHeaders {
		s.strip[textproto.CanonicalMIMEHeaderKey(name)] = true
	}
	// Node always removes x-next-internal-* (proxyNativeRequest), so the
	// prefix is stripped even from a table that doesn't list it.
	s.stripPrefixes = []string{"X-Next-Internal-"}
	for _, prefix := range direct.StripRequestHeaderPrefixes {
		// "x-next-internal-" → "X-Next-Internal-", how Go keys such headers.
		s.stripPrefixes = append(s.stripPrefixes, textproto.CanonicalMIMEHeaderKey(prefix))
	}
	s.compress = compress
	return s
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
	settings *Settings
	up       *Worker
	// The request as the client sent it, for handing it to Node.
	request *http.Request
	// Whether the Transport has written the request to a worker, on any
	// attempt. The Transport sends it on its own goroutine.
	sent atomic.Bool
	// Whether any of the body has been written, so Flush has something
	// to send.
	wrote bool
}

func (f *Forwarder) serveDirect(w http.ResponseWriter, r *http.Request, s *Settings, up *Worker) {
	if !s.compress {
		f.serveAttempt(w, r, s, up)
		return
	}
	// The compressor sits between the attempt and the client, so the
	// attempt's choices (which headers and when) apply before it.
	httpserver.Compress(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.serveAttempt(w, r, s, up)
	}))(w, r)
}

func (f *Forwarder) serveAttempt(w http.ResponseWriter, r *http.Request, s *Settings, up *Worker) {
	attempt := &directAttempt{ResponseWriter: w, settings: s, up: up, request: r}
	ctx := context.WithValue(r.Context(), directAttemptKey{}, attempt)
	// Go's Transport can send a request again on a new connection, so a
	// failed dial doesn't mean no worker got it. The trace records whether
	// any attempt wrote it; a write that failed counts too, since the worker
	// may still have read it.
	ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		WroteRequest: func(httptrace.WroteRequestInfo) { attempt.sent.Store(true) },
	})
	// Node never guesses a Content-Type (see New in services/node).
	w.Header()["Content-Type"] = nil
	f.direct.ServeHTTP(attempt, r.WithContext(ctx))
}

// attemptOf returns the attempt serveAttempt stored in the request's
// context. f.direct is only reached through serveAttempt, so it's always
// there; a request without one is a bug in Switchyard.
func attemptOf(ctx context.Context) *directAttempt {
	attempt, ok := ctx.Value(directAttemptKey{}).(*directAttempt)
	if !ok {
		panic("switchyard: direct proxy request without a directAttempt")
	}
	return attempt
}

// newDirectProxy forwards to route.go workers. The worker must get the
// request Node would have sent it, and the client the response Node would
// have written.
func (f *Forwarder) newDirectProxy(public *net.TCPAddr, upstreamIdle time.Duration) *httputil.ReverseProxy {
	fw := services.NewForwarding(public)
	return &httputil.ReverseProxy{
		// Node builds a worker's request in three places; Rewrite does the
		// same in one. The client's Host, target and forwarded headers, and
		// X-Forwarded-For and -Port, as for requests to Node
		// (services.Forwarding).
		Rewrite: func(pr *httputil.ProxyRequest) {
			attempt := attemptOf(pr.In.Context())
			fw.Rewrite(pr)
			pr.Out.URL.Host = attempt.up.Address
			// Node removes its internal headers from every request
			// (filterInternalHeaders in server-ipc/utils.ts, called from
			// router-server.ts), and proxyNativeRequest
			// (native-route-proxy.ts) also drops x-next-internal-*. Go's
			// proxy already drops hop-by-hop headers, as proxyNativeRequest
			// does.
			for name := range pr.Out.Header {
				if attempt.settings.strip[name] || hasAnyPrefix(name, attempt.settings.stripPrefixes) {
					delete(pr.Out.Header, name)
				}
			}
			// Node also fills these when the client sent none
			// (base-server.ts, where it updates the x-forwarded-* headers).
			services.SetIfMissing(pr.Out.Header, "X-Forwarded-Host", pr.Out.Host)
			services.SetIfMissing(pr.Out.Header, "X-Forwarded-Proto", "http")
			// proxyNativeRequest sends the worker keep-alive, its token and
			// the route ID as x-matched-path (the client's was stripped
			// above). Node writes the ID's UTF-8 bytes as they are, as Go
			// does with a header value.
			pr.Out.Header["Connection"] = keepAlive
			pr.Out.Header[attempt.up.TokenHeader] = attempt.up.Token
			if attempt.up.MatchedPath != nil {
				pr.Out.Header["X-Matched-Path"] = attempt.up.MatchedPath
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
		// their Idempotency-Key header go to Node (router.headersNodeHandles).
		//
		// Known difference, also on the way to Node: a client's
		// "Content-Length: 0" on GET, HEAD, DELETE or OPTIONS isn't passed on.
		Transport: &http.Transport{
			Proxy:               nil,
			DialContext:         (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
			MaxIdleConns:        0,
			MaxIdleConnsPerHost: 512,
			IdleConnTimeout:     upstreamIdle,
			// Node's client doesn't ask the worker for compression either.
			DisableCompression:    true,
			ExpectContinueTimeout: 1 * time.Second,
		},
		ModifyResponse: func(res *http.Response) error {
			if f.Trace != nil {
				attempt := attemptOf(res.Request.Context())
				f.Trace(attempt.request.RequestURI, "worker", attempt.up.Page, "worker answered")
			}
			httpserver.SkipCompression(res)
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			attempt := attemptOf(r.Context())
			// The worker is gone and never saw the request (Node hasn't told
			// us yet): hand it to Node, as if the worker weren't ready.
			//
			// Known difference: if a new worker for another route has already
			// taken the exited worker's port, the dial succeeds and the new
			// worker answers 403 to the old token, which reaches the client.
			// That needs the operating system to hand out the same port
			// before Node's "gone" arrives, a window of milliseconds.
			if isDialError(err) && !attempt.sent.Load() {
				if attempt.settings.compress {
					httpserver.KeepNodesCompression(attempt.Header())
				}
				if f.Trace != nil {
					f.Trace(attempt.request.RequestURI, "node", attempt.up.Page, "worker connection failed")
				}
				f.node.ServeHTTP(attempt.ResponseWriter, attempt.request)
				return
			}
			// As on the way to Node, nothing is logged when the client left or
			// its upload timed out.
			if r.Context().Err() == nil {
				services.ErrorLog.Printf("route.go worker %s: %v", attempt.up.Address, err)
			}
			// Known difference: the client also gets the 500 when its own upload
			// failed, where Node answers 408 (timed out) or 400 (broke off). And
			// when the worker fails while the upload is paused, the 500 waits
			// until the client sends more, ends its side, or times out: Go's
			// Transport reports the failure only then.
			//
			// TODO: answer with Node's error page, as without Switchyard. Node
			// renders that page per request, so Switchyard would have to hand
			// the request back to Node together with a report that the worker
			// failed, which Node must be able to trust is from Switchyard.
			// Until then the client gets a plain 500 here, where Node sends
			// its error page.
			if f.Trace != nil {
				f.Trace(attempt.request.RequestURI, "switchyard", attempt.up.Page, "worker request failed")
			}
			writeInternalError(attempt.ResponseWriter)
		},
		ErrorLog: services.ErrorLog,
	}
}

// writeInternalError is Switchyard's own answer when a worker fails after it
// may have received the request: a plain 500, with the Cache-Control Node's
// error page has, so no shared cache keeps it.
func writeInternalError(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "private, no-cache, no-store, max-age=0, must-revalidate")
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusInternalServerError)
	// A failed write means the client is gone, so there's no one to tell.
	_, _ = io.WriteString(w, "Internal Server Error")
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

// WriteHeader writes the status line and headers.
func (a *directAttempt) WriteHeader(code int) {
	// The proxy clears the header map after each 1xx response, which also
	// removes the marker that stops Go from guessing a Content-Type.
	if _, ok := a.Header()["Content-Type"]; !ok {
		a.Header()["Content-Type"] = nil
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
