package layout_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"nextjs.org/go/layout"
)

func marshalNode(t *testing.T, node layout.Node) map[string]any {
	t.Helper()
	data, err := json.Marshal(node)
	if err != nil {
		t.Fatalf("marshal node: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatalf("unmarshal node %s: %v", data, err)
	}
	return decoded
}

func asObject(t *testing.T, value any) map[string]any {
	t.Helper()
	object, ok := value.(map[string]any)
	if !ok {
		t.Fatalf("value = %#v, want a JSON object", value)
	}
	return object
}

func asArray(t *testing.T, value any) []any {
	t.Helper()
	array, ok := value.([]any)
	if !ok {
		t.Fatalf("value = %#v, want a JSON array", value)
	}
	return array
}

func decodeResponse(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var decoded map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode response %q: %v", rec.Body.String(), err)
	}
	return decoded
}

func TestElementMarshaling(t *testing.T) {
	node := layout.Div(
		layout.Attrs{
			layout.A("class", "shell"),
			layout.BoolA("hidden"),
			layout.A("data-empty", ""),
			layout.Attr{Name: "title"},
			layout.Attr{Name: "", Value: "nameless"},
		},
		layout.Text("hello"),
		nil,
		layout.Span(layout.Attrs{layout.A("id", "greeting")}, layout.Text("hi")),
	)
	want := map[string]any{
		"t":   "element",
		"tag": "div",
		"attrs": []any{
			[]any{"class", "shell"},
			[]any{"hidden", true},
		},
		"children": []any{
			map[string]any{"t": "text", "text": "hello"},
			map[string]any{
				"t":     "element",
				"tag":   "span",
				"attrs": []any{[]any{"id", "greeting"}},
				"children": []any{
					map[string]any{"t": "text", "text": "hi"},
				},
			},
		},
	}
	if got := marshalNode(t, node); !reflect.DeepEqual(got, want) {
		t.Fatalf("marshaled element = %#v, want %#v", got, want)
	}
}

func TestNodeMarshaling(t *testing.T) {
	for _, test := range []struct {
		name string
		node layout.Node
		want map[string]any
	}{
		{
			"text",
			layout.Text("hello"),
			map[string]any{"t": "text", "text": "hello"},
		},
		{
			"empty text",
			layout.Text(""),
			map[string]any{"t": "text", "text": ""},
		},
		{
			"fragment drops nil children",
			layout.Fragment(layout.Text("a"), nil, layout.Span(nil, layout.Text("b"))),
			map[string]any{
				"t": "fragment",
				"children": []any{
					map[string]any{"t": "text", "text": "a"},
					map[string]any{
						"t":        "element",
						"tag":      "span",
						"attrs":    []any{},
						"children": []any{map[string]any{"t": "text", "text": "b"}},
					},
				},
			},
		},
		{
			"empty fragment",
			layout.Fragment(),
			map[string]any{"t": "fragment", "children": []any{}},
		},
		{
			"slot",
			layout.Slot("modal"),
			map[string]any{"t": "slot", "name": "modal"},
		},
		{
			"children",
			layout.Children(),
			map[string]any{"t": "slot", "name": "children"},
		},
		{
			"empty element",
			layout.Div(nil),
			map[string]any{
				"t":        "element",
				"tag":      "div",
				"attrs":    []any{},
				"children": []any{},
			},
		},
		{
			"html shell",
			layout.Html(
				layout.Attrs{layout.A("lang", "en")},
				layout.Head(layout.Attrs{}),
				layout.Body(layout.Attrs{}, layout.Div(layout.Attrs{layout.A("class", "shell")}, layout.Children())),
			),
			map[string]any{
				"t":   "element",
				"tag": "html",
				"attrs": []any{
					[]any{"lang", "en"},
				},
				"children": []any{
					map[string]any{
						"t":        "element",
						"tag":      "head",
						"attrs":    []any{},
						"children": []any{},
					},
					map[string]any{
						"t":     "element",
						"tag":   "body",
						"attrs": []any{},
						"children": []any{
							map[string]any{
								"t":     "element",
								"tag":   "div",
								"attrs": []any{[]any{"class", "shell"}},
								"children": []any{
									map[string]any{"t": "slot", "name": "children"},
								},
							},
						},
					},
				},
			},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := marshalNode(t, test.node); !reflect.DeepEqual(got, test.want) {
				t.Fatalf("marshaled node = %#v, want %#v", got, test.want)
			}
		})
	}
}

