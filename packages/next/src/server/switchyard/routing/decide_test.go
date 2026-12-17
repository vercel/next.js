package routing

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
)

type caseFile struct {
	Tables map[string]json.RawMessage `json:"tables"`
	Cases  []struct {
		Table         string              `json:"table"`
		Method        string              `json:"method"`
		Target        string              `json:"target"`
		Proto         string              `json:"proto"`
		Header        map[string][]string `json:"header"`
		ContentLength int64               `json:"contentLength"`
		Route         string              `json:"route"`
		Node          string              `json:"node"`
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
		table, err := Load(raw)
		if err != nil {
			t.Fatalf("table %s: %v", name, err)
		}
		tables[name] = table
	}
	for _, c := range file.Cases {
		if (c.Route == "") == (c.Node == "") {
			t.Fatalf("case %s %s: set exactly one of route and node", c.Table, c.Target)
		}
		r := Request{Method: c.Method, Target: c.Target, Proto: c.Proto, Header: c.Header, ContentLength: c.ContentLength}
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
		want := Decision{Route: c.Route, Why: c.Node}
		if got != want {
			t.Errorf("%s %s %s: got %+v, want %+v", c.Table, r.Method, c.Target, got, want)
		}
	}
}

func TestLoadRejectsUnknownVersionsAndPatterns(t *testing.T) {
	for _, table := range []string{
		`{"contract":{"version":2},"maxHeaderBytes":1}`,
		`{"contract":{"version":1},"maxHeaderBytes":1,"goExact":{"/api/echo":""}}`,
		`{"contract":{"version":1}}`,
		`{"contract":{"version":1},"maxHeaderBytes":1,"dynamic":[{"path":[{"rest":"a","min":1},"x"]}]}`,
		`{"contract":{"version":1},"maxHeaderBytes":1,"dynamic":[{"path":[{"param":"id","suffix":".json"}]}]}`,
		`{"contract":{"version":1},"maxHeaderBytes":1,"dynamic":[{"path":[""]}]}`,
	} {
		if _, err := Load([]byte(table)); err == nil {
			t.Errorf("Load(%s) succeeded", table)
		}
	}
}

func TestLoadReadsAnAppWithoutDirectRoutes(t *testing.T) {
	table, err := Load([]byte(`{"contract":{"version":1},"reason":"proxy"}`))
	if err != nil {
		t.Fatal(err)
	}
	if table.reason != "proxy" {
		t.Errorf("reason %q, want proxy", table.reason)
	}
}

func TestHostCountsTowardTheHeaderLimit(t *testing.T) {
	table, err := Load([]byte(`{"contract":{"version":1},"maxHeaderBytes":16384,"goExact":{"/api/echo":"/api/echo/route"}}`))
	if err != nil {
		t.Fatal(err)
	}
	r := Request{Method: "GET", Target: "/api/echo", Proto: "HTTP/1.1", Host: strings.Repeat("h", 4000), Header: map[string][]string{"X-Large": {strings.Repeat("x", 12500)}}}
	if got := table.Decide(r); got.Why != "headers near Node's size limit" {
		t.Errorf("large Host went direct: %+v", got)
	}
}

func TestRequestsWithMoreHeaderLinesThanNodeHandlesGoToNode(t *testing.T) {
	table, err := Load([]byte(`{"contract":{"version":1},"maxHeaderBytes":1000000,"goExact":{"/api/echo":"/api/echo/route"}}`))
	if err != nil {
		t.Fatal(err)
	}
	header := func(n int) map[string][]string {
		h := map[string][]string{}
		for i := 0; i < n; i++ {
			h[fmt.Sprintf("X-%d", i)] = []string{""}
		}
		return h
	}
	for _, c := range []struct {
		names int
		route string
	}{{999, "/api/echo/route"}, {1000, ""}} {
		got := table.Decide(Request{Method: "GET", Target: "/api/echo", Proto: "HTTP/1.1", Host: "x", Header: header(c.names)})
		if got.Route != c.route {
			t.Errorf("%d headers plus Host: got %+v", c.names, got)
		}
	}
}

