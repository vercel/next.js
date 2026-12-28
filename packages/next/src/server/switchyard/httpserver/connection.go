package httpserver

import "net"

// Listener hands Go's server clientSockets, so a request's
// handler can reach the client's connection (clientSocketKey).
//
// TODO: the parity stack (#102336) adds the same wrapper as clientListener
// and clientConn in nodehttp.go. Whichever lands second uses the other's;
// the names differ until then so both build when they meet.
type Listener struct{ net.Listener }

func (l Listener) Accept() (net.Conn, error) {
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
