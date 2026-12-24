package node

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/httpserver"
)

// received is what the stub upstream saw.
type received struct {
	requestURI string
	remoteAddr string
	host       string
	header     http.Header
}

// startCountingProxy runs Switchyard in front of an upstream that counts its
// open connections. With a long upstreamIdle, a connection to Node left idle
// would still be open when the test looks.
func startCountingProxy(t *testing.T, upstreamIdle time.Duration) (string, func() int, <-chan received) {
	t.Helper()
	return startCountingProxyWith(t, upstreamIdle, func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "ok")
	})
}

func startCountingProxyWith(t *testing.T, upstreamIdle time.Duration, handler http.HandlerFunc) (string, func() int, <-chan received) {
	t.Helper()
	var mu sync.Mutex
	open := 0
	seen := make(chan received, 64)
	upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- received{requestURI: r.RequestURI, remoteAddr: r.RemoteAddr, host: r.Host, header: nil}
		handler(w, r)
	}))
	upstream.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		mu.Lock()
		defer mu.Unlock()
		switch state {
		case http.StateNew:
			open++
		case http.StateClosed, http.StateHijacked:
			open--
		case http.StateActive, http.StateIdle:
		}
	}
	upstream.Start()
	t.Cleanup(upstream.Close)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	clients := &Clients{}
	switchyard := httpserver.New(New(upstream.Listener.Addr().String(), ln.Addr().(*net.TCPAddr), upstreamIdle, "switchyard-test-token"), clients.Connected, clients.Left, time.Minute, 5*time.Second, 0, 16<<10)
	go switchyard.Serve(httpserver.Listener{Listener: ln})
	t.Cleanup(func() { switchyard.Close() })
	count := func() int {
		mu.Lock()
		defer mu.Unlock()
		return open
	}
	return ln.Addr().String(), count, seen
}

// Each client connection has its own connections to Node, so one that hangs
// up must take its connection to Node with it, instead of leaving it idle in
// a pool no other client can use.
func TestClosesConnectionsToNodeWhenTheirClientsLeave(t *testing.T) {
	addr, openToNode, _ := startCountingProxy(t, time.Minute)
	for i := 0; i < 20; i++ {
		conn, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		io.WriteString(conn, "GET / HTTP/1.1\r\nHost: shop.example.com\r\n\r\n")
		res, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatal(err)
		}
		io.Copy(io.Discard, res.Body)
		conn.Close()
	}
	deadline := time.Now().Add(2 * time.Second)
	for openToNode() > 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := openToNode(); n > 0 {
		t.Errorf("%d connections to Node still open after all 20 clients left", n)
	}
}

// One client's requests still share one connection to Node, as Node's own
// keep-alive would.
func TestReusesOneConnectionToNodeForOneClient(t *testing.T) {
	addr, openToNode, seen := startCountingProxy(t, time.Minute)
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	reader := bufio.NewReader(conn)
	var upstreamPeers []string
	for i := 0; i < 3; i++ {
		io.WriteString(conn, "GET / HTTP/1.1\r\nHost: shop.example.com\r\n\r\n")
		res, err := http.ReadResponse(reader, nil)
		if err != nil {
			t.Fatal(err)
		}
		io.Copy(io.Discard, res.Body)
		upstreamPeers = append(upstreamPeers, (<-seen).remoteAddr)
	}
	if upstreamPeers[0] != upstreamPeers[1] || upstreamPeers[1] != upstreamPeers[2] {
		t.Errorf("requests reached Node from %v, want one connection", upstreamPeers)
	}
	if n := openToNode(); n != 1 {
		t.Errorf("%d connections to Node open, want 1", n)
	}
}

// All clients together keep at most maxKeptUpstreams connections to Node
// open between requests. Clients beyond that are still served, but their
// connections to Node close with each response.
func TestCapsConnectionsToNodeKeptAcrossClients(t *testing.T) {
	previous := maxKeptUpstreams
	maxKeptUpstreams = 2
	t.Cleanup(func() { maxKeptUpstreams = previous })
	addr, openToNode, _ := startCountingProxy(t, time.Minute)

	var clients []net.Conn
	t.Cleanup(func() {
		for _, c := range clients {
			c.Close()
		}
	})
	for i := 0; i < 5; i++ {
		conn, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		clients = append(clients, conn)
		// Keep-alive: each client stays connected after its response.
		io.WriteString(conn, "GET / HTTP/1.1\r\nHost: shop.example.com\r\n\r\n")
		res, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatal(err)
		}
		io.Copy(io.Discard, res.Body)
		if res.StatusCode != http.StatusOK || res.Close {
			t.Errorf("client %d: got %d with Close=%v, want 200 on a kept connection", i+1, res.StatusCode, res.Close)
		}
	}
	deadline := time.Now().Add(2 * time.Second)
	for openToNode() > 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := openToNode(); n > 2 {
		t.Errorf("%d connections to Node open for 5 idle clients, want at most 2", n)
	}
}

