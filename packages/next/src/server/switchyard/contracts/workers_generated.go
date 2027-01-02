// Code generated from workers.json by generate.cjs. DO NOT EDIT.
package contracts

// WorkerReady says that a route.go worker takes requests for a page.
type WorkerReady struct {
	Page    string `json:"page"`
	Address string `json:"address"`
	// Says which worker a later WorkerGone is about.
	Token string `json:"token"`
	// What Switchyard sets on each request to the worker.
	Headers map[string]string `json:"headers"`
}

const WorkerReadyEvent = "worker"

// WorkerGone says that a worker takes no new requests, for any page.
type WorkerGone struct {
	Address string `json:"address"`
	// Says which worker: a new one can get an old one's address.
	Token string `json:"token"`
}

const WorkerGoneEvent = "gone"
