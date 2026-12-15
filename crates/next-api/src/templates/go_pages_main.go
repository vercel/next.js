package main

import (
	"context"
	"crypto/subtle"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"time"
	// __NEXT_GO_PAGE_IMPORTS__
)

func main() {
	// One worker serves every page.go of a production build. Next.js renders
	// the page and names the selected page's descriptor base in
	// x-next-go-page; requests never select a handler by pathname.
	pages := map[string]http.Handler{
		// __NEXT_GO_PAGES__
	}
	token := os.Getenv("__NEXT_GO_TOKEN")
	if token == "" {
		panic("native page must be started by Next.js")
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	// Next.js authenticates every request with this worker's token and
	// replaces client-supplied x-next-internal-* headers before forwarding,
	// so x-next-go-page is trusted once the token matches.
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("x-next-internal-go-token")), []byte(token)) != 1 {
			http.Error(w, "Forbidden", http.StatusForbidden)
			return
		}
		selected := r.Header.Values("X-Next-Go-Page")
		if len(selected) != 1 {
			http.NotFound(w, r)
			return
		}
		handler, ok := pages[selected[0]]
		if !ok {
			http.NotFound(w, r)
			return
		}
		handler.ServeHTTP(w, r)
	})}
	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		_, _ = io.Copy(io.Discard, os.Stdin)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		_ = server.Shutdown(ctx)
	}()
	if _, err := fmt.Fprintf(os.Stdout, "\x1eNEXT_GO_READY:%s:%d\n", token, listener.Addr().(*net.TCPAddr).Port); err != nil {
		panic(err)
	}
	if err := server.Serve(listener); err != nil && err != http.ErrServerClosed {
		panic(err)
	}
	<-shutdownDone
}