func TestTypedElementTags(t *testing.T) {
	for _, test := range []struct {
		name string
		node layout.Node
		want string
	}{
		{"Html", layout.Html(nil), "html"},
		{"Head", layout.Head(nil), "head"},
		{"Body", layout.Body(nil), "body"},
		{"Div", layout.Div(nil), "div"},
		{"Span", layout.Span(nil), "span"},
		{"P", layout.P(nil), "p"},
		{"Main", layout.Main(nil), "main"},
		{"Header", layout.Header(nil), "header"},
		{"Footer", layout.Footer(nil), "footer"},
		{"Nav", layout.Nav(nil), "nav"},
		{"Section", layout.Section(nil), "section"},
		{"Article", layout.Article(nil), "article"},
		{"H1", layout.H1(nil), "h1"},
		{"H2", layout.H2(nil), "h2"},
		{"H3", layout.H3(nil), "h3"},
		{"H4", layout.H4(nil), "h4"},
		{"H5", layout.H5(nil), "h5"},
		{"H6", layout.H6(nil), "h6"},
		{"Script", layout.Script(nil), "script"},
		{"Link", layout.Link(nil), "link"},
		{"Meta", layout.Meta(nil), "meta"},
		{"Title", layout.Title(nil), "title"},
		{"Textarea", layout.Textarea(nil), "textarea"},
		{"Style", layout.Style(nil), "style"},
		{"El", layout.El("custom-element", nil), "custom-element"},
	} {
		t.Run(test.name, func(t *testing.T) {
			decoded := marshalNode(t, test.node)
			if decoded["t"] != "element" || decoded["tag"] != test.want {
				t.Fatalf("marshaled node = %#v, want element %q", decoded, test.want)
			}
		})
	}
}

func TestParam(t *testing.T) {
	for _, test := range []struct {
		name  string
		props layout.Props
		want  string
	}{
		{
			"single value as-is",
			layout.Props{Params: map[string][]string{"id": []string{"123"}}},
			"123",
		},
		{
			"catch-all joined with slash",
			layout.Props{Params: map[string][]string{"slug": []string{"a", "b", "c"}}},
			"a/b/c",
		},
		{
			"missing param",
			layout.Props{Params: map[string][]string{"other": []string{"123"}}},
			"",
		},
		{
			"nil params",
			layout.Props{},
			"",
		},
		{
			"empty param",
			layout.Props{Params: map[string][]string{"id": []string{}}},
			"",
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			name := "id"
			if _, ok := test.props.Params["slug"]; ok {
				name = "slug"
			}
			if got := layout.Param(test.props, name); got != test.want {
				t.Fatalf("Param(%q) = %q, want %q", name, got, test.want)
			}
		})
	}
}

