package route

import (
	"encoding/json"
	"net/http"
	"os"
)

func GET(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"language": "go", "pid": os.Getpid()})
}
