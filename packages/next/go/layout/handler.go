package layout

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"sync"
)

// layoutRequest is the IPC request Handler decodes: the incoming request
// (method, URL, headers), the route params and search params, and the names
// of the parallel-route slots to expose in Props.Slots.
type layoutRequest struct {
	Version      int                 `json:"v"`
	Method       string              `json:"method"`
	URL          string              `json:"url"`
	Headers      map[string][]string `json:"headers"`
	Params       map[string][]string `json:"params"`
	SearchParams url.Values          `json:"searchParams"`
	Slots        []string            `json:"slots"`
}

// redirectJSON is the redirect response payload: {"url":...,"status":...}.
type redirectJSON struct {
	URL    string `json:"url"`
	Status int    `json:"status"`
}

// cookieJSON is one collected SetCookie call. Name and Value are always
// present; Path, Domain, MaxAge (seconds), Expires (unix seconds), HttpOnly,
// Secure and SameSite are omitted when unset (MaxAge 0 means no Max-Age;
// SameSite is "Lax", "Strict" or "None" when set).
type cookieJSON struct {
	Name   string `json:"name"`
	Value  string `json:"value"`
	Path   string `json:"path,omitempty"`
	Domain string `json:"domain,omitempty"`
	MaxAge int64  `json:"maxAge,omitempty"`
	// Pointer so an unset expiry (nil) is omitted while an explicit epoch
	// expiry (pointer to 0) survives omitempty.
	Expires  *int64 `json:"expires,omitempty"`
	HttpOnly bool   `json:"httpOnly,omitempty"`
	Secure   bool   `json:"secure,omitempty"`
	SameSite string `json:"sameSite,omitempty"`
}

// layoutResponse is the IPC response. Exactly one of Node, Redirect,
// NotFound or Error is set (HTTP 200 for the first three, 500 for Error);
// SetCookies rides along with Node, Redirect and NotFound responses,
// including cookies set before a Redirect or NotFound panic.
//
// When the tree contains deferred nodes the response streams as
// newline-delimited JSON: a shell frame {"node":…,"deferred":true}, one
// frame per deferred node ({"id":…,"node":…} or a redirect/notFound/error
// frame), and a final {"done":true}.
type layoutResponse struct {
	ID         int           `json:"id,omitempty"`
	Node       Node          `json:"node,omitempty"`
	Deferred   bool          `json:"deferred,omitempty"`
	Done       bool          `json:"done,omitempty"`
	Redirect   *redirectJSON `json:"redirect,omitempty"`
	NotFound   bool          `json:"notFound,omitempty"`
	SetCookies []cookieJSON  `json:"setCookies,omitempty"`
	Error      string        `json:"error,omitempty"`
}

