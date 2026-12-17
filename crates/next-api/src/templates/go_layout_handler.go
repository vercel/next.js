package __NEXT_GO_PACKAGE__

import (
	"net/http"

	nextlayout "nextjs.org/go/layout"
)

// NextInternalGoLayoutHandler is called by the entrypoint that Next.js
// generates. It is not part of the layout API: the `nextjs.org/go/layout`
// SDK owns request decoding, params/search propagation, and the JSON node
// tree returned to the Node.js renderer.
func NextInternalGoLayoutHandler() http.Handler {
	return nextlayout.Handler(Layout)
}
