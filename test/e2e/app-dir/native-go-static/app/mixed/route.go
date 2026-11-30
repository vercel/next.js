package mixed

import (
	"io"
	"net/http"
	"os"
)

const Dynamic = "force-static"

func GET(w http.ResponseWriter, _ *http.Request) {
	io.WriteString(w, os.Getenv("RELEASE_VERSION"))
}

func OPTIONS(w http.ResponseWriter, _ *http.Request) {
	w.WriteHeader(http.StatusAccepted)
}
