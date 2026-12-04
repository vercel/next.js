// Package proxy keeps existing imports working while callers migrate to nextjs.org/go/proxy.
// Deprecated: Import nextjs.org/go/proxy instead.
package proxy

import (
	"net/http"

	"nextjs.org/go/proxy"
)

type (
	Config    = proxy.Config
	Matcher   = proxy.Matcher
	Condition = proxy.Condition
	Option    = proxy.Option
)

func WithRequestHeaders(headers http.Header) Option {
	return proxy.WithRequestHeaders(headers)
}

func Next(w http.ResponseWriter, opts ...Option) {
	proxy.Next(w, opts...)
}

func Rewrite(w http.ResponseWriter, destination string, opts ...Option) {
	proxy.Rewrite(w, destination, opts...)
}
