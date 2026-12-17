// Package page provides the SDK for a server-rendered page.go: a PageFunc
// builds a Node tree with the helpers in this package, and Handler (used by
// the generated worker, never by user code) serves it over the same JSON
// IPC as layout.go. Pages render per request; there are no slots.
package page

import (
	"net/http"
	"net/url"

	nextlayout "nextjs.org/go/layout"
)

// Node is a node in the tree a PageFunc returns; see nextjs.org/go/layout.
type Node = nextlayout.Node

// Context carries the incoming request into a PageFunc; see
// nextjs.org/go/layout.
type Context = nextlayout.Context

// Attr is one element attribute; see nextjs.org/go/layout.
type Attr = nextlayout.Attr

// Attrs is an element's attribute list; see nextjs.org/go/layout.
type Attrs = nextlayout.Attrs

// Node builders, re-exported from nextjs.org/go/layout.
var (
	El       = nextlayout.El
	Html     = nextlayout.Html
	Head     = nextlayout.Head
	Body     = nextlayout.Body
	Div      = nextlayout.Div
	Span     = nextlayout.Span
	P        = nextlayout.P
	Main     = nextlayout.Main
	Header   = nextlayout.Header
	Footer   = nextlayout.Footer
	Nav      = nextlayout.Nav
	Section  = nextlayout.Section
	Article  = nextlayout.Article
	H1       = nextlayout.H1
	H2       = nextlayout.H2
	H3       = nextlayout.H3
	H4       = nextlayout.H4
	H5       = nextlayout.H5
	H6       = nextlayout.H6
	Script   = nextlayout.Script
	Link     = nextlayout.Link
	Meta     = nextlayout.Meta
	Title    = nextlayout.Title
	Textarea = nextlayout.Textarea
	Style    = nextlayout.Style
	Text     = nextlayout.Text
	Fragment = nextlayout.Fragment
	Defer    = nextlayout.Defer
	Slot     = nextlayout.Slot
	Children = nextlayout.Children
	A        = nextlayout.A
	BoolA    = nextlayout.BoolA
	Redirect = nextlayout.Redirect
	NotFound = nextlayout.NotFound
)

// PageFunc renders a page. It receives the request context and the segment
// props (route params and search params) and returns the node tree for the
// page content. The tree renders inside any layouts above the page.
type PageFunc func(ctx *Context, props Props) Node

// Props are the segment props passed to a PageFunc. Params mirrors route.go
// ParamValues: a catch-all param is a slice with one entry per segment.
type Props struct {
	Params       map[string][]string
	SearchParams url.Values
}

// Param returns a route param the way route.go's r.PathValue does: a single
// value as-is, a catch-all joined with "/". A missing param returns "".
func Param(props Props, name string) string {
	return nextlayout.Param(nextlayout.Props{Params: props.Params}, name)
}

// Handler adapts a PageFunc to the page IPC by delegating to the layout
// handler with the slot props dropped. Handler is for the generated worker;
// user code calls PageFunc values directly, never Handler.
func Handler(fn PageFunc) http.Handler {
	return nextlayout.Handler(func(ctx *nextlayout.Context, props nextlayout.Props) nextlayout.Node {
		return fn(ctx, Props{
			Params:       props.Params,
			SearchParams: props.SearchParams,
		})
	})
}
