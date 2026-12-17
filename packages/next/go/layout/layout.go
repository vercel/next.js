// Package layout provides the SDK for a root layout.go: a LayoutFunc builds
// a Node tree with the helpers in this package, and Handler (used by the
// generated worker, never by user code) serves it over the layout IPC.
package layout

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
)

// LayoutFunc renders the root layout. It receives the request context and
// the segment props (children slot, parallel-route slots, route params and
// search params) and returns the node tree for the page.
type LayoutFunc func(ctx *Context, props Props) Node

// Props are the parallel-route segment props passed to a LayoutFunc.
// Children is Slot("children"); Slots holds one Slot(name) per parallel
// route the caller requested. Params mirrors route.go ParamValues: a
// catch-all param is a slice with one entry per segment.
type Props struct {
	Children     Node
	Slots        map[string]Node
	Params       map[string][]string
	SearchParams url.Values
}

// Param returns a route param the way route.go's r.PathValue does: a single
// value as-is, a catch-all joined with "/". A missing param returns "".
func Param(props Props, name string) string {
	return strings.Join(props.Params[name], "/")
}

// Context carries the incoming request into a LayoutFunc, plus the response
// helpers a layout may need. SetCookie calls are collected and returned to
// Next.js with the rendered node.
type Context struct {
	Request *http.Request

	cookies []*http.Cookie
}

// redirectSignal is the panic value Redirect uses to unwind the LayoutFunc;
// Handler recovers it and answers with a redirect response.
type redirectSignal struct {
	url    string
	status int
}

// notFoundSignal is the panic value NotFound uses; Handler recovers it and
// answers with a notFound response.
type notFoundSignal struct{}

// Header returns the first incoming request header with the given name, or
// "" if there is none (or no request).
func (c *Context) Header(name string) string {
	if c == nil || c.Request == nil {
		return ""
	}
	return c.Request.Header.Get(name)
}

// Cookie returns the named cookie from the incoming request, delegating to
// http.Request.Cookie.
func (c *Context) Cookie(name string) (*http.Cookie, error) {
	if c == nil || c.Request == nil {
		return nil, http.ErrNoCookie
	}
	return c.Request.Cookie(name)
}

// SetCookie records a cookie for Next.js to set on the response. Nil
// cookies are ignored. The cookie is copied, so later mutation by the
// caller does not affect the recorded value.
func (c *Context) SetCookie(cookie *http.Cookie) {
	if c == nil || cookie == nil {
		return
	}
	copied := *cookie
	c.cookies = append(c.cookies, &copied)
}

// Redirect aborts the layout with a redirect to url (status 307). It does
// not return; it panics with the SDK sentinel, which Handler converts to a
// redirect response for Next.js to act on.
func Redirect(url string) {
	panic(redirectSignal{url: url, status: http.StatusTemporaryRedirect})
}

// NotFound aborts the layout with a not-found response. It does not return;
// it panics with the SDK sentinel, which Handler converts accordingly.
func NotFound() {
	panic(notFoundSignal{})
}

// Redirect aborts the layout via ctx. It is the Context method form of
// the package-level Redirect and panics with the same sentinel.
func (c *Context) Redirect(url string) {
	Redirect(url)
}

// NotFound aborts the layout via ctx. It is the Context method form of
// the package-level NotFound and panics with the same sentinel.
func (c *Context) NotFound() {
	NotFound()
}

// Attr is one element attribute. A boolean attribute (Bool true, via BoolA)
// marshals as [name, true]; any other attribute marshals as [name, value].
// Attributes with an empty name, or with an empty value and Bool false, are
// dropped when a node is built.
type Attr struct {
	Name  string
	Value string
	Bool  bool
}

// Attrs is an element's attribute list, in render order.
type Attrs []Attr

// A builds a name="value" attribute. An empty value drops the attribute.
func A(name, value string) Attr {
	return Attr{Name: name, Value: value}
}

// BoolA builds a valueless boolean attribute, marshaled as [name, true].
func BoolA(name string) Attr {
	return Attr{Name: name, Bool: true}
}

// Node is a node in the tree a LayoutFunc returns. Nodes are created with
// the builders in this package (El, the typed element helpers, Text,
// Fragment, Slot and Children); a nil Node child is dropped by builders.
type Node interface {
	isNode()
	MarshalJSON() ([]byte, error)
}

type elementNode struct {
	tag      string
	attrs    Attrs
	children []Node
}

