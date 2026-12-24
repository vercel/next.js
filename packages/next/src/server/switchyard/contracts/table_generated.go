// Code generated from table.json by generate.cjs. DO NOT EDIT.
package contracts

const TableVersion = "b764060fca7ed048fc42c15ccbbe23355617198e2b7096af0188f1183173885f"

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
	Files              []Folder          `json:"files"`
}

type Direct struct {
	StripRequestHeaders        []string `json:"stripRequestHeaders"`
	StripRequestHeaderPrefixes []string `json:"stripRequestHeaderPrefixes"`
}

type Route struct {
	Path []Segment `json:"path"`
	Go   string    `json:"go"`
}

type Folder struct {
	Root         string           `json:"root"`
	CacheControl string           `json:"cacheControl"`
	Entries      map[string]Asset `json:"entries"`
}

type Asset struct {
	Name         string `json:"name"`
	ContentType  string `json:"contentType"`
	LastModified string `json:"lastModified"`
	Etag         string `json:"etag"`
	Compressible bool   `json:"compressible"`
}
