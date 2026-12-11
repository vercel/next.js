package route

import (
	"io"
	"net/http"
	"sync"
)

var (
	mu       sync.Mutex
	releases = map[string]chan struct{}{}
)

// release returns the channel on which the POST with that id tells the GET
// with the same id to go on. It holds one message, so either may come first.
func release(id string) chan struct{} {
	mu.Lock()
	defer mu.Unlock()
	ch, ok := releases[id]
	if !ok {
		ch = make(chan struct{}, 1)
		releases[id] = ch
	}
	return ch
}

// GET writes one chunk and flushes it, then writes a second chunk once a
// POST with the same id has arrived.
func GET(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	io.WriteString(w, "first\n")
	w.(http.Flusher).Flush()
	select {
	case <-release(r.URL.Query().Get("id")):
	case <-r.Context().Done():
		return
	}
	io.WriteString(w, "second\n")
}

func POST(w http.ResponseWriter, r *http.Request) {
	select {
	case release(r.URL.Query().Get("id")) <- struct{}{}:
	default:
	}
}
