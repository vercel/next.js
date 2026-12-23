// switchyard owns `next start`'s public port and forwards requests, unchanged,
// to the Node server on a private loopback port. Once Node sends it a route
// table, it sends route.go requests that Node would pass on unchanged straight
// to their Go workers instead (direct.go, and the router package for the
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
	"net"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/httpserver"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/services"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/services/node"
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
	if *maxHeaderBytes <= httpserver.HeaderReadAllowance {
		return config{}, fmt.Errorf("--max-header-bytes must be greater than %d", httpserver.HeaderReadAllowance)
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

	f := newSwitchyard(node.New(cfg.upstream, addr, cfg.upstreamIdle, token), addr, cfg.upstreamIdle)
	clients := &node.Clients{}
	srv := httpserver.New(f, clients.Connected, clients.Left, cfg.idleTimeout, cfg.headerTimeout, cfg.requestTimeout, cfg.maxHeaderBytes)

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