func TestHandlerRoundTrip(t *testing.T) {
	var gotProps layout.Props
	var gotMethod, gotURL, gotRequestURI, gotHeader, gotCookie string
	handler := layout.Handler(func(ctx *layout.Context, props layout.Props) layout.Node {
		gotProps = props
		gotMethod = ctx.Request.Method
		gotURL = ctx.Request.URL.String()
		gotRequestURI = ctx.Request.RequestURI
		gotHeader = ctx.Header("x-test")
		cookie, err := ctx.Cookie("session")
		if err != nil {
			panic(err)
		}
		gotCookie = cookie.Value
		return layout.Html(
			layout.Attrs{layout.A("lang", "en")},
			layout.Head(layout.Attrs{}),
			layout.Body(nil,
				layout.Div(
					layout.Attrs{layout.A("data-header", gotHeader)},
					layout.Text(gotCookie+":"+layout.Param(props, "id")+":"+props.SearchParams.Get("x")),
				),
				props.Children,
				props.Slots["modal"],
			),
		)
	})

	body := `{"v":1,"method":"GET","url":"/users/123?x=1",` +
		`"headers":{"cookie":["session=abc"],"x-test":["hello"]},` +
		`"params":{"id":["123"]},"searchParams":{"x":["1"]},` +
		`"slots":["children","modal"]}`
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body)))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d (body %s)", rec.Code, http.StatusOK, rec.Body.String())
	}
	if got := rec.Header().Get("Content-Type"); got != "application/json" {
		t.Fatalf("Content-Type = %q, want application/json", got)
	}
	if gotMethod != http.MethodGet {
		t.Fatalf("request method = %q, want GET from the IPC body", gotMethod)
	}
	if gotURL != "/users/123?x=1" {
		t.Fatalf("request URL = %q, want /users/123?x=1", gotURL)
	}
	if gotRequestURI != "/users/123?x=1" {
		t.Fatalf("request RequestURI = %q, want /users/123?x=1", gotRequestURI)
	}
	if gotHeader != "hello" {
		t.Fatalf("x-test header = %q, want hello", gotHeader)
	}
	if gotCookie != "abc" {
		t.Fatalf("session cookie = %q, want abc", gotCookie)
	}
	if !reflect.DeepEqual(gotProps.Params["id"], []string{"123"}) {
		t.Fatalf("props params = %#v, want id=[123]", gotProps.Params)
	}
	if got := gotProps.SearchParams.Get("x"); got != "1" {
		t.Fatalf("props searchParams x = %q, want 1", got)
	}
	if !reflect.DeepEqual(gotProps.Children, layout.Children()) {
		t.Fatalf("props.Children = %#v, want the children slot", gotProps.Children)
	}
	if !reflect.DeepEqual(gotProps.Slots["modal"], layout.Slot("modal")) {
		t.Fatalf("props.Slots[modal] = %#v, want the modal slot", gotProps.Slots["modal"])
	}

	response := decodeResponse(t, rec)
	root := asObject(t, response["node"])
	if root["tag"] != "html" {
		t.Fatalf("root tag = %#v, want html", root["tag"])
	}
	rootChildren := asArray(t, root["children"])
	if len(rootChildren) != 2 {
		t.Fatalf("root has %d children, want head and body", len(rootChildren))
	}
	bodyElement := asObject(t, rootChildren[1])
	bodyChildren := asArray(t, bodyElement["children"])
	if len(bodyChildren) != 3 {
		t.Fatalf("body has %d children, want div, children slot and modal slot", len(bodyChildren))
	}
	divChildren := asArray(t, asObject(t, bodyChildren[0])["children"])
	if got := asObject(t, divChildren[0])["text"]; got != "abc:123:1" {
		t.Fatalf("echo text = %#v, want abc:123:1", got)
	}
	if got := asObject(t, bodyChildren[1]); !reflect.DeepEqual(got, map[string]any{"t": "slot", "name": "children"}) {
		t.Fatalf("children slot = %#v", got)
	}
	if got := asObject(t, bodyChildren[2]); !reflect.DeepEqual(got, map[string]any{"t": "slot", "name": "modal"}) {
		t.Fatalf("modal slot = %#v", got)
	}
}

