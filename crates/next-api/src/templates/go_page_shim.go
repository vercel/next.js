// Package shim re-exports a page package for the entrypoint that
// Next.js generates. Go's internal visibility rules prevent that entrypoint
// from importing the page package directly. It is not part of the page API.
package shim

import (
	"net/http"

	next "__NEXT_GO_ROUTE_IMPORT__"
)

func NextInternalGoPageHandler() http.Handler {
	return next.NextInternalGoPageHandler()
}
