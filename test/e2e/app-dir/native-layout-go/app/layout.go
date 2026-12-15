package layout

import (
	"net/http"
	"time"

	"nextjs.org/go/layout"
)

func Layout(ctx *layout.Context, props layout.Props) layout.Node {
	if ctx.Request.URL.Query().Get("go") == "redirect" {
		ctx.Redirect("/redirect-target")
	}
	if ctx.Request.URL.Query().Get("go") == "notfound" {
		ctx.NotFound()
	}
	if ctx.Request.URL.Query().Get("go") == "setcookie" {
		ctx.SetCookie(&http.Cookie{
			Name:     "go_set",
			Value:    "from-go",
			Path:     "/",
			MaxAge:   60,
			HttpOnly: true,
		})
	}

	headerValue := ctx.Header("x-go-layout")
	if headerValue == "" {
		headerValue = "none"
	}
	cookieValue := "none"
	if cookie, err := ctx.Cookie("go_layout_cookie"); err == nil {
		cookieValue = cookie.Value
	}

	return layout.Html(
		layout.Attrs{layout.A("lang", "en")},
		layout.El("head", layout.Attrs{},
			layout.Title(layout.Attrs{}, layout.Text("Go Layout")),
		),
		layout.Body(layout.Attrs{},
			layout.Div(layout.Attrs{layout.A("data-go-layout", "root")},
				layout.Text("go-header:"+headerValue),
				layout.Text("go-cookie:"+cookieValue),
				props.Children,
			),
			layout.Div(layout.Attrs{layout.A("data-go-slot", "modal")},
				props.Slots["modal"],
			),
			layout.Defer(func() layout.Node {
				if ctx.Request.URL.Query().Get("go") != "defer" {
					return layout.Fragment()
				}
				time.Sleep(600 * time.Millisecond)
				return layout.Div(
					layout.Attrs{layout.A("data-go-deferred", "yes")},
					layout.Text("deferred-content"),
				)
			}),
		),
	)
}
