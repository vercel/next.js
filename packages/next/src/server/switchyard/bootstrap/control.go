package main

import (
	"bufio"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/contracts"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/dispatch"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/files"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/router"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/services"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/services/goworker"
)

// readControl calls apply for each message on r until r ends. A line that isn't
// one is reported and skipped, so one bad line can't stop Switchyard.
func readControl(r io.Reader, apply func(contracts.Message), report func(error)) {
	lines := bufio.NewReader(r)
	for {
		// ReadBytes has no line-length limit: the table can be large.
		line, err := lines.ReadBytes('\n')
		if len(line) > 0 {
			if msg, msgErr := contracts.ReadMessage(line); msgErr != nil {
				report(msgErr)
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
		dispatch: dispatch.New(node, files.Serve),
		goworker: goworker.New(node, public, upstreamIdle),
		state:    directState{settings: &goworker.Settings{}, workers: map[string]*goworker.Worker{}},
	}
}

// Keep the path as received and leave query values out of the log.
func traceDispatch(uri, target, route, why string) {
	path, _, _ := strings.Cut(uri, "?")
	services.ErrorLog.Printf("next:switchyard dispatch %s route=%q reason=%q path=%q", target, route, why, path)
}

// apply updates the state from one message, which ReadMessage has checked.
func (f *switchyard) apply(msg contracts.Message) {
	switch msg := msg.(type) {
	case *contracts.Table:
		f.state.table = router.Load(msg)
		f.state.settings = goworker.LoadSettings(msg.Compress, msg.Direct)
	case contracts.WorkerReady:
		f.state.workers[msg.Page] = goworker.NewWorker(msg)
	case contracts.WorkerGone:
		// Each worker has its own token. Matching on it, not the address,
		// keeps a late message for an exited worker from removing a new
		// worker that got the same port.
		for route, up := range f.state.workers {
			if up.Token == msg.Token {
				delete(f.state.workers, route)
			}
		}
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
