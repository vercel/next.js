package runtime

import (
	"io"
	"net/http"
	"os"
)

func init() {
	if os.Getenv("RELEASE_VERSION") == "build-version" {
		panic("the dynamic Go package must not run at build time")
	}
}

func GET(w http.ResponseWriter, _ *http.Request) {
	io.WriteString(w, os.Getenv("RELEASE_VERSION"))
}
