package httpserver

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptrace"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// forwardBodies looks after a request's body while next forwards the request,
// to Node or to a route.go worker: the body streams, the answer can overtake
// it, and what is left of it is never read as another request.
func forwardBodies(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Go's HTTP/1 server reads the rest of the request body before it
		// sends any of the response. Node doesn't: it can answer (a 403, or a
		// streamed response) while the client is still uploading. Full-duplex
		// mode lets the response go out as Node sends it. It fails only for
		// HTTP/2, which Switchyard doesn't serve, so the error is ignored.
		_ = http.NewResponseController(w).EnableFullDuplex()
		if r.ContentLength != 0 && r.Body != nil && r.Body != http.NoBody {
			// Track whether the body is read to its end before Node answers;
			// finishRequestBody closes the connection if it isn't.
			body := newRequestBody(r.Body)
			ctx := context.WithValue(r.Context(), requestBodyKey{}, body)
			// The Transport reports when it is done sending the request
			// (finishRequestBody waits for it).
			ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
				WroteRequest: func(httptrace.WroteRequestInfo) { body.SendingDone() },
			})
			r = r.WithContext(ctx)
			r.Body = body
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
			next.ServeHTTP(w, r)
			finishRequestBody(body, w, r)
			return
		}
		next.ServeHTTP(w, r)
	})
}

type requestBodyKey struct{}

// BodyOf returns the body that forwardBodies follows for r, if it has one.
func BodyOf(r *http.Request) (*RequestBody, bool) {
	body, ok := r.Context().Value(requestBodyKey{}).(*RequestBody)
	return body, ok
}

// RequestBody records how reading the client's request body ended: at a clean
// end (readToEnd), on the request timeout (deadline), or with another error
// such as broken chunked framing. The transport reads the body on its own
// goroutine while the proxy to Node (services/node) checks it, hence the
// atomics.
type RequestBody struct {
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
	UpstreamCloses atomic.Bool
}

func newRequestBody(body io.ReadCloser) *RequestBody {
	return &RequestBody{
		ReadCloser:     body,
		readToEnd:      atomic.Bool{},
		deadline:       atomic.Bool{},
		ended:          make(chan struct{}),
		endOnce:        sync.Once{},
		sent:           make(chan struct{}),
		sentOnce:       sync.Once{},
		readMu:         sync.Mutex{},
		UpstreamCloses: atomic.Bool{},
	}
}

// SendingDone reports that the Transport is done with the request (see sent).
func (b *RequestBody) SendingDone() { b.sentOnce.Do(func() { close(b.sent) }) }

// Close does nothing. The proxy closes the request body when it returns, and
// closing Go's body waits for a read in progress, which is the Transport's,
// still waiting for the client's upload. The proxy would not return, and a
// response without a length would not end, until the upload did.
// finishRequestBody decides what happens to the rest of the body, and Go's
// server closes the body after the handler returns.
func (b *RequestBody) Close() error { return nil }

func (b *RequestBody) Read(p []byte) (int, error) {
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

// TimedOut reports whether the body read stopped at the request timeout.
// When the timeout fires, Go's server cancels the request before the read
// that hit the deadline has returned here, so the proxy can report the
// cancellation first; waiting a moment for that read keeps the two in order.
// A body that isn't being read never ends, so the wait is bounded.
func (b *RequestBody) TimedOut() bool {
	select {
	case <-b.ended:
	case <-time.After(50 * time.Millisecond):
	}
	return b.deadline.Load()
}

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
func finishRequestBody(body *RequestBody, w http.ResponseWriter, r *http.Request) {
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
	if !body.UpstreamCloses.Load() && !connectionCloses(header) && header.Get("Content-Length") != "" {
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

// stopReadingBody shuts down reading on the client's connection, which ends
// every read of r's body at once, the Transport's included, and waits until
// the Transport has stopped. The connection then closes after the response.
func stopReadingBody(body *RequestBody, r *http.Request) {
	select {
	case <-body.ended:
		return
	default:
	}
	socket, ok := r.Context().Value(clientSocketKey{}).(*clientSocket)
	if !ok {
		return
	}
	// An error means the connection is closed already, which ends the reads
	// as well.
	_ = socket.CloseRead()
	select {
	case <-body.sent:
	case <-time.After(time.Second):
		// The Transport is stuck writing to the upstream instead: don't hold
		// the response's end any longer.
	}
}
