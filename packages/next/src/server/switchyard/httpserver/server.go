// Package httpserver is Switchyard's public HTTP server: listening, client
// connections, request bodies, and compression. It doesn't know what answers a
// request: it is given the handler.
package httpserver

import (
	"context"
	"log"
	"net"
	"net/http"
	"os"
	"time"
)

// HeaderReadAllowance is what net/http adds to Server.MaxHeaderBytes for its
// read buffer.
const HeaderReadAllowance = 4096

// New is the public server. It times out what Node times out: idle
// keep-alive connections, request headers, and whole requests. Responses
// aren't limited, so long streams aren't cut off, as in Node.
//
// connected is called when a client connects, and its context reaches every
// request on that connection. left is called once the connection closes or is
// taken over for an upgrade.
func New(handler http.Handler, connected func(context.Context, net.Conn) context.Context, left func(net.Conn), idleTimeout, headerTimeout, requestTimeout time.Duration, maxHeaderBytes int) *http.Server {
	return &http.Server{
		Handler: forwardBodies(handler),
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			if socket, ok := c.(*clientSocket); ok {
				ctx = context.WithValue(ctx, clientSocketKey{}, socket)
			}
			return connected(ctx, c)
		},
		ConnState: func(c net.Conn, state http.ConnState) {
			if state != http.StateClosed && state != http.StateHijacked {
				return
			}
			left(c)
		},
		IdleTimeout:       idleTimeout,
		ReadHeaderTimeout: headerTimeout,
		MaxHeaderBytes:    maxHeaderBytes - HeaderReadAllowance,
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