func TestDynamicCrossPrefixPrecedence(t *testing.T) {
	tests := []struct {
		name  string
		table string
		cases []struct {
			target string
			want   Decision
		}
	}{
		{
			name: "shorter Go wildcard before more specific Go and Node routes",
			table: `{
				"contract":{"version":1},
				"maxHeaderBytes":16384,
				"goExact":{"/api/products/exact":"/api/products/exact/route"},
				"nodeExact":["/api/orders/exact"],
				"dynamic":[
					{"path":["api",{"rest":"all","min":1}],"go":"/api/[...all]/route"},
					{"path":["api","products",{"param":"id"}],"go":"/api/products/[id]/route"},
					{"path":["api","orders",{"param":"id"}]}
				]
			}`,
			cases: []struct {
				target string
				want   Decision
			}{
				{target: "/api/products/42", want: Decision{Route: "/api/[...all]/route"}},
				{target: "/api/orders/42", want: Decision{Route: "/api/[...all]/route"}},
				{target: "/api/products/exact", want: Decision{Route: "/api/products/exact/route"}},
				{target: "/api/orders/exact", want: Decision{Why: "exact Node route"}},
				{target: "/api", want: Decision{Why: "no route"}},
			},
		},
		{
			name: "shorter Node wildcard before more specific Go route",
			table: `{
				"contract":{"version":1},
				"maxHeaderBytes":16384,
				"dynamic":[
					{"path":["api",{"param":"section"},{"param":"id"}]},
					{"path":["api","products",{"param":"id"}],"go":"/api/products/[id]/route"},
					{"path":["api","orders",{"param":"id"}],"go":"/api/orders/[id]/route"},
					{"path":["api","products",{"rest":"rest","min":1}],"go":"/api/products/[...rest]/route"}
				]
			}`,
			cases: []struct {
				target string
				want   Decision
			}{
				{target: "/api/products/42", want: Decision{Why: "dynamic Node route"}},
				{target: "/api/orders/42", want: Decision{Why: "dynamic Node route"}},
				{target: "/api/products/42/details", want: Decision{Route: "/api/products/[...rest]/route"}},
				{target: "/api/other/42/details", want: Decision{Why: "no route"}},
			},
		},
		{
			name: "param-leading and root catch-all routes before literal-prefix routes",
			table: `{
				"contract":{"version":1},
				"maxHeaderBytes":16384,
				"dynamic":[
					{"path":[{"param":"tenant"},"products",{"param":"id"}]},
					{"path":["api","products",{"param":"id"}],"go":"/api/products/[id]/route"},
					{"path":[{"rest":"all","min":0}],"go":"/[[...all]]/route"},
					{"path":["api","orders",{"param":"id"}],"go":"/api/orders/[id]/route"}
				]
			}`,
			cases: []struct {
				target string
				want   Decision
			}{
				{target: "/api/products/42", want: Decision{Why: "dynamic Node route"}},
				{target: "/acme/products/42", want: Decision{Why: "dynamic Node route"}},
				{target: "/api/orders/42", want: Decision{Route: "/[[...all]]/route"}},
				{target: "/", want: Decision{Route: "/[[...all]]/route"}},
			},
		},
		{
			name: "shared multi-segment prefix distinguishes siblings and mid-path wildcards",
			table: `{
				"contract":{"version":1},
				"maxHeaderBytes":16384,
				"dynamic":[
					{"path":["api","v1","products",{"param":"id"}],"go":"/api/v1/products/[id]/route"},
					{"path":["api",{"param":"ver"},"orders",{"param":"id"}],"go":"/api/[ver]/orders/[id]/route"},
					{"path":["api","v1","orders",{"param":"id"}],"go":"/api/v1/orders/[id]/route"},
					{"path":["api","v2","products",{"param":"id"}],"go":"/api/v2/products/[id]/route"}
				]
			}`,
			cases: []struct {
				target string
				want   Decision
			}{
				{target: "/api/v1/products/7", want: Decision{Route: "/api/v1/products/[id]/route"}},
				{target: "/api/v2/products/7", want: Decision{Route: "/api/v2/products/[id]/route"}},
				{target: "/api/v1/orders/7", want: Decision{Route: "/api/[ver]/orders/[id]/route"}},
				{target: "/api/v2/orders/7", want: Decision{Route: "/api/[ver]/orders/[id]/route"}},
				{target: "/api/v3/products/7", want: Decision{Why: "no route"}},
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			table, err := Load([]byte(tc.table))
			if err != nil {
				t.Fatal(err)
			}
			for _, c := range tc.cases {
				got := table.Decide(Request{
					Method: "GET",
					Target: c.target,
					Proto:  "HTTP/1.1",
					Host:   "example.com",
				})
				if got != c.want {
					t.Errorf("Decide(%q): got %+v, want %+v", c.target, got, c.want)
				}
			}
		})
	}
}

