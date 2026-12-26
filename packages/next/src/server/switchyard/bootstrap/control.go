package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/textproto"
	"slices"
	"strings"
	"time"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/contracts"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/dispatch"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/router"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/services"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/services/goworker"
)

// controlMessage is one line Node writes to Switchyard's stdin
// (packages/next/src/server/switchyard/bootstrap/start.ts):
//
//	{"event":"table","table":{...}}      the route table, once the router loaded
//	{"event":"worker","page":"/api/users/[id]/route","route":"/api/users/[id]",
//	 "address":"127.0.0.1:51300","tokenHeader":"x-next-internal-go-token",
//	 "token":"…"}                         a route.go worker is ready for a page
//	{"event":"gone","address":"127.0.0.1:51300","token":"…"}
//	                                      that worker takes no new requests
type controlMessage struct {
	Event       string          `json:"event"`
	Table       json.RawMessage `json:"table"`
	Page        string          `json:"page"`
	Route       string          `json:"route"`
	Address     string          `json:"address"`
	TokenHeader string          `json:"tokenHeader"`
	Token       string          `json:"token"`
}

// readControl calls apply for each line on r until r ends. A line that isn't
// a message is reported and skipped, so one bad line can't stop Switchyard.
func readControl(r io.Reader, apply func(controlMessage), report func(error)) {
	lines := bufio.NewReader(r)
	for {
		// ReadBytes has no line-length limit: the table can be large.
		line, err := lines.ReadBytes('\n')
		if len(line) > 0 {
			var msg controlMessage
			if jsonErr := json.Unmarshal(line, &msg); jsonErr != nil {
				report(jsonErr)
			} else {
				apply(msg)
			}
		}
		if err != nil {
			if !errors.Is(err, io.EOF) {
				report(err)
			}
			return
		}
	}
}

// switchyard is what Node's control messages change: which requests dispatch
// sends to which worker.
type switchyard struct {
	dispatch *dispatch.Dispatcher
	goworker *goworker.Forwarder
	// apply, which reads and writes it, runs on one goroutine only
	// (readControl).
	state directState
}

// directState is what Switchyard knows from Node: the route table, what Node
// changes on the way to and from a worker, and the workers that are ready.
type directState struct {
	table    *router.Table
	settings *goworker.Settings
	// route id → worker serving it
	workers map[string]*goworker.Worker
}

func newSwitchyard(node http.Handler, public *net.TCPAddr, upstreamIdle time.Duration) *switchyard {
	return &switchyard{
		dispatch: dispatch.New(node),
		goworker: goworker.New(node, public, upstreamIdle),
		state:    directState{settings: &goworker.Settings{}, workers: map[string]*goworker.Worker{}},
	}
}

// Keep the path as received and leave query values out of the log.
func traceDispatch(uri, target, route, why string) {
	path, _, _ := strings.Cut(uri, "?")
	services.ErrorLog.Printf("next:switchyard dispatch %s route=%q reason=%q path=%q", target, route, why, path)
}

// apply updates the state from one control message.
func (f *switchyard) apply(msg controlMessage) {
	switch msg.Event {
	case "table":
		if err := f.state.loadTable(msg.Table); err != nil {
			services.ErrorLog.Printf("route table: %v; sending every request to Node", err)
			return
		}
	case "worker":
		if msg.Page == "" || msg.Address == "" || msg.TokenHeader == "" || msg.Token == "" {
			services.ErrorLog.Printf("incomplete worker message for page %q", msg.Page)
			return
		}
		up := &goworker.Worker{
			Page:    msg.Page,
			Address: msg.Address,
			// The header name as Go keys it, so nothing is converted per
			// request.
			TokenHeader: textproto.CanonicalMIMEHeaderKey(msg.TokenHeader),
			Token:       []string{msg.Token},
		}
		if msg.Route != "" {
			up.MatchedPath = []string{msg.Route}
		}
		f.state.workers[msg.Page] = up
	case "gone":
		if msg.Token == "" {
			services.ErrorLog.Printf("gone message without a token for %s", msg.Address)
			return
		}
		// Each worker has its own token. Matching on it, not the address,
		// keeps a late message for an exited worker from removing a new
		// worker that got the same port.
		for route, up := range f.state.workers {
			// slices.Contains, not up.Token[0], so an entry without a
			// token can't panic the control loop.
			if slices.Contains(up.Token, msg.Token) {
				delete(f.state.workers, route)
			}
		}
	default:
		services.ErrorLog.Printf("unknown control message %q", msg.Event)
		return
	}

	// Each worker's handler is made again, because a new table also changes
	// the settings of the workers that were ready before it. The map is new
	// each time, because requests still read the previous one.
	ready := make(map[string]http.Handler, len(f.state.workers))
	for page, up := range f.state.workers {
		ready[page] = f.goworker.Handler(f.state.settings, up)
	}
	f.dispatch.Update(f.state.table, ready)
}

// loadTable reads the route table: the routing part, and the settings for the
// workers. A table it can't read changes nothing.
func (s *directState) loadTable(data []byte) error {
	table, err := contracts.ReadTable(data)
	if err != nil {
		return err
	}
	s.table = router.Load(table)
	s.settings = goworker.LoadSettings(table.Compress, table.Direct)
	return nil
}
