package main

import (
	"flag"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/httpserver"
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
	debug          bool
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
	debug := flags.Bool("debug", false, "log the destination of each request")
	if err := flags.Parse(args); err != nil {
		return config{}, err
	}
	set := map[string]bool{}
	flags.Visit(func(f *flag.Flag) { set[f.Name] = true })
	var missing []string
	flags.VisitAll(func(f *flag.Flag) {
		// --debug changes no behavior, so it is optional.
		if f.Name != "debug" && !set[f.Name] {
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
		debug:          *debug,
	}, nil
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