func TestDynamicIndexMatchesLinearReference(t *testing.T) {
	type rawRoute struct {
		path  []entry
		raw   string
		route string
	}
	routes := []rawRoute{
		{
			path:  []entry{{kind: literal, text: "api"}, {kind: literal, text: "products"}, {kind: param}},
			raw:   `{"path":["api","products",{"param":"id"}],"go":"/api/products/[id]/route"}`,
			route: "/api/products/[id]/route",
		},
		{
			path:  []entry{{kind: literal, text: "api"}, {kind: rest}},
			raw:   `{"path":["api",{"rest":"all","min":1}]}`,
			route: "",
		},
		{
			path:  []entry{{kind: literal, text: "api"}, {kind: literal, text: "orders"}, {kind: param}},
			raw:   `{"path":["api","orders",{"param":"id"}],"go":"/api/orders/[id]/route"}`,
			route: "/api/orders/[id]/route",
		},
		{
			path:  []entry{{kind: param}, {kind: literal, text: "orders"}, {kind: param}},
			raw:   `{"path":[{"param":"ns"},"orders",{"param":"id"}],"go":"/[ns]/orders/[id]/route"}`,
			route: "/[ns]/orders/[id]/route",
		},
		{
			path:  []entry{{kind: literal, text: "api"}, {kind: optionalRest}},
			raw:   `{"path":["api",{"rest":"opt","min":0}],"go":"/api/[[...opt]]/route"}`,
			route: "/api/[[...opt]]/route",
		},
		{
			path:  []entry{{kind: optionalRest}},
			raw:   `{"path":[{"rest":"root","min":0}],"go":"/[[...root]]/route"}`,
			route: "/[[...root]]/route",
		},
		{
			path:  []entry{{kind: literal, text: "api"}, {kind: literal, text: "literal-only"}},
			raw:   `{"path":["api","literal-only"],"go":"/api/literal-only/route"}`,
			route: "/api/literal-only/route",
		},
		{
			path:  nil,
			raw:   `{"path":[],"go":"/empty-dynamic/route"}`,
			route: "/empty-dynamic/route",
		},
	}

	linearMatch := func(pattern []entry, segments []string) bool {
		for i, e := range pattern {
			switch e.kind {
			case rest:
				return len(segments) > i
			case optionalRest:
				return true
			}
			if i >= len(segments) {
				return false
			}
			if e.kind == literal && segments[i] != e.text {
				return false
			}
		}
		return len(pattern) == len(segments)
	}

	targets := []string{
		"/",
		"/api",
		"/api/products",
		"/api/products/1",
		"/api/products/1/extra",
		"/api/orders",
		"/api/orders/1",
		"/api/orders/1/extra",
		"/api/literal-only",
		"/api/literal-only/extra",
		"/other/orders/1",
		"/other",
		"/a/b/c",
	}

	// Test multiple orderings (rotations + reverse) so every route gets to appear
	// before and after every other route.
	orderings := make([][]rawRoute, 0, len(routes)+1)
	for shift := range routes {
		ord := make([]rawRoute, len(routes))
		for i := range routes {
			ord[i] = routes[(i+shift)%len(routes)]
		}
		orderings = append(orderings, ord)
	}
	rev := make([]rawRoute, len(routes))
	for i := range routes {
		rev[i] = routes[len(routes)-1-i]
	}
	orderings = append(orderings, rev)

	for idx, ord := range orderings {
		var sb strings.Builder
		sb.WriteString(`{"contract":{"version":1},"maxHeaderBytes":16384,"dynamic":[`)
		for i, r := range ord {
			if i > 0 {
				sb.WriteByte(',')
			}
			sb.WriteString(r.raw)
		}
		sb.WriteString(`]}`)
		table, err := Load([]byte(sb.String()))
		if err != nil {
			t.Fatalf("ordering %d: %v", idx, err)
		}
		for _, target := range targets {
			var segs []string
			if target != "/" {
				segs = strings.Split(target[1:], "/")
			}
			want := Decision{Why: "no route"}
			for _, r := range ord {
				if linearMatch(r.path, segs) {
					if r.route == "" {
						want = Decision{Why: "dynamic Node route"}
					} else {
						want = Decision{Route: r.route}
					}
					break
				}
			}
			got := table.Decide(Request{
				Method: "GET",
				Target: target,
				Proto:  "HTTP/1.1",
				Host:   "example.com",
			})
			if got != want {
				t.Errorf("ordering %d target %q: got %+v, want %+v", idx, target, got, want)
			}
		}
	}
}

