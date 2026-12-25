package route

import (
	"encoding/json"
	"io"
	"net/http"
)

func DELETE(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{
		"host":     r.Host,
		"body":     string(body),
		"fromGo":   r.Header.Get("X-From-Go"),
		"original": r.Header.Get("X-Original"),
	})
}