type textNode struct {
	text string
}

type fragmentNode struct {
	children []Node
}

type slotNode struct {
	name string
}

func (elementNode) isNode()  {}
func (textNode) isNode()     {}
func (fragmentNode) isNode() {}
func (slotNode) isNode()     {}

// MarshalJSON encodes an element as
// {"t":"element","tag":...,"attrs":[[name,value|true]...],"children":[...]}.
// attrs and children are always arrays (never null); dropped attributes
// (empty name, or empty value with Bool false) never reach the wire.
func (n elementNode) MarshalJSON() ([]byte, error) {
	attrs := make([][]any, 0, len(n.attrs))
	for _, attr := range n.attrs {
		if attr.Name == "" {
			continue
		}
		if attr.Bool {
			attrs = append(attrs, []any{attr.Name, true})
			continue
		}
		if attr.Value == "" {
			continue
		}
		attrs = append(attrs, []any{attr.Name, attr.Value})
	}
	children := n.children
	if children == nil {
		children = []Node{}
	}
	return json.Marshal(struct {
		Type     string  `json:"t"`
		Tag      string  `json:"tag"`
		Attrs    [][]any `json:"attrs"`
		Children []Node  `json:"children"`
	}{
		Type:     "element",
		Tag:      n.tag,
		Attrs:    attrs,
		Children: children,
	})
}

// MarshalJSON encodes a text node as {"t":"text","text":...}.
func (n textNode) MarshalJSON() ([]byte, error) {
	return json.Marshal(struct {
		Type string `json:"t"`
		Text string `json:"text"`
	}{
		Type: "text",
		Text: n.text,
	})
}

// MarshalJSON encodes a fragment as
// {"t":"fragment","children":[...]}, with children always an array.
func (n fragmentNode) MarshalJSON() ([]byte, error) {
	children := n.children
	if children == nil {
		children = []Node{}
	}
	return json.Marshal(struct {
		Type     string `json:"t"`
		Children []Node `json:"children"`
	}{
		Type:     "fragment",
		Children: children,
	})
}

// MarshalJSON encodes a slot placeholder as {"t":"slot","name":...}. The
// slot is substituted with the matching parallel-route element by Next.js.
func (n slotNode) MarshalJSON() ([]byte, error) {
	return json.Marshal(struct {
		Type string `json:"t"`
		Name string `json:"name"`
	}{
		Type: "slot",
		Name: n.name,
	})
}

// El builds an element node for tag. Nil children are dropped; attributes
// with an empty name, or an empty value and Bool false, are dropped.
func El(tag string, attrs Attrs, children ...Node) Node {
	return elementNode{
		tag:      tag,
		attrs:    cleanAttrs(attrs),
		children: cleanChildren(children),
	}
}

// Html builds an <html> element. See El for attribute and child handling.
func Html(attrs Attrs, children ...Node) Node { return El("html", attrs, children...) }

// Head builds a <head> element. See El for attribute and child handling.
func Head(attrs Attrs, children ...Node) Node { return El("head", attrs, children...) }

// Body builds a <body> element. See El for attribute and child handling.
func Body(attrs Attrs, children ...Node) Node { return El("body", attrs, children...) }

// Div builds a <div> element. See El for attribute and child handling.
func Div(attrs Attrs, children ...Node) Node { return El("div", attrs, children...) }

// Span builds a <span> element. See El for attribute and child handling.
func Span(attrs Attrs, children ...Node) Node { return El("span", attrs, children...) }

// P builds a <p> element. See El for attribute and child handling.
func P(attrs Attrs, children ...Node) Node { return El("p", attrs, children...) }

// Main builds a <main> element. See El for attribute and child handling.
func Main(attrs Attrs, children ...Node) Node { return El("main", attrs, children...) }

// Header builds a <header> element. See El for attribute and child handling.
func Header(attrs Attrs, children ...Node) Node { return El("header", attrs, children...) }

// Footer builds a <footer> element. See El for attribute and child handling.
func Footer(attrs Attrs, children ...Node) Node { return El("footer", attrs, children...) }

// Nav builds a <nav> element. See El for attribute and child handling.
func Nav(attrs Attrs, children ...Node) Node { return El("nav", attrs, children...) }

// Section builds a <section> element. See El for attribute and child handling.
func Section(attrs Attrs, children ...Node) Node { return El("section", attrs, children...) }

