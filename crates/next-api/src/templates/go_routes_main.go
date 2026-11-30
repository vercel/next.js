package main

import (
	"net/http"
	// __NEXT_GO_ROUTE_IMPORTS__
)

func main() {
	routes := map[string]http.HandlerFunc{
		// __NEXT_GO_ROUTES__
	}
	nextGoServeWorker(routes, __NEXT_GO_STATIC__)
}
