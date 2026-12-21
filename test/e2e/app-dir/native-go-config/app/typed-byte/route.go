package route

import "net/http"

const MaxDuration byte = 30

func GET(w http.ResponseWriter, r *http.Request) {
	w.Write([]byte("typed byte"))
}
