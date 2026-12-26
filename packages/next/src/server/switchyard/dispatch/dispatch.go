// Package dispatch sends each request to the handler that answers it. It asks
// the router which one that is. It doesn't know how a handler reaches its
// service: whoever sets up Switchyard makes the handlers.
package dispatch

import (
	"net/http"
	"sync/atomic"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/contracts"
	"github.com/vercel/next.js/packages/next/src/server/switchyard/router"
)

// Dispatcher is the public handler. It sends each request to the target the
// router picks (see the router package), and to Node when that target can't
// answer: a worker that isn't ready, or a file that is gone.
//
//	client ──► dispatch ──► Node server
//	              ├───────► route.go worker
//	              └───────► file on disk
type Dispatcher struct {
	node  http.Handler
	files FileHandler
	// Trace is called for each request that is answered with a file or goes to
	// Node, with the reason. The worker forwarder reports its own requests. nil
	// unless debugging.
	Trace func(uri, target, route, why string)
	// The current routing state, replaced whole by Update and read once per
	// request, so a request never sees half an update.
	state atomic.Pointer[state]
}

// FileHandler returns false before writing anything if Node needs to answer.
type FileHandler func(http.ResponseWriter, *http.Request, *contracts.Folder, contracts.Asset) bool

// state is what a request is dispatched by.
type state struct {
	table *router.Table
	// route id → handler of the worker serving it
	ready map[string]http.Handler
}

// New sends every request to node until Update brings a route table.
func New(node http.Handler, files FileHandler) *Dispatcher {
	d := &Dispatcher{node: node, files: files}
	d.state.Store(&state{})
	return d
}

// Update replaces the route table and the handlers of the workers that are
// ready, by route id, in one step. The caller doesn't change ready afterwards.
func (d *Dispatcher) Update(table *router.Table, ready map[string]http.Handler) {
	d.state.Store(&state{table: table, ready: ready})
}

func (d *Dispatcher) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s := d.state.Load()
	choice := s.choose(r)
	switch choice.Target {
	case router.File:
		if d.files(w, r, choice.Folder, choice.Asset) {
			if d.Trace != nil {
				d.Trace(r.RequestURI, "switchyard", "", "file")
			}
			return
		}
		choice.Why = "file needs Node"
	case router.GoWorker:
		if worker := s.ready[choice.Route]; worker != nil {
			// The worker proxy reports the outcome. It can still hand
			// the request to Node if the connection fails.
			worker.ServeHTTP(w, r)
			return
		}
		choice.Why = "worker not ready"
	case router.NodeServer:
	}
	if d.Trace != nil {
		d.Trace(r.RequestURI, "node", choice.Route, choice.Why)
	}
	d.node.ServeHTTP(w, r)
}

func (s *state) choose(r *http.Request) router.Decision {
	if s.table == nil {
		return router.Decision{Why: "no route table"}
	}
	return s.table.Decide(router.Request{
		Method:     r.Method,
		RequestURI: r.RequestURI,
		Proto:      r.Proto,
		Host:       r.Host,
		Header:     r.Header,
		Chunked:    len(r.TransferEncoding) > 0,
		Trailers:   len(r.Trailer) > 0,
		HasBody:    r.ContentLength != 0,
	})
}
