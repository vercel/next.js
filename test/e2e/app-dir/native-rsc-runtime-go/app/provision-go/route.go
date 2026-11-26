package route

import "net/http"

// This route only exists so Vercel's builder provisions Go, which it does for route.go
// but not yet for Go imports. TODO: Remove it and experimental.goRoutes once the
// builder provisions Go for Go imports.
func GET(w http.ResponseWriter, r *http.Request) {
	w.Write([]byte("ok"))
}
