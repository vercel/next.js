// Package routing decides which route answers a request, from a route table
// that Next.js builds. It knows nothing about connections, upstreams or how
// a route is served: a host (switchyard, or another server) asks Decide and
// does the serving itself. It imports nothing from net/http, so any HTTP
// implementation can call it.
//
// Today the only decision is whether a request can go straight to a route.go
// handler, skipping Node. Decide says yes only for requests Node would pass to
// that handler unchanged; for everything else it answers "Node".
package routing

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"net/textproto"
	"strings"
)

// Version is the route table format this package reads.
const Version = 1

// Table is a loaded route table. It is never changed after Load, so one
// Table can serve concurrent calls to Decide.
type Table struct {
	// Why the app gets no direct routes; empty when it does.
	reason         string
	maxHeaderBytes int
	nodePrefixes   []string
	// Request headers (canonical names) whose presence sends a request to
	// Node, because a rule Node runs before routing reads them.
	nodeHeaders []string
	// Exact paths that Node answers: public files, app and pages routes that
	// aren't route.go.
	nodeExact map[string]struct{}
	// Paths answered by a route.go, to its route id. A dynamic route's path
	// (with brackets) can be in here too; no request path matches it.
	goExact map[string]string
	// Read-only prefix index of dynamic routes, keyed by leading literal
	// segments. Nil when there are no dynamic routes.
	dynamicRoot *dynamicPrefixNode
}

type dynamicPrefixNode struct {
	// Lowest original dynamic-route index in this node or any descendant.
	minOrder int
	// Lowest original dynamic-route index strictly in descendants.
	// math.MaxInt when this node has no children.
	minChildOrder int
	// Dynamic routes whose leading literal prefix ends at this node, in
	// ascending order of their original position in the route table.
	routes []dynamicRoute
	// Single-child fast path for prefix chains (e.g. "/" -> "api"); once a
	// second child is added, children holds all child nodes instead.
	childKey string
	child    *dynamicPrefixNode
	children map[string]*dynamicPrefixNode
}

func (n *dynamicPrefixNode) lookupChild(seg string) *dynamicPrefixNode {
	if n.children != nil {
		return n.children[seg]
	}
	if n.child != nil && n.childKey == seg {
		return n.child
	}
	return nil
}

func (n *dynamicPrefixNode) addChild(seg string, child *dynamicPrefixNode) {
	if n.children == nil {
		if n.child == nil {
			n.childKey = seg
			n.child = child
			return
		}
		n.children = map[string]*dynamicPrefixNode{
			n.childKey: n.child,
			seg:        child,
		}
		n.childKey = ""
		n.child = nil
		return
	}
	n.children[seg] = child
}

type dynamicRoute struct {
	// Original 0-based position in the dynamic route table; lower wins.
	order int
	// Remaining pattern entries after the leading literal prefix.
	tail []entry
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

// tableJSON is the wire format Node writes (see switchyard-route-table.ts).
type tableJSON struct {
	Contract struct {
		Version int `json:"version"`
	} `json:"contract"`
	Reason         string            `json:"reason"`
	MaxHeaderBytes int               `json:"maxHeaderBytes"`
	NodePrefixes   []string          `json:"nodePrefixes"`
	NodeHeaders    []string          `json:"nodeRequestHeaders"`
	NodeExact      []string          `json:"nodeExact"`
	GoExact        map[string]string `json:"goExact"`
	Dynamic        []struct {
		Path []json.RawMessage `json:"path"`
		Go   string            `json:"go"`
	} `json:"dynamic"`
}

// Load reads a route table. A table of another version is an error; the
// caller then routes nothing directly.
func Load(data []byte) (*Table, error) {
	var raw tableJSON
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, fmt.Errorf("route table: %w", err)
	}
	if raw.Contract.Version != Version {
		return nil, fmt.Errorf("route table: version %d, want %d", raw.Contract.Version, Version)
	}
	if raw.Reason != "" {
		return &Table{reason: raw.Reason}, nil
	}
	if raw.MaxHeaderBytes <= 0 {
		return nil, fmt.Errorf("route table: maxHeaderBytes must be positive")
	}
	t := &Table{
		maxHeaderBytes: raw.MaxHeaderBytes,
		nodePrefixes:   raw.NodePrefixes,
		nodeHeaders:    make([]string, len(raw.NodeHeaders)),
		nodeExact:      make(map[string]struct{}, len(raw.NodeExact)),
		goExact:        make(map[string]string, len(raw.GoExact)),
	}
	for i, name := range raw.NodeHeaders {
		// "rsc" → "Rsc", how Go's HTTP server keys request headers.
		t.nodeHeaders[i] = textproto.CanonicalMIMEHeaderKey(name)
	}
	for _, p := range raw.NodeExact {
		t.nodeExact[p] = struct{}{}
	}
	for p, route := range raw.GoExact {
		if route == "" {
			return nil, fmt.Errorf("route table: empty route id for %q", p)
		}
		t.goExact[p] = route
	}
	for i, d := range raw.Dynamic {
		path, err := parsePattern(d.Path)
		if err != nil {
			return nil, fmt.Errorf("route table: dynamic route %d: %w", i, err)
		}
		t.addDynamic(i, path, d.Go)
	}
	return t, nil
}

