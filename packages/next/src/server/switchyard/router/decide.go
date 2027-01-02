package router

import (
	"strings"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/contracts"
)

// Request is what Decide reads, as the client sent it.
type Request struct {
	Method string
	// The request target from the request line, not decoded.
	RequestURI string
	// "HTTP/1.1", "HTTP/1.0", ...
	Proto string
	// Host is separate because HTTP servers remove it from Header.
	Host string
	// Header fields by canonical name ("Accept-Encoding"), one entry per
	// line the client sent, without Host. An http.Header can be passed as is.
	Header map[string][]string
	// Whether the request body is chunked. Go's server takes Transfer-Encoding
	// out of Header, but Node counts that line too.
	Chunked bool
	// Go removes the Trailer line from Header when reading a chunked body.
	Trailers bool
	// A positive Content-Length or a chunked request.
	HasBody bool
}

// Target identifies the service that should handle the request.
type Target int

const (
	// The Node server receives the whole request and routes it itself.
	NodeServer Target = iota
	// A Go worker runs the handler identified by Decision.Route.
	GoWorker
	// The file Decision.Asset in Decision.Folder is the whole answer.
	File
)

// Decision is the router's answer. Its zero value selects the Node server.
type Decision struct {
	Target Target
	Folder *contracts.Folder // Where a file is, and its headers.
	Asset  contracts.Asset
	Route  string // Route ID for a Go worker.
	Why    string // Reason for selecting the Node server, for debugging.
}

func nodeServer(why string) Decision { return Decision{Target: NodeServer, Why: why} }
func goWorker(route string) Decision { return Decision{Target: GoWorker, Route: route} }

// Decide selects a file or a worker only when Node would send the same file, or
// pass the request to that worker unchanged. Files come first, as in Node.
func (t *Table) Decide(r Request) Decision {
	if t.reason != "" {
		return nodeServer("app: " + t.reason)
	}
	if why := t.checkRequest(r); why != "" {
		return nodeServer(why)
	}
	path, query, hasQuery := strings.Cut(r.RequestURI, "?")
	// Node ignores the query for build files. Match the raw path before
	// /_next/ sends the rest to Node. No decoding or path cleanup.
	for i := range t.files {
		folder := &t.files[i]
		asset, ok := folder.Entries[path]
		if !ok {
			continue
		}
		if r.Method != "GET" && r.Method != "HEAD" {
			return nodeServer("file method")
		}
		// Node can finish the response while the client is still uploading.
		if r.HasBody {
			return nodeServer("file request with a body")
		}
		// Node handles ranges, validators, and compression.
		for _, name := range []string{"Range", "If-Range", "If-Match", "If-None-Match", "If-Modified-Since", "If-Unmodified-Since"} {
			if _, present := r.Header[name]; present {
				return nodeServer("file header " + name)
			}
		}
		if enc := r.Header["Accept-Encoding"]; asset.Compressible && len(enc) > 0 && enc[0] != "identity" {
			return nodeServer("file compression")
		}
		return Decision{Target: File, Folder: folder, Asset: asset}
	}
	if hasQuery {
		if why := checkQuery(query); why != "" {
			return nodeServer(why)
		}
	}
	logical, segments, why := t.logicalPath(path)
	if why != "" {
		return nodeServer(why)
	}
	return t.match(logical, segments)
}

// logicalPath strips the basePath before checking the path against Node's rules.
func (t *Table) logicalPath(path string) (string, []string, string) {
	if !strings.HasPrefix(path, "/") {
		return "", nil, "target not in origin form"
	}
	if t.basePath != "" {
		rest, ok := strings.CutPrefix(path, t.basePath)
		// Node sends the basePath root to the worker as "basePath/".
		if !ok || !strings.HasPrefix(rest, "/") || rest == "/" {
			return "", nil, "outside basePath or its root"
		}
		path = rest
	}
	for _, prefix := range t.nodePrefixes {
		if strings.HasPrefix(path, prefix) {
			return "", nil, "node prefix " + prefix
		}
	}
	segments, why := checkPath(path)
	return path, segments, why
}

// match repeats Node's choice of route: exact paths first, then dynamic
// routes in Node's order.
func (t *Table) match(path string, segments []string) Decision {
	if _, ok := t.nodeExact[path]; ok {
		return nodeServer("exact Node route")
	}
	if route, ok := t.goExact[path]; ok {
		return goWorker(route)
	}
	for _, d := range t.dynamic {
		if matches(d.path, segments) {
			if d.route == "" {
				return nodeServer("dynamic Node route")
			}
			return goWorker(d.route)
		}
	}
	return nodeServer("no route")
}
