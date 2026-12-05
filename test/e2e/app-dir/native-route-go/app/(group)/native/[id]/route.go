package route

import (
	"embed"
	"encoding/json"
	"example.com/native-route/internal/message"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
)

//go:embed assets/*
var assets embed.FS

// Only the production recovery test sets this path. The worker exits once before readiness.
func init() {
	if path := os.Getenv("NEXT_TEST_GO_STARTUP_FAIL_ONCE_PATH"); path != "" {
		if _, err := os.Stat(path); os.IsNotExist(err) {
			if err := os.WriteFile(path, []byte("failed once"), 0600); err != nil {
				panic(err)
			}
			panic("startup-fail-once")
		}
	}
}

func GET(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Handled-By", "GET")
	serveNative(w, r)
}

func POST(w http.ResponseWriter, r *http.Request) {
	post(w, r)
}

func serveNative(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	if query.Get("crash") == "1" {
		os.Exit(2)
	}
	if query.Get("stream") == "1" {
		w.Write([]byte("first"))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		return
	}
	body, _ := io.ReadAll(r.Body)
	asset, _ := assets.ReadFile("assets/message.txt")
	entries, _ := assets.ReadDir("assets")
	w.Header().Set("Content-Type", "application/json")
	w.Header().Add("Set-Cookie", "first=1; Path=/")
	w.Header().Add("Set-Cookie", "second=2; Path=/")
	w.Header().Set("X-Native-Route", "yes")
	if query.Get("omit-vary") != "1" {
		w.Header().Add("Vary", "X-Go")
	}
	w.Header().Add("Link", "</go.css>; rel=preload")
	w.WriteHeader(201)
	json.NewEncoder(w).Encode(map[string]any{
		"id": r.PathValue("id"), "method": r.Method, "query": r.URL.RawQuery,
		"body": string(body), "sibling": sibling(), "dependency": message.Text(),
		"contentLength": r.ContentLength,
		"embedded":      strings.TrimSpace(string(asset)), "assetCount": len(entries),
		"proxy": r.Header.Get("X-Proxy-Count"), "pid": os.Getpid(),
		"repeated": r.Header.Values("X-Repeated"),
		"path":     r.URL.EscapedPath(), "requestURI": r.RequestURI,
		"address":         r.Context().Value(http.LocalAddrContextKey).(net.Addr).String(),
		"privateMetadata": r.Header.Get("x-next-internal-go-token") != "" || r.Header.Get("x-next-internal-test") != "" || r.Header.Get("x-matched-path") != "" || r.Header.Get("x-next-internal-go-route-params") != "",
	})
}
