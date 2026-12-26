// Code generated from table.json by generate.cjs. DO NOT EDIT.
package contracts

const TableVersion = "17001d4fcff5ae7eea6ad5b9b2f108ada01aef136f8303916184f8d0057ccab4"

type Table struct {
	Reason             string            `json:"reason"`
	BasePath           string            `json:"basePath"`
	MaxHeaderBytes     int               `json:"maxHeaderBytes"`
	Compress           bool              `json:"compress"`
	NodePrefixes       []string          `json:"nodePrefixes"`
	NodeRequestHeaders []string          `json:"nodeRequestHeaders"`
	NodeExact          []string          `json:"nodeExact"`
	GoExact            map[string]string `json:"goExact"`
	Dynamic            []Route           `json:"dynamic"`
	Direct             Direct            `json:"direct"`
}

type Direct struct {
	StripRequestHeaders        []string `json:"stripRequestHeaders"`
	StripRequestHeaderPrefixes []string `json:"stripRequestHeaderPrefixes"`
}

type Route struct {
	Path []Segment `json:"path"`
	Go   string    `json:"go"`
}
