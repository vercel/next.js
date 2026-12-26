// switchyard owns `next start`'s public port and forwards requests, unchanged,
// to the Node server on a private loopback port. Once Node sends it a route
// table, it answers requests for build files from disk, and sends route.go
// requests that Node would pass on unchanged straight to their Go workers (the
// files and services/goworker packages, and the router package for the
// decision).
//
// Contract with Node (packages/next/src/server/switchyard/bootstrap/start.ts):
//
//		switchyard --listen :3000 --upstream 127.0.0.1:51234 \
//		  --idle-timeout-ms 5000 --header-timeout-ms 60000 \
//		  --request-timeout-ms 300000 --upstream-idle-ms 4000 --max-header-bytes 16384
//
//	  - Every flag except --debug is required. Node passes every behavior value,
//	    read off its own server, so Switchyard has no defaults of its own.
//	  - Node passes the connection metadata secret in __NEXT_PRIVATE_SWITCHYARD_TOKEN.
//	  - Once it listens, it prints `NEXT_SWITCHYARD_READY <port>` on stdout.
//	  - If it can't listen, it prints the error on stderr and exits 1; Node
//	    reports "Failed to start server".
//	  - Node writes control messages to stdin, one JSON object per line
//	    (contracts/messages.go): the route table, then route.go workers as
//	    they start and stop.
//	  - On stdin EOF (Node exited or asked it to stop), SIGINT or SIGTERM it
//	    stops accepting, finishes in-flight requests and exits 0.
//	  - It runs Go code on at most 4 threads at once; a GOMAXPROCS environment
//	    variable overrides that.
package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"syscall"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/contracts"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/httpserver"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/services"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/services/node"
)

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
	addr, ok := ln.Addr().(*net.TCPAddr)
	if !ok {
		fmt.Fprintln(os.Stderr, "switchyard: the listener has no TCP address")
		os.Exit(1)
	}

	f := newSwitchyard(node.New(cfg.upstream, addr, cfg.upstreamIdle, token), addr, cfg.upstreamIdle)
	if cfg.debug {
		f.dispatch.Trace = traceDispatch
		f.goworker.Trace = traceDispatch
	}
	clients := &node.Clients{}
	srv := httpserver.New(f.dispatch, clients.Connected, clients.Left, cfg.idleTimeout, cfg.headerTimeout, cfg.requestTimeout, cfg.maxHeaderBytes)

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

	if err := srv.Serve(httpserver.Listener{Listener: ln}); !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintln(os.Stderr, "switchyard:", err)
		os.Exit(1)
	}
	<-stopped
}

// stopRequested is closed on stdin EOF, SIGINT or SIGTERM, whichever comes
// first. Stdin is a pipe from Node, so EOF also means Node has died. Until
// then, each line Node writes there is a control message for apply.
func stopRequested(apply func(contracts.Message)) <-chan struct{} {
	stop := make(chan struct{})
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM)
	stdinClosed := make(chan struct{})
	go func() {
		readControl(os.Stdin, apply, func(err error) {
			services.ErrorLog.Printf("control message: %v", err)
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
