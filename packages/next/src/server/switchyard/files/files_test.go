package files

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/vercel/next.js/packages/next/src/server/switchyard/contracts"
)

func TestServe(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "item"), []byte("hello"), 0600); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "outside")
	if err := os.WriteFile(outside, []byte("hello"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		method, name, body string
		served             bool
		etag, vary         string
	}{
		{"GET", "item", "hello", true, `W/"5-1"`, "Accept-Encoding"},
		{"HEAD", "item", "", true, `W/"5-1"`, "Accept-Encoding"},
		{"GET", "item", "hello", true, "", ""},
		{"GET", ".", "", false, "", ""},
		{"GET", "gone", "", false, "", ""},
		{"GET", "link", "", false, "", ""},
	} {
		t.Run(tc.method+"/"+tc.name, func(t *testing.T) {
			folder := &contracts.Folder{Root: root, CacheControl: "public, max-age=0"}
			asset := contracts.Asset{
				Name: tc.name, ContentType: "text/plain", LastModified: "Thu, 24 Dec 2026 12:00:00 GMT",
				Etag: tc.etag, Compressible: tc.vary != "",
			}
			w := httptest.NewRecorder()
			if got := Serve(w, httptest.NewRequest(tc.method, "/ignored", nil), folder, asset); got != tc.served || w.Body.String() != tc.body {
				t.Fatalf("served=%t body=%q", got, w.Body)
			}
			if !tc.served {
				if len(w.Header()) != 0 {
					t.Fatalf("left headers on decline: %v", w.Header())
				}
				return
			}
			for key, want := range map[string]string{"Cache-Control": folder.CacheControl, "Content-Type": asset.ContentType, "Content-Length": "5", "Accept-Ranges": "bytes", "Last-Modified": asset.LastModified, "Etag": tc.etag, "Vary": tc.vary} {
				got, sent := w.Header()[key]
				if sent != (want != "") || sent && got[0] != want {
					t.Errorf("%s=%q want %q", key, got, want)
				}
			}
		})
	}
}

type truncateWriter struct {
	*httptest.ResponseRecorder
	file string
}

func (w truncateWriter) Write(b []byte) (int, error) {
	if err := os.Truncate(w.file, 0); err != nil {
		panic(err)
	}
	return w.ResponseRecorder.Write(b)
}

func TestShortFileAbortsTheResponse(t *testing.T) {
	root := t.TempDir()
	p := filepath.Join(root, "item")
	if err := os.WriteFile(p, make([]byte, 1024*1024), 0600); err != nil {
		t.Fatal(err)
	}
	w := truncateWriter{httptest.NewRecorder(), p}
	defer func() {
		if got, ok := recover().(error); !ok || !errors.Is(got, http.ErrAbortHandler) {
			t.Fatalf("panic=%v, want ErrAbortHandler", got)
		}
	}()
	Serve(w, httptest.NewRequest("GET", "/item", nil), &contracts.Folder{Root: root}, contracts.Asset{Name: "item"})
}
