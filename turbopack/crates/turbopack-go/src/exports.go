// Type-checks one Go package from source bytes (without loading imports) and lists
// exported functions with JSON-compatible signatures.
// GOPATH-mode defaults predate types.Alias; enable gotypesalias so aliases to external
// types don't look like local types.
//
//go:debug gotypesalias=1
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"go/ast"
	"go/build"
	"go/parser"
	"go/scanner"
	"go/token"
	"go/types"
	"io"
	"os"
	"path"
	"reflect"
	"sort"
	"strconv"
	"strings"
)

type position struct {
	File   string `json:"file"`
	Offset int    `json:"offset"`
	Line   int    `json:"line"`
	Column int    `json:"column"`
}

type parameter struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

type function struct {
	Name       string      `json:"name"`
	Parameters []parameter `json:"parameters"`
	Results    []string    `json:"results"`
	Async      bool        `json:"async"`
	Position   position    `json:"position"`
}

type problem struct {
	Function string   `json:"function,omitempty"`
	Message  string   `json:"message"`
	Position position `json:"position"`
}

type report struct {
	Package   string     `json:"package"`
	Functions []function `json:"functions"`
	Problems  []problem  `json:"problems"`
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run() error {
	goos := flag.String("goos", build.Default.GOOS, "")
	goarch := flag.String("goarch", build.Default.GOARCH, "")
	tags := flag.String("tags", "", "")
	flag.Parse()

	var sources map[string]string
	if err := json.NewDecoder(os.Stdin).Decode(&sources); err != nil {
		return err
	}
	ctxt := build.Default
	if *goos != "" {
		ctxt.GOOS = *goos
	}
	if *goarch != "" {
		ctxt.GOARCH = *goarch
	}
	ctxt.CgoEnabled = true
	ctxt.BuildTags = nil
	for _, tag := range strings.Split(*tags, ",") {
		if tag = strings.TrimSpace(tag); tag != "" {
			ctxt.BuildTags = append(ctxt.BuildTags, tag)
		}
	}
	return json.NewEncoder(os.Stdout).Encode(scan(sources, ctxt))
}

// matchesTarget applies GOOS/GOARCH/tags build constraints with cgo enabled;
// unreadable files are kept so their parse errors are reported.
func matchesTarget(ctxt build.Context, sources map[string]string, name string) bool {
	ctxt.JoinPath = path.Join
	ctxt.OpenFile = func(p string) (io.ReadCloser, error) {
		source, ok := sources[p]
		if !ok {
			return nil, os.ErrNotExist
		}
		return io.NopCloser(strings.NewReader(source)), nil
	}
	match, err := ctxt.MatchFile(path.Dir(name), path.Base(name))
	return match || err != nil
}

func scan(sources map[string]string, ctxt build.Context) report {
	names := make([]string, 0, len(sources))
	for name := range sources {
		if matchesTarget(ctxt, sources, name) {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	fset := token.NewFileSet()
	// Positions are physical, ignoring //line directives, so a problem always names one of
	// the scanned files.
	at := func(pos token.Pos) position {
		p := fset.PositionFor(pos, false)
		return position{p.Filename, p.Offset, p.Line, p.Column}
	}
	out := report{Functions: []function{}, Problems: []problem{}}
	files := []*ast.File{}
	for _, name := range names {
		file, err := parser.ParseFile(fset, name, sources[name], parser.SkipObjectResolution)
		if list, ok := err.(scanner.ErrorList); ok {
			for _, e := range list {
				out.Problems = append(out.Problems, problem{
					Message:  e.Msg,
					Position: physical(name, sources[name], e.Pos.Offset),
				})
			}
			continue
		} else if err != nil {
			out.Problems = append(out.Problems, problem{Message: err.Error(), Position: position{File: name, Line: 1, Column: 1}})
			continue
		}
		files = append(files, file)
	}
	if len(out.Problems) > 0 {
		return out
	}
	if len(files) == 0 {
		allNames := make([]string, 0, len(sources))
		for name := range sources {
			allNames = append(allNames, name)
		}
		sort.Strings(allNames)
		first := ""
		if len(allNames) > 0 {
			first = allNames[0]
		}
		out.Problems = append(out.Problems, problem{
			Message:  fmt.Sprintf("no Go source files match the target platform (%s/%s)", ctxt.GOOS, ctxt.GOARCH),
			Position: position{File: first, Line: 1, Column: 1},
		})
		return out
	}
	out.Package = files[0].Name.Name
	for _, file := range files[1:] {
		if file.Name.Name != out.Package {
			out.Problems = append(out.Problems, problem{
				Message:  fmt.Sprintf("found packages %s and %s in one directory", out.Package, file.Name.Name),
				Position: at(file.Name.Pos()),
			})
			return out
		}
	}
	if out.Package == "main" {
		out.Problems = append(out.Problems, problem{
			Message:  "an imported package can't be package main",
			Position: at(files[0].Name.Pos()),
		})
		return out
	}
	for _, file := range files {
		for _, spec := range file.Imports {
			if spec.Name != nil && spec.Name.Name == "." {
				out.Problems = append(out.Problems, problem{
					Message:  "dot imports aren't supported: the scanner can't tell which package a dot-imported type comes from",
					Position: at(spec.Pos()),
				})
			}
		}
	}
	if len(out.Problems) > 0 {
		return out
	}

	info := &types.Info{Defs: map[*ast.Ident]types.Object{}}
	config := types.Config{
		Importer:         emptyImporter{},
		IgnoreFuncBodies: true,
		FakeImportC:      true,
		// Type errors are the compiler's to report. Declarations that fail to check have
		// invalid types, which the checks below reject.
		Error: func(error) {},
	}
	pkg, _ := config.Check(out.Package, fset, files, info)
	qualifier := types.RelativeTo(pkg)
	c := checker{pkg, typeExprs(files)}

	exported := 0
	for _, file := range files {
		contexts := contextNames(file)
		for _, declaration := range file.Decls {
			decl, ok := declaration.(*ast.FuncDecl)
			if !ok || decl.Recv != nil || !decl.Name.IsExported() {
				continue
			}
			exported++
			name := decl.Name.Name
			fail := func(pos token.Pos, format string, args ...any) {
				out.Problems = append(out.Problems, problem{
					Function: name,
					Message:  fmt.Sprintf(format, args...),
					Position: at(pos),
				})
			}
			if decl.Type.TypeParams != nil {
				fail(decl.Name.Pos(), "generic functions aren't supported")
				continue
			}
			object, ok := info.Defs[decl.Name].(*types.Func)
			if !ok {
				fail(decl.Name.Pos(), "its signature couldn't be type-checked")
				continue
			}
			signature := object.Type().(*types.Signature)
			before := len(out.Problems)

			fields := expand(decl.Type.Params)
			parameters := []parameter{}
			async := false
			for i := 0; i < signature.Params().Len(); i++ {
				param := signature.Params().At(i)
				field := fields[i]
				label := "parameter " + param.Name()
				if param.Name() == "" || param.Name() == "_" {
					label = fmt.Sprintf("parameter %d", i+1)
				}
				if signature.Variadic() && i == signature.Params().Len()-1 {
					fail(field.Pos(), "%s: variadic parameters aren't supported", label)
					continue
				}
				if isContext(field.Type, contexts) {
					if i == 0 {
						async = true
					} else {
						fail(field.Pos(), "%s has type %s: only the first parameter can be a context.Context", label, types.ExprString(field.Type))
					}
					continue
				}
				if reason := c.unsupported(param.Type(), field.Type, map[*types.Named]bool{}); reason != "" {
					fail(field.Pos(), "%s has type %s: %s", label, typeString(field, param.Type(), qualifier), reason)
					continue
				}
				parameters = append(parameters, parameter{param.Name(), typeString(field, param.Type(), qualifier)})
			}

			results := []string{}
			resultFields := expand(decl.Type.Results)
			n := signature.Results().Len()
			if n > 2 {
				fail(resultFields[2].Pos(), "it returns %d results; it can return (), (T), (error) or (T, error)", n)
				n = 0
			}
			for i := 0; i < n; i++ {
				result := signature.Results().At(i).Type()
				field := resultFields[i]
				isError := types.Identical(result, errorType)
				switch {
				case isError && i == n-1:
					results = append(results, "error")
				case isError:
					fail(field.Pos(), "only its last result can be an error")
				case i == 1:
					fail(field.Pos(), "its second result has type %s; a second result must be an error", typeString(field, result, qualifier))
				default:
					if reason := c.unsupported(result, field.Type, map[*types.Named]bool{}); reason != "" {
						fail(field.Pos(), "its result has type %s: %s", typeString(field, result, qualifier), reason)
					} else {
						results = append(results, typeString(field, result, qualifier))
					}
				}
			}
			if len(out.Problems) == before {
				out.Functions = append(out.Functions, function{name, parameters, results, async, at(decl.Name.Pos())})
			}
		}
	}
	if exported == 0 {
		out.Problems = append(out.Problems, problem{
			Message:  fmt.Sprintf("package %s has no exported functions", out.Package),
			Position: at(files[0].Name.Pos()),
		})
	}
	sort.Slice(out.Functions, func(i, j int) bool { return out.Functions[i].Name < out.Functions[j].Name })
	return out
}

var errorType = types.Universe.Lookup("error").Type()

// contextNames returns local identifiers bound to "context" (since emptyImporter doesn't load it).
func contextNames(file *ast.File) map[string]bool {
	names := map[string]bool{}
	for _, spec := range file.Imports {
		if importPath, err := strconv.Unquote(spec.Path.Value); err != nil || importPath != "context" {
			continue
		}
		switch {
		case spec.Name == nil:
			names["context"] = true
		case spec.Name.Name != "." && spec.Name.Name != "_":
			names[spec.Name.Name] = true
		}
	}
	return names
}

func isContext(expr ast.Expr, contexts map[string]bool) bool {
	selector, ok := expr.(*ast.SelectorExpr)
	if !ok || selector.Sel.Name != "Context" {
		return false
	}
	name, ok := selector.X.(*ast.Ident)
	return ok && contexts[name.Name]
}

// emptyImporter resolves imports to empty packages so only local declarations are type-checked.
type emptyImporter struct{}

func (emptyImporter) Import(importPath string) (*types.Package, error) {
	name := path.Base(importPath)
	if len(name) > 1 && name[0] == 'v' && strings.Trim(name[1:], "0123456789") == "" {
		name = path.Base(path.Dir(importPath))
	}
	name = strings.TrimPrefix(name, "go-")
	name = strings.Map(func(r rune) rune {
		if r == '-' || r == '.' {
			return '_'
		}
		return r
	}, name)
	pkg := types.NewPackage(importPath, name)
	pkg.MarkComplete()
	return pkg, nil
}

// expand returns one AST field per parameter or result, so field i declares the ith one.
func expand(list *ast.FieldList) []*ast.Field {
	fields := []*ast.Field{}
	if list == nil {
		return fields
	}
	for _, field := range list.List {
		count := len(field.Names)
		if count == 0 {
			count = 1
		}
		for i := 0; i < count; i++ {
			fields = append(fields, field)
		}
	}
	return fields
}

func typeString(field *ast.Field, t types.Type, qualifier types.Qualifier) string {
	written := types.TypeString(t, qualifier)
	if strings.Contains(written, "invalid type") {
		return types.ExprString(field.Type)
	}
	return written
}

type checker struct {
	pkg   *types.Package
	exprs map[token.Pos]ast.Expr
}

func typeExprs(files []*ast.File) map[token.Pos]ast.Expr {
	exprs := map[token.Pos]ast.Expr{}
	for _, file := range files {
		ast.Inspect(file, func(node ast.Node) bool {
			switch n := node.(type) {
			case *ast.TypeSpec:
				exprs[n.Name.Pos()] = n.Type
			case *ast.StructType:
				for _, field := range n.Fields.List {
					for _, name := range field.Names {
						exprs[name.Pos()] = field.Type
					}
					if len(field.Names) == 0 {
						exprs[embeddedName(field.Type).Pos()] = field.Type
					}
				}
			}
			return true
		})
	}
	return exprs
}

// embeddedName returns the name an embedded field is declared at, as go/types records it.
func embeddedName(expr ast.Expr) ast.Expr {
	switch e := ast.Unparen(expr).(type) {
	case *ast.StarExpr:
		return embeddedName(e.X)
	case *ast.IndexExpr:
		return embeddedName(e.X)
	case *ast.IndexListExpr:
		return embeddedName(e.X)
	case *ast.SelectorExpr:
		return e.Sel
	}
	return expr
}

// physical computes line/column ignoring //line directives.
func physical(name string, source string, offset int) position {
	if offset < 0 || offset > len(source) {
		offset = len(source)
	}
	line := 1 + strings.Count(source[:offset], "\n")
	column := offset - strings.LastIndexByte(source[:offset], '\n')
	return position{name, offset, line, column}
}

// unresolved flags selector types (pkg.T) as unsupported external types and leaves other
// unresolved names to the Go compiler.
func unresolved(expr ast.Expr) string {
	selector := false
	if expr != nil {
		ast.Inspect(expr, func(node ast.Node) bool {
			if _, ok := node.(*ast.SelectorExpr); ok {
				selector = true
			}
			return !selector
		})
	}
	if selector {
		return "types from other packages aren't supported yet"
	}
	return ""
}

func (c checker) unsupported(t types.Type, expr ast.Expr, seen map[*types.Named]bool) string {
	for {
		alias, ok := t.(*types.Alias)
		if !ok {
			break
		}
		expr = c.exprs[alias.Obj().Pos()]
		t = alias.Rhs()
	}
	if named, ok := t.(*types.Named); ok {
		if types.Identical(named, errorType) {
			return "interfaces aren't supported"
		}
		if named.Obj().Pkg() != c.pkg {
			return "types from other packages aren't supported yet"
		}
		if seen[named] {
			return ""
		}
		seen[named] = true
		expr = c.exprs[named.Obj().Pos()]
	}
	switch u := t.Underlying().(type) {
	case *types.Basic:
		switch {
		case u.Kind() == types.Invalid:
			return unresolved(expr)
		case u.Kind() == types.Uintptr || u.Kind() == types.UnsafePointer:
			return u.Name() + " isn't supported"
		case u.Info()&types.IsComplex != 0:
			return "complex numbers aren't supported"
		case u.Info()&(types.IsBoolean|types.IsInteger|types.IsFloat|types.IsString) != 0:
			return ""
		}
		return u.Name() + " isn't supported"
	case *types.Pointer:
		return c.unsupported(u.Elem(), expr, seen)
	case *types.Slice:
		if elem, ok := u.Elem().Underlying().(*types.Basic); ok && elem.Kind() == types.Uint8 {
			return "byte slices aren't supported, since JSON carries them as base64 strings"
		}
		return c.unsupported(u.Elem(), expr, seen)
	case *types.Array:
		return c.unsupported(u.Elem(), expr, seen)
	case *types.Map:
		key, ok := u.Key().Underlying().(*types.Basic)
		switch {
		case ok && key.Kind() == types.Invalid:
			if reason := c.unsupported(u.Key(), expr, seen); reason != "" {
				return reason
			}
		case !ok || key.Info()&types.IsString == 0:
			return "map keys must be strings"
		}
		return c.unsupported(u.Elem(), expr, seen)
	case *types.Struct:
		for i := 0; i < u.NumFields(); i++ {
			field := u.Field(i)
			if reflect.StructTag(u.Tag(i)).Get("json") == "-" {
				continue
			}
			if !field.Exported() {
				if !field.Embedded() {
					continue
				}
				ft := types.Unalias(field.Type())
				if ptr, ok := ft.Underlying().(*types.Pointer); ok {
					if _, isStruct := ptr.Elem().Underlying().(*types.Struct); isStruct {
						return fmt.Sprintf("field %s: embedded pointer to unexported struct isn't supported by encoding/json", field.Name())
					}
					// encoding/json ignores unexported embedded non-struct fields.
					continue
				}
				if _, isStruct := ft.Underlying().(*types.Struct); !isStruct {
					continue
				}
			}
			if reason := c.unsupported(field.Type(), c.exprs[field.Pos()], seen); reason != "" {
				return fmt.Sprintf("field %s: %s", field.Name(), reason)
			}
		}
		return ""
	case *types.Interface:
		return "interfaces aren't supported"
	case *types.Chan:
		return "channels aren't supported"
	case *types.Signature:
		return "functions aren't supported"
	case *types.TypeParam:
		return "type parameters aren't supported"
	}
	return "it isn't supported"
}
