package proxy

import (
	"net/http"
	"nextjs.org/go/proxy"
)

func proxyHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("x-src-proxy", "yes")
	if r.URL.Path == "/native-proxy/rewrite" || r.URL.Query().Get("override") == "1" {
		headers := r.Header.Clone()
		switch r.URL.Query().Get("host") {
		case "remove":
			headers.Del("Host")
		case "replace":
			headers.Set("Host", "replacement.example.test")
		default:
			headers.Set("Host", r.Host)
		}
		headers.Set("x-from-go", "proxy")
		if r.URL.Path == "/native-proxy/rewrite" {
			proxy.Rewrite(w, "/native-proxy/native", proxy.WithRequestHeaders(headers))
		} else {
			proxy.Next(w, proxy.WithRequestHeaders(headers))
		}
		return
	}
	proxy.Next(w)
}
