// Package router decides which route answers a request, from a route table
// that Next.js builds. It knows nothing about connections, upstreams or how
// a route is served: a host (switchyard, or another server) asks Decide and
// does the serving itself. It imports nothing from net/http, so any HTTP
// implementation can call it.
//
// Decide selects a build file or a route.go worker for requests Node would
// answer with that file or pass through unchanged. It selects the Node server
// for requests that need Node's routing.
package router

import (
	"net/textproto"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/contracts"
)

// Table is a loaded route table. It is never changed after Load, so one
// Table can serve concurrent calls to Decide.
type Table struct {
	// Why the app gets no direct routes; empty when it does.
	reason         string
	basePath       string
	maxHeaderBytes int
	nodePrefixes   []string
	// Request headers (canonical names) whose presence sends a request to
	// Node, because a rule Node runs before routing reads them.
	nodeHeaders []string
	// Exact paths (basePath removed) that Node answers: public files, app
	// and pages routes that aren't route.go.
	nodeExact map[string]struct{}
	files     []contracts.Folder
	// Paths answered by a route.go, to its route id. A dynamic route's path
	// (with brackets) can be in here too; no request path matches it.
	goExact map[string]string
	// Dynamic routes in Node's order; the first match wins.
	dynamic []dynamicRoute
}

type dynamicRoute struct {
	path []entry
	// The route.go route id, or "" for a route Node answers.
	route string
}

type entryKind int

const (
	literal      entryKind = iota // one segment equal to text
	param                         // [name]: one non-empty segment
	rest                          // [...name]: one or more segments
	optionalRest                  // [[...name]]: zero or more segments
)

type entry struct {
	kind entryKind
	text string // the literal; unused for the other kinds
}

// Load indexes a checked table. The router owns the maps after this call.
func Load(raw *contracts.Table) *Table {
	if raw.Reason != "" {
		return &Table{reason: raw.Reason}
	}
	t := &Table{
		basePath:       raw.BasePath,
		files:          raw.Files,
		maxHeaderBytes: raw.MaxHeaderBytes,
		nodePrefixes:   raw.NodePrefixes,
		nodeHeaders:    make([]string, len(raw.NodeRequestHeaders)),
		nodeExact:      make(map[string]struct{}, len(raw.NodeExact)),
		goExact:        raw.GoExact,
	}
	for i, name := range raw.NodeRequestHeaders {
		// "rsc" → "Rsc", how Go's HTTP server keys request headers.
		t.nodeHeaders[i] = textproto.CanonicalMIMEHeaderKey(name)
	}
	for _, p := range raw.NodeExact {
		t.nodeExact[p] = struct{}{}
	}
	for _, d := range raw.Dynamic {
		path := make([]entry, len(d.Path))
		for i, segment := range d.Path {
			switch {
			case segment.Param != nil:
				path[i].kind = param
			case segment.Rest == nil:
				path[i] = entry{kind: literal, text: segment.Literal}
			case *segment.Min == 0:
				path[i].kind = optionalRest
			default:
				path[i].kind = rest
			}
		}
		t.dynamic = append(t.dynamic, dynamicRoute{path: path, route: d.Go})
	}
	return t
}

// matches reports whether segments (non-empty, already checked by the
// request gate) fit the pattern.
func matches(pattern []entry, segments []string) bool {
	for i, e := range pattern {
		switch e.kind {
		case rest:
			return len(segments) > i
		case optionalRest:
			return true
		case literal, param:
			// One segment each, checked below.
		}
		if i >= len(segments) {
			return false
		}
		if e.kind == literal && segments[i] != e.text {
			return false
		}
	}
	return len(pattern) == len(segments)
}