func (t *Table) addDynamic(order int, path []entry, route string) {
	if t.dynamicRoot == nil {
		t.dynamicRoot = &dynamicPrefixNode{
			minOrder:      order,
			minChildOrder: math.MaxInt,
		}
	}
	prefixLen := 0
	for prefixLen < len(path) && path[prefixLen].kind == literal {
		prefixLen++
	}
	node := t.dynamicRoot
	if order < node.minOrder {
		node.minOrder = order
	}
	for i := 0; i < prefixLen; i++ {
		if order < node.minChildOrder {
			node.minChildOrder = order
		}
		seg := path[i].text
		child := node.lookupChild(seg)
		if child == nil {
			child = &dynamicPrefixNode{
				minOrder:      order,
				minChildOrder: math.MaxInt,
			}
			node.addChild(seg, child)
		}
		node = child
	}
	var tail []entry
	if prefixLen < len(path) {
		tail = path[prefixLen:]
	}
	node.routes = append(node.routes, dynamicRoute{
		order: order,
		tail:  tail,
		route: route,
	})
}

// parsePattern reads a pattern written as a segment list, as in the router
// contract spec (section 9.1): "docs" is a literal segment, {"param": "id"}
// one segment, {"rest": "path", "min": 1} the remaining segments.
func parsePattern(items []json.RawMessage) ([]entry, error) {
	path := make([]entry, 0, len(items))
	for i, item := range items {
		var text string
		if err := json.Unmarshal(item, &text); err == nil {
			if text == "" {
				return nil, fmt.Errorf("empty literal segment")
			}
			path = append(path, entry{kind: literal, text: text})
			continue
		}
		var obj struct {
			Param *string `json:"param"`
			Rest  *string `json:"rest"`
			Min   *int    `json:"min"`
		}
		// Unknown fields (a "suffix", an "is" constraint from a later version
		// of the format) are an error: matching without them would accept
		// paths Node doesn't.
		decoder := json.NewDecoder(bytes.NewReader(item))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&obj); err != nil {
			return nil, fmt.Errorf("segment %d: %w", i, err)
		}
		switch {
		case obj.Param != nil && obj.Rest == nil && obj.Min == nil:
			path = append(path, entry{kind: param})
		case obj.Rest != nil && obj.Param == nil && obj.Min != nil && (*obj.Min == 0 || *obj.Min == 1):
			if i != len(items)-1 {
				return nil, fmt.Errorf("segment %d: rest must be last", i)
			}
			kind := rest
			if *obj.Min == 0 {
				kind = optionalRest
			}
			path = append(path, entry{kind: kind})
		default:
			return nil, fmt.Errorf("segment %d: unsupported entry %s", i, item)
		}
	}
	return path, nil
}

// matchesPath reports whether the validated remaining path (empty for zero
// segments, otherwise non-empty '/'-separated segments with no leading or
// trailing slash) fits the pattern.
func matchesPath(pattern []entry, remaining string) bool {
	for _, e := range pattern {
		switch e.kind {
		case rest:
			return remaining != ""
		case optionalRest:
			return true
		}
		if remaining == "" {
			return false
		}
		seg, next, _ := strings.Cut(remaining, "/")
		if e.kind == literal && seg != e.text {
			return false
		}
		remaining = next
	}
	return remaining == ""
}
