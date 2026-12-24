// Package files answers requests with files on disk.
package files

import (
	"io"
	"net/http"
	"os"
	"strconv"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/contracts"
)

// Serve sends the file, or returns false before writing anything if Node needs
// to answer, for example because the file is gone.
func Serve(w http.ResponseWriter, r *http.Request, folder *contracts.Folder, asset contracts.Asset) bool {
	// The table has no links. OpenInRoot also refuses one that took a file's
	// place later and leads out of the folder.
	file, err := os.OpenInRoot(folder.Root, asset.Name)
	if err != nil {
		return false
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return false
	}

	h := w.Header()
	h.Set("Content-Type", asset.ContentType)
	h.Set("Content-Length", strconv.FormatInt(info.Size(), 10))
	h.Set("Accept-Ranges", "bytes")
	h.Set("Cache-Control", folder.CacheControl)
	if asset.Compressible {
		h.Set("Vary", "Accept-Encoding")
	}
	h.Set("Last-Modified", asset.LastModified)
	if asset.Etag != "" {
		h.Set("ETag", asset.Etag)
	}
	if r.Method != "HEAD" {
		if _, err := io.CopyN(w, file, info.Size()); err != nil {
			// A file truncated during the copy must not look like a complete response.
			panic(http.ErrAbortHandler)
		}
	}
	return true
}