// Article builds an <article> element. See El for attribute and child handling.
func Article(attrs Attrs, children ...Node) Node { return El("article", attrs, children...) }

// H1 builds an <h1> element. See El for attribute and child handling.
func H1(attrs Attrs, children ...Node) Node { return El("h1", attrs, children...) }

// H2 builds an <h2> element. See El for attribute and child handling.
func H2(attrs Attrs, children ...Node) Node { return El("h2", attrs, children...) }

// H3 builds an <h3> element. See El for attribute and child handling.
func H3(attrs Attrs, children ...Node) Node { return El("h3", attrs, children...) }

// H4 builds an <h4> element. See El for attribute and child handling.
func H4(attrs Attrs, children ...Node) Node { return El("h4", attrs, children...) }

// H5 builds an <h5> element. See El for attribute and child handling.
func H5(attrs Attrs, children ...Node) Node { return El("h5", attrs, children...) }

// H6 builds an <h6> element. See El for attribute and child handling.
func H6(attrs Attrs, children ...Node) Node { return El("h6", attrs, children...) }

// Script builds a <script> element. See El for attribute and child handling.
func Script(attrs Attrs, children ...Node) Node { return El("script", attrs, children...) }

// Link builds a <link> element. See El for attribute and child handling.
func Link(attrs Attrs, children ...Node) Node { return El("link", attrs, children...) }

// Meta builds a <meta> element. See El for attribute and child handling.
func Meta(attrs Attrs, children ...Node) Node { return El("meta", attrs, children...) }

// Title builds a <title> element. See El for attribute and child handling.
func Title(attrs Attrs, children ...Node) Node { return El("title", attrs, children...) }

// Textarea builds a <textarea> element. See El for attribute and child handling.
func Textarea(attrs Attrs, children ...Node) Node { return El("textarea", attrs, children...) }

// Style builds a <style> element. See El for attribute and child handling.
func Style(attrs Attrs, children ...Node) Node { return El("style", attrs, children...) }

// Text builds a text node. This is the only way to add literal text: element
// builders take Node children, so wrap strings with Text.
func Text(s string) Node {
	return textNode{text: s}
}

// Fragment builds a fragment node holding children without an element of
// its own. Nil children are dropped.
func Fragment(children ...Node) Node {
	return fragmentNode{children: cleanChildren(children)}
}

// deferredNode is a subtree rendered after the shell streams: Handler
// replaces it with a request-owned placeholder carrying the task ID, sends
// the shell first, then runs fn and streams the result as a follow-up
// frame. The shared node itself is never mutated, so a package-level
// Defer node can be reused across requests.
type deferredNode struct {
	fn func() Node
}

func (*deferredNode) isNode() {}

// MarshalJSON encodes a deferred placeholder as {"t":"deferred","id":...}.
// Handler replaces deferred nodes with request-owned placeholders before
// marshaling, so the ID here is only a fallback for direct marshaling.
func (n *deferredNode) MarshalJSON() ([]byte, error) {
	return json.Marshal(struct {
		Type string `json:"t"`
		ID   int    `json:"id"`
	}{
		Type: "deferred",
		ID:   0,
	})
}

// Defer marks fn's result as a deferred subtree: the shell (and everything
// around it) streams to Next.js first, and fn runs afterwards, its result
// streamed in when ready. fn runs on a worker goroutine after Layout
// returns, so it must not retain per-request mutable state; values captured
// from ctx must be extracted before returning. Nested deferred nodes in
// fn's result are an error. Cookies must be set before Layout returns, not
// inside fn.
func Defer(fn func() Node) Node {
	return &deferredNode{fn: fn}
}

// Slot builds a placeholder for the named parallel-route slot.
func Slot(name string) Node {
	return slotNode{name: name}
}

// Children returns the children slot (Slot("children")), for use wherever
// the page content should render. Props.Children is the same node.
func Children() Node {
	return Slot("children")
}

func cleanAttrs(attrs Attrs) Attrs {
	cleaned := make(Attrs, 0, len(attrs))
	for _, attr := range attrs {
		if attr.Name == "" {
			continue
		}
		if !attr.Bool && attr.Value == "" {
			continue
		}
		cleaned = append(cleaned, attr)
	}
	return cleaned
}

func cleanChildren(children []Node) []Node {
	cleaned := make([]Node, 0, len(children))
	for _, child := range children {
		if child == nil {
			continue
		}
		cleaned = append(cleaned, child)
	}
	return cleaned
}
