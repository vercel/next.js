package __NEXT_GO_PACKAGE__

import (
	"net/http"

	nextpage "nextjs.org/go/page"
)

// NextInternalGoPageHandler is called by the entrypoint that Next.js
// generates. It is not part of the page API: the `nextjs.org/go/page`
// SDK owns request decoding, params/search propagation, and the JSON node
// tree returned to the Node.js renderer.
func NextInternalGoPageHandler() http.Handler {
	return nextpage.Handler(Page)
}
