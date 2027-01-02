// Code generated from table.json by generate.cjs. DO NOT EDIT.
package contracts

const TableVersion = "d4a9eacd1758412062bca8f76168d0db783694989df717f68ad6ed1f5803016f"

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
