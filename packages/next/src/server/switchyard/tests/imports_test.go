package tests

import (
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// mayImport says which of Switchyard's folders each folder may import, so
// that a system only knows the ones it uses. bootstrap puts the systems
// together and may import all of them.
var mayImport = map[string][]string{
	"contracts":         {},
	"router":            {"contracts"},
	"httpserver":        {},
	"dispatch":          {"router", "contracts"},
	"services":          {},
	"services/node":     {"httpserver", "services"},
	"files":             {"contracts"},
	"services/goworker": {"contracts", "httpserver", "services"},
}

func TestFoldersImportOnlyWhatTheyMay(t *testing.T) {
	const module = "github.com/vercel/next.js/packages/next/src/server/switchyard/"
	seen := map[string]bool{}
	err := filepath.WalkDir("..", func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return err
		}
		relative, err := filepath.Rel("..", filepath.Dir(path))
		if err != nil {
			return err
		}
		folder := filepath.ToSlash(relative)
		if folder == "bootstrap" {
			return nil
		}
		seen[folder] = true
		allowed, ok := mayImport[folder]
		if !ok {
			t.Errorf("%s isn't in mayImport", folder)
			return nil
		}
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, parser.ImportsOnly)
		if err != nil {
			return err
		}
		for _, spec := range file.Imports {
			imported, err := strconv.Unquote(spec.Path.Value)
			if err != nil {
				return err
			}
			if name, ours := strings.CutPrefix(imported, module); ours && !slices.Contains(allowed, name) {
				t.Errorf("%s imports %s", filepath.ToSlash(path), name)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for folder := range mayImport {
		if !seen[folder] {
			t.Errorf("%s is in mayImport but has no Go files", folder)
		}
	}
}