// A slot belongs to an open connection to Node, not to a client: when a
// client's connection to Node idles out, its slot is free again for other
// clients, even though the client itself is still connected.
func TestFreesSlotsWhenConnectionsToNodeIdleOut(t *testing.T) {
	previous := maxKeptUpstreams
	maxKeptUpstreams = 2
	t.Cleanup(func() { maxKeptUpstreams = previous })
	addr, openToNode, seen := startCountingProxy(t, 200*time.Millisecond)

	get := func(conn net.Conn, reader *bufio.Reader) string {
		t.Helper()
		io.WriteString(conn, "GET / HTTP/1.1\r\nHost: shop.example.com\r\n\r\n")
		res, err := http.ReadResponse(reader, nil)
		if err != nil {
			t.Fatal(err)
		}
		io.Copy(io.Discard, res.Body)
		return (<-seen).remoteAddr
	}
	// Two clients take both slots and stay connected.
	for i := 0; i < 2; i++ {
		conn, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.Close() })
		get(conn, bufio.NewReader(conn))
	}
	// Their connections to Node idle out after upstreamIdle.
	deadline := time.Now().Add(3 * time.Second)
	for openToNode() > 0 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if n := openToNode(); n > 0 {
		t.Fatalf("%d connections to Node still open after upstreamIdle", n)
	}
	// A third client can keep its connection to Node between requests.
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	reader := bufio.NewReader(conn)
	first, second := get(conn, reader), get(conn, reader)
	if first != second {
		t.Errorf("third client's requests reached Node from %s and %s, want one kept connection", first, second)
	}
}

// Clients that open connections to Node at the same moment can't keep more
// of them between requests than there are slots.
func TestCapsConnectionsToNodeDialedAtOnce(t *testing.T) {
	previous := maxKeptUpstreams
	maxKeptUpstreams = 2
	t.Cleanup(func() { maxKeptUpstreams = previous })
	addr, openToNode, _ := startCountingProxyWith(t, time.Minute, func(w http.ResponseWriter, r *http.Request) {
		// Hold every request long enough that all ten dial before any ends.
		time.Sleep(200 * time.Millisecond)
		io.WriteString(w, "ok")
	})
	var wg sync.WaitGroup
	conns := make([]net.Conn, 10)
	for i := range conns {
		conn, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		conns[i] = conn
		t.Cleanup(func() { conn.Close() })
		wg.Add(1)
		go func() {
			defer wg.Done()
			io.WriteString(conn, "GET / HTTP/1.1\r\nHost: shop.example.com\r\n\r\n")
			if res, err := http.ReadResponse(bufio.NewReader(conn), nil); err == nil {
				io.Copy(io.Discard, res.Body)
			}
		}()
	}
	wg.Wait()
	deadline := time.Now().Add(2 * time.Second)
	for openToNode() > 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := openToNode(); n > 2 {
		t.Errorf("%d connections to Node kept after 10 simultaneous requests, want at most 2", n)
	}
}

// A connection to Node that has been upgraded (to a WebSocket, say) leaves
// HTTP, so it gives its slot back while the tunnel stays open.
func TestUpgradedConnectionsGiveTheirSlotBack(t *testing.T) {
	previous := maxKeptUpstreams
	maxKeptUpstreams = 1
	t.Cleanup(func() { maxKeptUpstreams = previous })
	tunnelDone := make(chan struct{})
	t.Cleanup(func() { close(tunnelDone) })
	addr, _, seen := startCountingProxyWith(t, time.Minute, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Upgrade") == "" {
			io.WriteString(w, "ok")
			return
		}
		conn, buf, _ := w.(http.Hijacker).Hijack()
		defer conn.Close()
		io.WriteString(buf, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
		buf.Flush()
		<-tunnelDone
	})

	tunnel, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer tunnel.Close()
	io.WriteString(tunnel, "GET /socket HTTP/1.1\r\nHost: shop.example.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
	res, err := http.ReadResponse(bufio.NewReader(tunnel), nil)
	if err != nil || res.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("upgrade: %v %v", res, err)
	}
	<-seen

	// With the tunnel still open, another client can keep its connection.
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	reader := bufio.NewReader(conn)
	var peers []string
	for i := 0; i < 2; i++ {
		io.WriteString(conn, "GET / HTTP/1.1\r\nHost: shop.example.com\r\n\r\n")
		res, err := http.ReadResponse(reader, nil)
		if err != nil {
			t.Fatal(err)
		}
		io.Copy(io.Discard, res.Body)
		peers = append(peers, (<-seen).remoteAddr)
	}
	if peers[0] != peers[1] {
		t.Errorf("requests reached Node from %v while a tunnel was open, want one kept connection", peers)
	}
}