func TestHandlerCookies(t *testing.T) {
	handler := layout.Handler(func(ctx *layout.Context, props layout.Props) layout.Node {
		ctx.SetCookie(&http.Cookie{
			Name:     "session",
			Value:    "abc",
			Path:     "/account",
			MaxAge:   3600,
			HttpOnly: true,
			Secure:   true,
			SameSite: http.SameSiteLaxMode,
		})
		ctx.SetCookie(&http.Cookie{Name: "theme", Value: "dark"})
		ctx.SetCookie(&http.Cookie{Name: "strict", Value: "1", SameSite: http.SameSiteStrictMode})
		ctx.SetCookie(&http.Cookie{Name: "cross", Value: "2", Secure: true, SameSite: http.SameSiteNoneMode})
		ctx.SetCookie(nil)
		return layout.Text("ok")
	})

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"v":1,"method":"GET","url":"/"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d (body %s)", rec.Code, http.StatusOK, rec.Body.String())
	}

	var response struct {
		SetCookies []map[string]any `json:"setCookies"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("decode response %q: %v", rec.Body.String(), err)
	}
	if len(response.SetCookies) != 4 {
		t.Fatalf("setCookies = %#v, want 4 cookies (nil ignored)", response.SetCookies)
	}
	wantFirst := map[string]any{
		"name":     "session",
		"value":    "abc",
		"path":     "/account",
		"maxAge":   float64(3600),
		"httpOnly": true,
		"secure":   true,
		"sameSite": "Lax",
	}
	if !reflect.DeepEqual(response.SetCookies[0], wantFirst) {
		t.Fatalf("first cookie = %#v, want %#v", response.SetCookies[0], wantFirst)
	}
	wantSecond := map[string]any{"name": "theme", "value": "dark"}
	if !reflect.DeepEqual(response.SetCookies[1], wantSecond) {
		t.Fatalf("second cookie = %#v, want %#v (unset fields omitted)", response.SetCookies[1], wantSecond)
	}
	if got := response.SetCookies[2]["sameSite"]; got != "Strict" {
		t.Fatalf("third cookie sameSite = %#v, want Strict", got)
	}
	if got := response.SetCookies[3]["sameSite"]; got != "None" {
		t.Fatalf("fourth cookie sameSite = %#v, want None", got)
	}
	if got := response.SetCookies[3]["secure"]; got != true {
		t.Fatalf("fourth cookie secure = %#v, want true", got)
	}
}

func TestHandlerRedirect(t *testing.T) {
	handler := layout.Handler(func(ctx *layout.Context, props layout.Props) layout.Node {
		ctx.SetCookie(&http.Cookie{Name: "next", Value: "/dashboard"})
		ctx.Redirect("/login")
		return layout.Text("unreachable")
	})

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"v":1,"method":"GET","url":"/"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d (redirects are JSON responses)", rec.Code, http.StatusOK)
	}
	response := decodeResponse(t, rec)
	redirect := asObject(t, response["redirect"])
	if redirect["url"] != "/login" {
		t.Fatalf("redirect url = %#v, want /login", redirect["url"])
	}
	if redirect["status"] != float64(http.StatusTemporaryRedirect) {
		t.Fatalf("redirect status = %#v, want 307", redirect["status"])
	}
	if _, ok := response["node"]; ok {
		t.Fatalf("redirect response unexpectedly has a node: %#v", response)
	}
	cookies := asArray(t, response["setCookies"])
	if len(cookies) != 1 {
		t.Fatalf("cookies set before Redirect were lost: %#v", response["setCookies"])
	}
}

func TestHandlerNotFound(t *testing.T) {
	handler := layout.Handler(func(ctx *layout.Context, props layout.Props) layout.Node {
		layout.NotFound()
		return layout.Text("unreachable")
	})

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"v":1,"method":"GET","url":"/missing"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d (notFound is a JSON response)", rec.Code, http.StatusOK)
	}
	response := decodeResponse(t, rec)
	if response["notFound"] != true {
		t.Fatalf("response = %#v, want notFound true", response)
	}
	if _, ok := response["node"]; ok {
		t.Fatalf("notFound response unexpectedly has a node: %#v", response)
	}
}

func TestHandlerPanicBecomesError(t *testing.T) {
	handler := layout.Handler(func(ctx *layout.Context, props layout.Props) layout.Node {
		panic("boom")
	})

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"v":1,"method":"GET","url":"/"}`)))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusInternalServerError)
	}
	if got := rec.Header().Get("Content-Type"); got != "application/json" {
		t.Fatalf("Content-Type = %q, want application/json", got)
	}
	if got := decodeResponse(t, rec)["error"]; got != "boom" {
		t.Fatalf("error = %#v, want boom", got)
	}
}