func buildDynamicBenchmarkTable(b *testing.B, count int) *Table {
	b.Helper()
	var sb strings.Builder
	sb.Grow(count * 96)
	sb.WriteString(`{"contract":{"version":1},"maxHeaderBytes":16384,"nodePrefixes":["/_next/"],"nodeRequestHeaders":["rsc"],"nodeExact":["/"],"goExact":{"/api/health":"/api/health/route"},"dynamic":[`)
	for i := 0; i < count; i++ {
		if i > 0 {
			sb.WriteByte(',')
		}
		fmt.Fprintf(&sb, `{"path":["api","resource-%d",{"param":"id"}],"go":"/api/resource-%d/[id]/route"}`, i, i)
	}
	sb.WriteString(`]}`)
	table, err := Load([]byte(sb.String()))
	if err != nil {
		b.Fatal(err)
	}
	return table
}

func BenchmarkDecideDynamicRoutes(b *testing.B) {
	for _, count := range []int{10, 1000, 10000} {
		table := buildDynamicBenchmarkTable(b, count)
		cases := []struct {
			name   string
			target string
			want   Decision
		}{
			{
				name:   "ExactHit",
				target: "/api/health",
				want:   Decision{Route: "/api/health/route"},
			},
			{
				name:   "DynamicFirstHit",
				target: "/api/resource-0/42",
				want:   Decision{Route: "/api/resource-0/[id]/route"},
			},
			{
				name:   "DynamicLastHit",
				target: fmt.Sprintf("/api/resource-%d/42", count-1),
				want:   Decision{Route: fmt.Sprintf("/api/resource-%d/[id]/route", count-1)},
			},
			{
				name:   "Miss",
				target: "/api/missing/42",
				want:   Decision{Why: "no route"},
			},
		}
		b.Run(fmt.Sprintf("routes=%d", count), func(b *testing.B) {
			for _, tc := range cases {
				req := Request{
					Method: "GET",
					Target: tc.target,
					Proto:  "HTTP/1.1",
					Host:   "example.com",
				}
				if got := table.Decide(req); got != tc.want {
					b.Fatalf("%s: got %+v, want %+v", tc.name, got, tc.want)
				}
				b.Run(tc.name, func(b *testing.B) {
					b.ReportAllocs()
					for b.Loop() {
						_ = table.Decide(req)
					}
				})
			}
		})
	}
}
