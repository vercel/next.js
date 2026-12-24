package contracts

import (
	"strings"
	"testing"
)

const validTable = `{"contract":{"version":"` + TableVersion + `"},"basePath":"","compress":false,"maxHeaderBytes":1,
"nodeExact":[],"nodePrefixes":[],"nodeRequestHeaders":[],"goExact":{"/x":"id"},
"dynamic":[{"path":["x",{"param":"x"},{"rest":"tail","min":0}]}],
"files":[],"direct":{"stripRequestHeaderPrefixes":[],"stripRequestHeaders":[]}}`

func TestReadTable(t *testing.T) {
	const disabled = `{"contract":{"version":"` + TableVersion + `"},"reason":"proxy"}`
	for _, data := range []string{validTable, disabled, strings.Replace(validTable, `"min":0`, `"min":1`, 1)} {
		if _, err := ReadTable([]byte(data)); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range []struct{ name, from, to string }{
		{"missing version", `"version"`, `"rev"`},
		{"wrong type", "false", `"false"`},
		{"invalid limit", `"maxHeaderBytes":1`, `"maxHeaderBytes":0`},
		{"fractional limit", `"maxHeaderBytes":1`, `"maxHeaderBytes":1.5`},
		{"empty route", `"id"`, `""`},
		{"missing segment minimum", `,"min":0`, ""},
		{"invalid segment minimum", `"min":0`, `"min":2`},
		{"mixed segment", `"param":"x"`, `"param":"x","rest":"y","min":0`},
		{"empty literal", `["x",`, `["",`},
		{"early catch-all", `"min":0}`, `"min":0},"later"`},
	} {
		t.Run(c.name, func(t *testing.T) {
			data := strings.Replace(validTable, c.from, c.to, 1)
			if _, err := ReadTable([]byte(data)); err == nil {
				t.Fatal("accepted invalid table")
			}
		})
	}
	if _, err := ReadTable([]byte(strings.Replace(disabled, "proxy", "", 1))); err == nil {
		t.Fatal("accepted empty reason")
	}
}

func TestReportVersionBeforeReadingChangedFields(t *testing.T) {
	_, err := ReadTable([]byte(`{"contract":{"version":"other"},"buildId":"added"}`))
	if err == nil || !strings.Contains(err.Error(), "version") || !strings.Contains(err.Error(), "other") {
		t.Fatalf("got %v, want a version error", err)
	}
}