func TestHandlerNilNodeBecomesError(t *testing.T) {
	handler := layout.Handler(func(ctx *layout.Context, props layout.Props) layout.Node {
		return nil
	})

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"v":1,"method":"GET","url":"/"}`)))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusInternalServerError)
	}
	message, ok := decodeResponse(t, rec)["error"].(string)
	if !ok || !strings.Contains(message, "nil node") {
		t.Fatalf("error = %#v, want a nil node message", message)
	}
}

func TestHandlerMalformedRequest(t *testing.T) {
	handler := layout.Handler(func(ctx *layout.Context, props layout.Props) layout.Node {
		return layout.Text("unreachable")
	})

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", strings.NewReader("{")))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusInternalServerError)
	}
	message, ok := decodeResponse(t, rec)["error"].(string)
	if !ok || message == "" {
		t.Fatalf("error = %#v, want a non-empty message", message)
	}
}

func capturePanic(t *testing.T, fn func()) any {
	t.Helper()
	var recovered any
	func() {
		defer func() { recovered = recover() }()
		fn()
	}()
	if recovered == nil {
		t.Fatal("expected a panic, got none")
	}
	return recovered
}

func TestContextRedirectAndNotFoundPanics(t *testing.T) {
	ctx := &layout.Context{}
	if got := ctx.Header("x-test"); got != "" {
		t.Fatalf("Header on a request-less context = %q, want empty", got)
	}
	if _, err := ctx.Cookie("session"); err != http.ErrNoCookie {
		t.Fatalf("Cookie on a request-less context error = %v, want ErrNoCookie", err)
	}
	ctx.SetCookie(nil)
	ctx.SetCookie(&http.Cookie{Name: "a", Value: "1"})

	recovered := capturePanic(t, func() { ctx.Redirect("/login") })
	if got := fmt.Sprintf("%#v", recovered); !strings.Contains(got, "/login") {
		t.Fatalf("Context.Redirect panic = %s, want it to carry /login", got)
	}
	capturePanic(t, func() { ctx.NotFound() })

	recovered = capturePanic(t, func() { layout.Redirect("/login") })
	if got := fmt.Sprintf("%#v", recovered); !strings.Contains(got, "/login") {
		t.Fatalf("layout.Redirect panic = %s, want it to carry /login", got)
	}
	capturePanic(t, func() { layout.NotFound() })
}

func TestHandlerDeferredStreaming(t *testing.T) {
	handler := layout.Handler(func(ctx *layout.Context, props layout.Props) layout.Node {
		return layout.Div(layout.Attrs{},
			layout.Text("shell"),
			layout.Defer(func() layout.Node {
				return layout.Text("deferred-result")
			}),
			layout.Defer(func() layout.Node {
				panic("deferred boom")
			}),
		)
	})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"v":1,"url":"/"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	body := rec.Body.String()
	if !strings.Contains(body, `"deferred":true`) {
		t.Fatalf("stream = %s, want shell frame with deferred:true", body)
	}
	if !strings.Contains(body, `"t":"deferred"`) {
		t.Fatalf("stream = %s, want deferred placeholders in shell", body)
	}
	if !strings.Contains(body, "deferred-result") {
		t.Fatalf("stream = %s, want deferred result frame", body)
	}
	if !strings.Contains(body, "deferred boom") {
		t.Fatalf("stream = %s, want deferred error frame", body)
	}
	if !strings.Contains(body, `"done":true`) {
		t.Fatalf("stream = %s, want done frame", body)
	}
}

// A package-level Defer node must be reusable across requests: IDs are
// request-owned, so a second request that adds another deferred node
// before it must not renumber the first request's frames.
func TestHandlerSharedDeferredNodeReuse(t *testing.T) {
	shared := layout.Defer(func() layout.Node {
		return layout.Text("shared-result")
	})
	first := layout.Handler(func(ctx *layout.Context, props layout.Props) layout.Node {
		return layout.Div(layout.Attrs{}, shared)
	})
	second := layout.Handler(func(ctx *layout.Context, props layout.Props) layout.Node {
		return layout.Div(layout.Attrs{},
			layout.Defer(func() layout.Node { return layout.Text("first-result") }),
			shared,
		)
	})
	read := func(handler http.Handler, name string) string {
		t.Helper()
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"v":1,"url":"/"}`)))
		return rec.Body.String()
	}
	firstBody := read(first, "first")
	secondBody := read(second, "second")
	// Sequential requests are covered above; the shared node's own frames
	// must carry the per-request IDs (1 in first, 2 in second).
	if !strings.Contains(firstBody, `"id":1`) || !strings.Contains(firstBody, "shared-result") {
		t.Fatalf("first stream = %s, want shared result at id 1", firstBody)
	}
	if !strings.Contains(secondBody, `"id":2`) || !strings.Contains(secondBody, "shared-result") {
		t.Fatalf("second stream = %s, want shared result at id 2", secondBody)
	}
}

func TestHandlerNonDeferredStaysSingleResponse(t *testing.T) {
	handler := layout.Handler(func(ctx *layout.Context, props layout.Props) layout.Node {
		return layout.Text("plain")
	})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"v":1,"url":"/"}`)))
	body := strings.TrimSpace(rec.Body.String())
	if strings.Contains(body, "\n") {
		t.Fatalf("single response should be one line, got %q", body)
	}
	if !strings.Contains(body, "plain") {
		t.Fatalf("body = %s, want plain text node", body)
	}
}
