package route

import "net/http"

const MaxDuration rune = 30

func GET(w http.ResponseWriter, r *http.Request) {
	w.Write([]byte("typed rune"))
}
