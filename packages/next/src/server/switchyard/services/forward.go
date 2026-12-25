// Package services has what Switchyard needs to use the services behind it.
// Each folder in it forwards requests to one service; the code here is shared
// by them.
package services

import (
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"strconv"
	"strings"
)

// ErrorLog reports failed requests and control messages on stderr.
var ErrorLog = log.New(os.Stderr, "switchyard: ", 0)

// Forwarding holds what both of Switchyard's proxies, to Node and to route.go
// workers, need from Switchyard's public address to forward a request as the
// client sent it.
type Forwarding struct {
	publicPort string
	// The Host to send for a request that came without one (HTTP/1.0
	// allows that). Go would otherwise fill in the upstream's private
	// address, which would end up in request.url and redirects. Without
	// Switchyard, Node falls back to its own hostname, localhost unless one
	// was given.
	publicHost string
	// Go reports an IPv4 client as plain IPv4 (10.0.0.5), but Node, listening
	// on all interfaces, reports it as IPv4-mapped IPv6 (::ffff:10.0.0.5).
	// ClientIP uses Node's form when this is set, so X-Forwarded-For has the
	// same value as without Switchyard.
	MapIPv4 bool
}

// NewForwarding is the Forwarding for a Switchyard that listens on public.
func NewForwarding(public *net.TCPAddr) Forwarding {
	port := strconv.Itoa(public.Port)
	host := net.JoinHostPort(public.IP.String(), port)
	if public.IP.IsUnspecified() {
		host = net.JoinHostPort("localhost", port)
	}
	return Forwarding{publicPort: port, publicHost: host, MapIPv4: public.IP.To4() == nil}
}

// Rewrite does the part of a ReverseProxy's Rewrite that both proxies share:
// it builds the outgoing request (pr.Out) from the client's (pr.In) with the
// client's Host, target and forwarded headers, and fills in the
// X-Forwarded-For and X-Forwarded-Port the upstream would have set itself.
// The caller then sets where the request goes (pr.Out.URL.Host).
func (fw Forwarding) Rewrite(pr *httputil.ProxyRequest) {
	pr.Out.URL.Scheme = "http"
	// Keep the client's Host header. pr.Out starts as a copy of pr.In, so it
	// already has it; this guards against ProxyRequest's SetURL helper, which
	// would clear it and make Go send the upstream's address instead. For a
	// target in absolute form ("GET http://other.example/p"), Go's server has
	// already replaced the Host header with the target's host, and the
	// upstream gets the path ("/p") as the target; the client's own Host
	// header can't be recovered here.
	pr.Out.Host = pr.In.Host
	if pr.Out.Host == "" {
		pr.Out.Host = fw.publicHost
	}
	// Go re-escapes some request paths and drops query parameters it can't
	// parse; keepRequestTarget sends the target as the client did, so the
	// upstream sees the same URL as without Switchyard.
	keepRequestTarget(pr.Out, pr.In.RequestURI)
	// With Rewrite, Go deletes the client's forwarded headers before this
	// function runs; put them back, as without Switchyard.
	restoreForwardedHeaders(pr.Out.Header, pr.In.Header)
	// The upstream now sees Switchyard's connection (127.0.0.1 and a private
	// port) instead of the client's, so pass on the client's address and the
	// public port when no proxy in front of us already did.
	SetIfMissing(pr.Out.Header, "X-Forwarded-For", ClientIP(pr.In.RemoteAddr, fw.MapIPv4))
	SetIfMissing(pr.Out.Header, "X-Forwarded-Port", fw.publicPort)
}

// keepRequestTarget makes the outgoing request line carry the target exactly
// as the client sent it. Go writes the request line from the
// URL it parsed, which can differ: it re-escapes some paths (raw "/é" becomes
// "/%C3%A9"), and with Rewrite it drops query parameters it can't parse.
func keepRequestTarget(out *http.Request, requestURI string) {
	path, query, hasQuery := strings.Cut(requestURI, "?")
	// The query string as the client sent it, a bare "?" included, instead of
	// Go's cleaned-up copy.
	out.URL.RawQuery = query
	out.URL.ForceQuery = hasQuery && query == ""
	// When Go would write the path differently, send the client's path text
	// instead (Opaque is sent as is). Only for paths starting with
	// a single "/": Go sends an Opaque starting with "//" as a full URL
	// ("//x" becomes "http://x"), and for those Go's own output already
	// matches the client's.
	if strings.HasPrefix(path, "/") && !strings.HasPrefix(path, "//") && out.URL.EscapedPath() != path {
		out.URL.Opaque = path
	}
}

// With Rewrite set, ReverseProxy removes these from the outgoing request before
// Rewrite runs. restoreForwardedHeaders puts back exactly what the client sent.
var forwardedHeaders = []string{"Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto"}

func restoreForwardedHeaders(out, in http.Header) {
	for _, name := range forwardedHeaders {
		if values, ok := in[name]; ok {
			out[name] = values
		}
	}
}

// SetIfMissing adds a header the client didn't send.
func SetIfMissing(h http.Header, name, value string) {
	if _, ok := h[name]; !ok && value != "" {
		h[name] = []string{value}
	}
}

// ClientIP formats the client address the way Node reports
// socket.remoteAddress, rather than Go's form.
func ClientIP(remoteAddr string, mapIPv4 bool) string {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		return ""
	}
	if ip := net.ParseIP(host); ip != nil && ip.To4() != nil && mapIPv4 {
		return "::ffff:" + ip.To4().String()
	}
	return host
}
