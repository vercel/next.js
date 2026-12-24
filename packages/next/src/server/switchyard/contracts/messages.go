package contracts

import (
	"encoding/json"
	"fmt"
)

// Message is one line Node writes to Switchyard's stdin
// (packages/next/src/server/switchyard/bootstrap/start.ts), a JSON object
// whose event says which message it is:
//
//	{"event":"table","table":{...}}   *Table, once the router has loaded
//	{"event":"worker",...}            WorkerReady
//	{"event":"gone",...}              WorkerGone
//
//sumtype:decl
type Message interface{ message() }

func (*Table) message()      {}
func (WorkerReady) message() {}
func (WorkerGone) message()  {}

// ReadMessage reads one line. The code that uses a message relies on what is
// checked here. The worker messages need no check of their own: the version in
// the table covers their fields too, and Node sends the table first.
func ReadMessage(line []byte) (Message, error) {
	var head struct {
		Event string          `json:"event"`
		Table json.RawMessage `json:"table"`
	}
	if err := json.Unmarshal(line, &head); err != nil {
		return nil, err
	}
	switch head.Event {
	case "table":
		table, err := ReadTable(head.Table)
		if err != nil {
			return nil, fmt.Errorf("route table: %w; sending every request to Node", err)
		}
		return table, nil
	case WorkerReadyEvent:
		var ready WorkerReady
		err := json.Unmarshal(line, &ready)
		return ready, err
	case WorkerGoneEvent:
		var gone WorkerGone
		err := json.Unmarshal(line, &gone)
		return gone, err
	}
	return nil, fmt.Errorf("unknown event %q", head.Event)
}
