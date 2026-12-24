package node

import (
	"context"
	"net"
	"net/http"
	"net/http/httptrace"
	"sync"
	"sync/atomic"
	"time"
)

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

// Clients gives each client connection its own connections to Node (see
// clientUpstream). The HTTP server calls Connected and Left as clients come
// and go.
type Clients struct {
	upstreams sync.Map // net.Conn -> *clientUpstream
}

// Connected hands the request handler the client's set of connections to
// Node, through the context.
func (clients *Clients) Connected(ctx context.Context, c net.Conn) context.Context {
	upstream := newClientUpstream()
	clients.upstreams.Store(c, upstream)
	return context.WithValue(ctx, clientUpstreamKey{}, upstream)
}

// Left closes the set's idle connections to Node as soon as the client's
// connection closes or is taken over for an upgrade.
func (clients *Clients) Left(c net.Conn) {
	if upstream, ok := clients.upstreams.LoadAndDelete(c); ok {
		if u, ok := upstream.(*clientUpstream); ok {
			u.close()
		}
	}
}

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
// through the HTTP server.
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