// Handler adapts a LayoutFunc to the layout IPC: it decodes the JSON
// request, builds an *http.Request (method, URL, headers, request context)
// and Props from it, runs fn, and marshals the response as JSON.
// Redirect and NotFound panics from ctx become redirect/notFound responses;
// any other panic, a nil node, or a malformed request becomes a 500 error
// response. Handler is for the generated worker; user code calls LayoutFunc
// values directly, never Handler.
func Handler(fn LayoutFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fn == nil {
			writeLayoutJSON(w, http.StatusInternalServerError, layoutResponse{Error: "layout handler is nil"})
			return
		}
		if r.Body == nil {
			writeLayoutJSON(w, http.StatusInternalServerError, layoutResponse{Error: "decode layout request: missing request body"})
			return
		}
		var req layoutRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeLayoutJSON(w, http.StatusInternalServerError, layoutResponse{Error: fmt.Sprintf("decode layout request: %v", err)})
			return
		}

		method := req.Method
		if method == "" {
			method = http.MethodGet
		}
		rawURL := req.URL
		if rawURL == "" {
			rawURL = "/"
		}
		httpReq, err := http.NewRequestWithContext(r.Context(), method, rawURL, nil)
		if err != nil {
			writeLayoutJSON(w, http.StatusInternalServerError, layoutResponse{Error: fmt.Sprintf("build layout request: %v", err)})
			return
		}
		headers := make(http.Header, len(req.Headers))
		for name, values := range req.Headers {
			for _, value := range values {
				headers.Add(name, value)
			}
		}
		// The worker transport token is private to Next.js and the worker;
		// layouts never see it (same rule as route.go handlers).
		headers.Del("x-next-internal-go-token")
		httpReq.Header = headers
		if host := headers.Get("Host"); host != "" {
			httpReq.Host = host
		}
		if httpReq.URL.Host == "" {
			// The IPC URL is in origin form (path + query), which is the
			// request-target a server request carries as RequestURI.
			httpReq.RequestURI = rawURL
		}

		searchParams := req.SearchParams
		if searchParams == nil {
			searchParams = httpReq.URL.Query()
		} else {
			searchParams = url.Values(cloneStringSlices(map[string][]string(searchParams)))
		}

		slots := make(map[string]Node, len(req.Slots))
		for _, name := range req.Slots {
			if name == "" {
				continue
			}
			slots[name] = Slot(name)
		}
		props := Props{
			Children:     Slot("children"),
			Slots:        slots,
			Params:       cloneStringSlices(req.Params),
			SearchParams: searchParams,
		}
		ctx := &Context{Request: httpReq}

		var (
			node       Node
			redirect   *redirectJSON
			notFound   bool
			panicValue any
		)
		func() {
			defer func() {
				if recovered := recover(); recovered != nil {
					switch signal := recovered.(type) {
					case redirectSignal:
						redirect = &redirectJSON{URL: signal.url, Status: signal.status}
					case *redirectSignal:
						if signal != nil {
							redirect = &redirectJSON{URL: signal.url, Status: signal.status}
						}
					case notFoundSignal:
						notFound = true
					case *notFoundSignal:
						if signal != nil {
							notFound = true
						}
					default:
						panicValue = recovered
					}
				}
			}()
			node = fn(ctx, props)
		}()

		if panicValue != nil {
			writeLayoutJSON(w, http.StatusInternalServerError, layoutResponse{Error: fmt.Sprintf("%v", panicValue)})
			return
		}
		cookies := ctx.collectedCookies()
		if conflict := conflictingCookieError(ctx); conflict != "" {
			writeLayoutJSON(w, http.StatusInternalServerError, layoutResponse{Error: conflict})
			return
		}
		if redirect != nil {
			writeLayoutJSON(w, http.StatusOK, layoutResponse{Redirect: redirect, SetCookies: cookies})
			return
		}
		if notFound {
			writeLayoutJSON(w, http.StatusOK, layoutResponse{NotFound: true, SetCookies: cookies})
			return
		}
		if node == nil {
			writeLayoutJSON(w, http.StatusInternalServerError, layoutResponse{Error: "layout returned nil node"})
			return
		}
		if tasks := cloneDeferredTasks(node); len(tasks.tasks) > 0 {
			writeLayoutStream(w, ctx, tasks.tree, cookies, tasks.tasks)
			return
		}
		writeLayoutJSON(w, http.StatusOK, layoutResponse{Node: node, SetCookies: cookies})
	})
}

// deferredTask is a request-owned deferred node with its stable ID.
type deferredTask struct {
	id int
	fn func() Node
}

// deferredPlaceholder stands in for a deferredTask in the streamed shell.
type deferredPlaceholder struct{ id int }

func (*deferredPlaceholder) isNode() {}

func (p *deferredPlaceholder) MarshalJSON() ([]byte, error) {
	return json.Marshal(struct {
		Type string `json:"t"`
		ID   int    `json:"id"`
	}{
		Type: "deferred",
		ID:   p.id,
	})
}

type deferredClone struct {
	tree  Node
	tasks []*deferredTask
}

// cloneDeferredTasks deep-copies the tree structure, replacing every
// deferred node with a request-owned placeholder and collecting tasks in
// encounter order. User-owned (possibly package-level, shared) deferred
// nodes are never mutated, so concurrent requests cannot see each other's
// IDs.
func cloneDeferredTasks(node Node) deferredClone {
	var tasks []*deferredTask
	var clone func(Node) Node
	clone = func(current Node) Node {
		switch typed := current.(type) {
		case *deferredNode:
			task := &deferredTask{id: len(tasks) + 1, fn: typed.fn}
			tasks = append(tasks, task)
			return &deferredPlaceholder{id: task.id}
		case elementNode:
			children := make([]Node, len(typed.children))
			for index, child := range typed.children {
				children[index] = clone(child)
			}
			return elementNode{tag: typed.tag, attrs: typed.attrs, children: children}
		case fragmentNode:
			children := make([]Node, len(typed.children))
			for index, child := range typed.children {
				children[index] = clone(child)
			}
			return fragmentNode{children: children}
		default:
			return current
		}
	}
	return deferredClone{tree: clone(node), tasks: tasks}
}

func containsDeferred(node Node) bool {
	switch typed := node.(type) {
	case *deferredNode:
		return true
	case elementNode:
		for _, child := range typed.children {
			if containsDeferred(child) {
				return true
			}
		}
	case fragmentNode:
		for _, child := range typed.children {
			if containsDeferred(child) {
				return true
			}
		}
	}
	return false
}

