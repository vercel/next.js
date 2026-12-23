package route

import (
	"net/http"
	"strings"
)

func GET(w http.ResponseWriter, r *http.Request) {
	w.Write([]byte(strings.Join(r.URL.Query()["resource"], ",")))
}
