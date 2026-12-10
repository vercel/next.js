package route

import (
	"encoding/json"
	"net/http"
)

func GET(w http.ResponseWriter, r *http.Request) {
	json.NewEncoder(w).Encode(map[string]any{
		"route": "app/adapter-static",
		"path":  r.URL.EscapedPath(), "requestURI": r.RequestURI,
		"query": r.URL.RawQuery,
	})
}
