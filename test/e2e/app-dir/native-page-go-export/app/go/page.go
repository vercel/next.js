package page

import (
	"net/http"

	"nextjs.org/go/page"
)

func Page(ctx *page.Context, props page.Props) page.Node {
	if ctx.Request.URL.Query().Get("go") == "panic" {
		panic("go page boom")
	}
	switch ctx.Request.URL.Query().Get("go") {
	case "redirect":
		ctx.Redirect("/")
	case "notfound":
		ctx.NotFound()
	case "setcookie":
		ctx.SetCookie(&http.Cookie{
			Name:     "go_page_set",
			Value:    "from-go-page",
			Path:     "/",
			MaxAge:   30,
			HttpOnly: true,
		})
	}

	headerValue := ctx.Header("x-go-page")
	if headerValue == "" {
		headerValue = "none"
	}

	return page.Div(
		page.Attrs{page.A("data-go-page", "root")},
		page.Text("go-page:root"),
		page.Text("go-header:"+headerValue),
	)
}
