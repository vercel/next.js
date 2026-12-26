// Package dispatch sends each request to the handler that answers it. It asks
// the router which one that is. It doesn't know how a handler reaches its
// service: whoever sets up Switchyard makes the handlers.
package dispatch

import (
	"net/http"
	"sync/atomic"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/router"
)

// Dispatcher is the public handler. Each request goes either to Node, or
// straight to a route.go worker when Node's route table says Node would have
// sent it there unchanged (see the router package).
//
//	client ──► dispatch ──► Node server
//	                  └───► route.go worker
type Dispatcher struct {
	node http.Handler
	// The current routing state, replaced whole by Update and read once per
	// request, so a request never sees half an update.
	state atomic.Pointer[state]
}

// state is what a request is dispatched by.
type state struct {
	table *router.Table
	// route id → handler of the worker serving it
	ready map[string]http.Handler
}

// New sends every request to node until Update brings a route table.
func New(node http.Handler) *Dispatcher {
	d := &Dispatcher{node: node}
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
	if worker := s.choose(r); worker != nil {
		worker.ServeHTTP(w, r)
		return
	}
	d.node.ServeHTTP(w, r)
}

// choose returns the worker that answers r directly, or nil for Node.
func (s *state) choose(r *http.Request) http.Handler {
	if s.table == nil {
		return nil
	}
	decision := s.table.Decide(router.Request{
		Method:     r.Method,
		RequestURI: r.RequestURI,
		Proto:      r.Proto,
		Host:       r.Host,
		Header:     r.Header,
		Chunked:    len(r.TransferEncoding) > 0,
		Trailers:   len(r.Trailer) > 0,
	})
	// A route's worker is missing until Node has started it: the first
	// request to a route goes through Node, which starts it and then
	// announces it.
	if decision.Target == router.GoWorker {
		return s.ready[decision.Route]
	}
	return nil
}