// conflictingCookieError reports same-name cookies set with different
// paths/domains in one response: the browser store keys cookies by name,
// so they would silently collapse into one Set-Cookie.
func conflictingCookieError(ctx *Context) string {
	if ctx == nil {
		return ""
	}
	seen := make(map[string]string)
	for _, cookie := range ctx.cookies {
		if cookie == nil {
			continue
		}
		scope := cookie.Path + "\x00" + cookie.Domain
		if previous, ok := seen[cookie.Name]; ok && previous != scope {
			return fmt.Sprintf("conflicting cookies named %q with different paths or domains in the same response", cookie.Name)
		}
		seen[cookie.Name] = scope
	}
	return ""
}

// writeLayoutStream sends the shell frame, then runs each deferred task
// concurrently and streams its frame as it completes.
func writeLayoutStream(w http.ResponseWriter, ctx *Context, node Node, cookies []cookieJSON, tasks []*deferredTask) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeLayoutJSON(w, http.StatusInternalServerError, layoutResponse{Error: "layout streaming requires http.Flusher"})
		return
	}
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.WriteHeader(http.StatusOK)
	encoder := json.NewEncoder(w)
	var mu sync.Mutex
	writeFrame := func(frame layoutResponse) {
		// Flush inside the lock: encode+flush is one frame operation, and
		// the http writer is not safe for concurrent use outside it.
		mu.Lock()
		_ = encoder.Encode(frame)
		flusher.Flush()
		mu.Unlock()
	}
	writeFrame(layoutResponse{Node: node, Deferred: true, SetCookies: cookies})
	var wg sync.WaitGroup
	for _, task := range tasks {
		wg.Add(1)
		go func(current *deferredTask) {
			defer wg.Done()
			writeFrame(runDeferred(current))
		}(task)
	}
	wg.Wait()
	writeFrame(layoutResponse{Done: true, SetCookies: ctx.collectedCookies()})
}

func runDeferred(task *deferredTask) (frame layoutResponse) {
	frame.ID = task.id
	defer func() {
		if recovered := recover(); recovered != nil {
			switch signal := recovered.(type) {
			case redirectSignal:
				frame = layoutResponse{ID: task.id, Redirect: &redirectJSON{URL: signal.url, Status: signal.status}}
			case *redirectSignal:
				if signal != nil {
					frame = layoutResponse{ID: task.id, Redirect: &redirectJSON{URL: signal.url, Status: signal.status}}
				}
			case notFoundSignal:
				frame = layoutResponse{ID: task.id, NotFound: true}
			case *notFoundSignal:
				if signal != nil {
					frame = layoutResponse{ID: task.id, NotFound: true}
				}
			default:
				frame = layoutResponse{ID: task.id, Error: fmt.Sprintf("%v", recovered)}
			}
		}
	}()
	node := task.fn()
	if node == nil {
		return layoutResponse{ID: task.id, Error: "deferred returned nil node"}
	}
	if containsDeferred(node) {
		return layoutResponse{ID: task.id, Error: "nested deferred nodes are not supported"}
	}
	return layoutResponse{ID: task.id, Node: node}
}

func writeLayoutJSON(w http.ResponseWriter, status int, response layoutResponse) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(response)
}

// collectedCookies converts the cookies recorded via Context.SetCookie to
// their IPC form, in call order. It returns nil when none were set, so the
// setCookies field is omitted from the response.
func (c *Context) collectedCookies() []cookieJSON {
	if c == nil || len(c.cookies) == 0 {
		return nil
	}
	cookies := make([]cookieJSON, 0, len(c.cookies))
	for _, cookie := range c.cookies {
		if cookie == nil {
			continue
		}
		entry := cookieJSON{
			Name:     cookie.Name,
			Value:    cookie.Value,
			Path:     cookie.Path,
			Domain:   cookie.Domain,
			MaxAge:   int64(cookie.MaxAge),
			HttpOnly: cookie.HttpOnly,
			Secure:   cookie.Secure,
			SameSite: sameSiteString(cookie.SameSite),
		}
		if !cookie.Expires.IsZero() {
			expires := cookie.Expires.Unix()
			entry.Expires = &expires
		}
		cookies = append(cookies, entry)
	}
	if len(cookies) == 0 {
		return nil
	}
	return cookies
}

func sameSiteString(sameSite http.SameSite) string {
	switch sameSite {
	case http.SameSiteLaxMode:
		return "Lax"
	case http.SameSiteStrictMode:
		return "Strict"
	case http.SameSiteNoneMode:
		return "None"
	default:
		return ""
	}
}

func cloneStringSlices(values map[string][]string) map[string][]string {
	cloned := make(map[string][]string, len(values))
	for name, items := range values {
		cloned[name] = append([]string{}, items...)
	}
	return cloned
}
