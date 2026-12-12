package route

import "net/http"

const MaxDuration uintptr = 30

func GET(w http.ResponseWriter, r *http.Request) {
	w.Write([]byte("typed uintptr"))
}
