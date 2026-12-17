package page

import "nextjs.org/go/page"

func Page(ctx *page.Context, props page.Props) page.Node {
	return page.Div(
		page.Attrs{page.A("data-go-page", "dynamic")},
		page.Text("id:"+page.Param(props, "id")),
		page.Text("q:"+props.SearchParams.Get("q")),
	)
}
