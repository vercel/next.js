package page_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"nextjs.org/go/page"
)

func TestParam(t *testing.T) {
	props := page.Props{Params: map[string][]string{
		"id":   {"123"},
		"slug": {"a", "b"},
	}}
	if got := page.Param(props, "id"); got != "123" {
		t.Fatalf("Param(id) = %q, want 123", got)
	}
	if got := page.Param(props, "slug"); got != "a/b" {
		t.Fatalf("Param(slug) = %q, want a/b", got)
	}
	if got := page.Param(props, "missing"); got != "" {
		t.Fatalf("Param(missing) = %q, want empty", got)
	}
}

func TestHandlerRoundTrip(t *testing.T) {
	handler := page.Handler(func(ctx *page.Context, props page.Props) page.Node {
		return page.Div(page.Attrs{page.A("data-page", "go")},
			page.Text("id:"+page.Param(props, "id")),
			page.Text("q:"+props.SearchParams.Get("q")),
		)
	})
	body := `{"v":1,"method":"GET","url":"/users/123?q=x","headers":{},"params":{"id":["123"]},"searchParams":{"q":["x"]},"slots":[]}`
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}
	var decoded map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode: %v", err)
	}
	node, ok := decoded["node"].(map[string]any)
	if !ok || node["tag"] != "div" {
		t.Fatalf("node = %#v, want div element", decoded["node"])
	}
}

func TestHandlerRedirectAndNotFound(t *testing.T) {
	redirect := page.Handler(func(ctx *page.Context, props page.Props) page.Node {
		ctx.Redirect("/elsewhere")
		return nil
	})
	rec := httptest.NewRecorder()
	redirect.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"v":1,"url":"/"}`)))
	if !strings.Contains(rec.Body.String(), `"url":"/elsewhere"`) {
		t.Fatalf("redirect body = %s", rec.Body.String())
	}

	notFound := page.Handler(func(ctx *page.Context, props page.Props) page.Node {
		ctx.NotFound()
		return nil
	})
	rec = httptest.NewRecorder()
	notFound.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"v":1,"url":"/"}`)))
	if !strings.Contains(rec.Body.String(), `"notFound":true`) {
		t.Fatalf("notFound body = %s", rec.Body.String())
	}
}
