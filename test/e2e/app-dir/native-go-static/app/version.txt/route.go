package version

import (
	"fmt"
	"net/http"
	"os"
)

const Dynamic = "force-static"

func init() {
	if os.Getenv("RELEASE_VERSION") == "runtime-version" {
		panic("the static Go package must not run at request time")
	}
}

func GET(w http.ResponseWriter, r *http.Request) {
	if len(r.Header) != 0 {
		panic("a prerender request must not contain headers")
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("X-Release-Path", r.URL.Path)
	w.WriteHeader(http.StatusCreated)
	fmt.Fprintf(w, "%s|%s|%s|%s", os.Getenv("RELEASE_VERSION"), r.URL.RawQuery, r.Header.Get("Accept-Language"), r.Header.Get("Cookie"))
}

func HEAD(w http.ResponseWriter, _ *http.Request) {
	w.WriteHeader(http.StatusAccepted)
}
