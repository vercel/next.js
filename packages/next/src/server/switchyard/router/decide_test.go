package router

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/contracts"
)

type caseFile struct {
	Tables map[string]*contracts.Table `json:"tables"`
	Cases  []struct {
		Table      string              `json:"table"`
		Method     string              `json:"method"`
		RequestURI string              `json:"target"`
		Proto      string              `json:"proto"`
		Header     map[string][]string `json:"header"`
		File       string              `json:"file"`
		Route      string              `json:"route"`
		Node       string              `json:"node"`
	} `json:"cases"`
}

// TestDecideCases runs testdata/decide.json, the cases other hosts can share.
func TestDecideCases(t *testing.T) {
	data, err := os.ReadFile("testdata/decide.json")
	if err != nil {
		t.Fatal(err)
	}
	var file caseFile
	if err := json.Unmarshal(data, &file); err != nil {
		t.Fatal(err)
	}
	tables := map[string]*Table{}
	for name, raw := range file.Tables {
		tables[name] = Load(raw)
	}
	for _, c := range file.Cases {
		if c.File == "" && (c.Route == "") == (c.Node == "") {
			t.Fatalf("case %s %s: set exactly one of route and node", c.Table, c.RequestURI)
		}
		r := Request{Method: c.Method, RequestURI: c.RequestURI, Proto: c.Proto, Header: c.Header}
		if r.Method == "" {
			r.Method = "GET"
		}
		if r.Proto == "" {
			r.Proto = "HTTP/1.1"
		}
		// "@N" stands for a value N bytes long.
		for name, values := range r.Header {
			for i, v := range values {
				if n, ok := strings.CutPrefix(v, "@"); ok {
					var size int
					json.Unmarshal([]byte(n), &size)
					values[i] = strings.Repeat("x", size)
				}
			}
			r.Header[name] = values
		}
		got := tables[c.Table].Decide(r)
		want := Decision{Target: NodeServer, Why: c.Node}
		if c.Route != "" {
			want = Decision{Target: GoWorker, Route: c.Route}
		}
		if c.File != "" {
			if got.Target != File || got.Asset.Name != c.File || got.Folder == nil {
				t.Errorf("%s: got %+v, want file %s", c.RequestURI, got, c.File)
			}
			continue
		}
		if got != want {
			t.Errorf("%s %s %s: got %+v, want %+v", c.Table, r.Method, c.RequestURI, got, want)
		}
	}
}

func TestLoadReadsAnAppWithoutDirectRoutes(t *testing.T) {
	table := Load(&contracts.Table{Reason: "proxy"})
	if table.reason != "proxy" {
		t.Errorf("reason %q, want proxy", table.reason)
	}
}

func TestHostCountsTowardTheHeaderLimit(t *testing.T) {
	table := Load(&contracts.Table{MaxHeaderBytes: 16384, GoExact: map[string]string{"/api/echo": "/api/echo/route"}})
	r := Request{Method: "GET", RequestURI: "/api/echo", Proto: "HTTP/1.1", Host: strings.Repeat("h", 4000), Header: map[string][]string{"X-Large": {strings.Repeat("x", 12500)}}}
	if got := table.Decide(r); got.Why != "headers near Node's size limit" {
		t.Errorf("large Host went direct: %+v", got)
	}
}

func TestRequestsWithMoreHeaderLinesThanNodeHandlesGoToNode(t *testing.T) {
	table := Load(&contracts.Table{MaxHeaderBytes: 1000000, GoExact: map[string]string{"/api/echo": "/api/echo/route"}})
	header := func(n int) map[string][]string {
		h := map[string][]string{}
		for i := 0; i < n; i++ {
			h[fmt.Sprintf("X-%d", i)] = []string{""}
		}
		return h
	}
	for _, c := range []struct {
		names   int
		chunked bool
		route   string
	}{{999, false, "/api/echo/route"}, {1000, false, ""}, {999, true, ""}} {
		got := table.Decide(Request{Method: "GET", RequestURI: "/api/echo", Proto: "HTTP/1.1", Host: "x", Header: header(c.names), Chunked: c.chunked})
		if got.Route != c.route {
			t.Errorf("%d headers plus Host, chunked %v: got %+v", c.names, c.chunked, got)
		}
	}
}
