package __NEXT_GO_PACKAGE__

import (
	"bufio"
	"context"
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"runtime/debug"
	"slices"
	"strings"
	"unicode/utf8"
)

// Each route package contains only its own route pattern. Production
// executables contain every route package and select one by its route ID, which
// the platform, or Next.js under next start, sends in x-matched-path after
// routing.
const nextGoRoutePattern = "__NEXT_GO_ROUTE_PATTERN__"
const nextGoDev = __NEXT_GO_DEV__
const nextGoErrorHeader = "X-Next-Internal-Go-Error"

// Only development workers use this writer. It tracks when net/http has
// committed a final response, while preserving streaming and hijacking.
type nextGoResponseWriter struct {
	http.ResponseWriter
	started bool
}

func (w *nextGoResponseWriter) WriteHeader(status int) {
	w.ResponseWriter.WriteHeader(status)
	if status == http.StatusSwitchingProtocols || status >= 200 {
		w.started = true
	}
}

func (w *nextGoResponseWriter) Write(data []byte) (int, error) {
	w.started = true
	return w.ResponseWriter.Write(data)
}

func (w *nextGoResponseWriter) FlushError() error {
	w.started = true
	return http.NewResponseController(w.ResponseWriter).Flush()
}

func (w *nextGoResponseWriter) Flush() {
	_ = w.FlushError()
}

func (w *nextGoResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err == nil {
		w.started = true
	}
	return conn, rw, err
}

func (w *nextGoResponseWriter) CloseNotify() <-chan bool {
	return w.ResponseWriter.(http.CloseNotifier).CloseNotify()
}

func (w *nextGoResponseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

type nextGoParamsKey struct{}

// ParamValues returns decoded route parameters, including individual catch-all segments.
func ParamValues(r *http.Request, name string) []string {
	params, _ := r.Context().Value(nextGoParamsKey{}).(map[string][]string)
	return params[name]
}

func nextGoPathSegments(path string) []string {
	path = strings.TrimSuffix(strings.TrimPrefix(path, "/"), "/")
	if path == "" {
		return nil
	}
	return strings.Split(path, "/")
}

var nextGoRouteSegments = nextGoPathSegments(nextGoRoutePattern)

func nextGoMatchParams(path string) (map[string][]string, bool, error) {
	encoded := nextGoPathSegments(path)
	segments := make([]string, len(encoded))
	for i, segment := range encoded {
		if segment == "" {
			return nil, false, nil
		}
		decoded, err := url.PathUnescape(segment)
		if err != nil || !utf8.ValidString(decoded) {
			return nil, false, fmt.Errorf("invalid route parameters")
		}
		segments[i] = decoded
	}
	params := map[string][]string{}
	index := 0
	for _, segment := range nextGoRouteSegments {
		if strings.HasPrefix(segment, "[[...") && strings.HasSuffix(segment, "]]") {
			if index < len(segments) {
				params[segment[5:len(segment)-2]] = segments[index:]
			}
			index = len(segments)
			break
		}
		if strings.HasPrefix(segment, "[...") && strings.HasSuffix(segment, "]") {
			if index == len(segments) {
				return nil, false, nil
			}
			params[segment[4:len(segment)-1]] = segments[index:]
			index = len(segments)
			break
		}
		if index == len(segments) {
			return nil, false, nil
		}
		if strings.HasPrefix(segment, "[") && strings.HasSuffix(segment, "]") {
			params[segment[1:len(segment)-1]] = []string{segments[index]}
		} else if segment != segments[index] {
			return nil, false, nil
		}
		index++
	}
	if index != len(segments) {
		return nil, false, nil
	}
	// Match Next's parameter normalization, without changing the request URL.
	for _, values := range params {
		for i, value := range values {
			values[i] = strings.TrimPrefix(value, "_NEXTSEP_")
		}
	}
	return params, true, nil
}

// NextInternalGoHandler is called by the entrypoint that Next.js generates. It is
// not part of the route API.
func NextInternalGoHandler(fromNextServer bool) http.HandlerFunc {
	// The adapter already selected the handler. Like route.ts, a static Go route
	// can handle a rewrite even if the adapter forwards the original pathname.
	// Dynamic handlers still need the destination pathname to resolve params.
	requiresPathMatch := fromNextServer || slices.ContainsFunc(nextGoRouteSegments, func(segment string) bool {
		return strings.HasPrefix(segment, "[") && strings.HasSuffix(segment, "]")
	})
	var panicToken string
	if nextGoDev && fromNextServer {
		panicToken = os.Getenv("__NEXT_GO_TOKEN")
	}
	return nextGoHandler(requiresPathMatch, panicToken)
}

func nextGoLimitPanicText(text string, maxBytes int) string {
	if len(text) <= maxBytes {
		return text
	}
	const ellipsis = "…"
	end := maxBytes - len(ellipsis)
	for !utf8.RuneStart(text[end]) {
		end--
	}
	return text[:end] + ellipsis
}

func nextGoHandler(requiresPathMatch bool, panicToken string) http.HandlerFunc {
	handler := nextGoRouteHandler()
	return func(w http.ResponseWriter, r *http.Request) {
		if requiresPathMatch {
			params, matched, err := nextGoMatchParams(r.URL.EscapedPath())
			if err != nil {
				http.Error(w, "Invalid route parameters", http.StatusBadRequest)
				return
			}
			if !matched {
				http.NotFound(w, r)
				return
			}
			for name, values := range params {
				r.SetPathValue(name, strings.Join(values, "/"))
			}
			r = r.WithContext(context.WithValue(r.Context(), nextGoParamsKey{}, params))
		}
		// Handlers do not see the private transport and routing metadata.
		r.Header.Del("x-next-internal-go-token")
		r.Header.Del("x-matched-path")
		var response *nextGoResponseWriter
		if panicToken != "" {
			response = &nextGoResponseWriter{ResponseWriter: w}
			w = response
		}
		defer func() {
			recovered := recover()
			if recovered == nil {
				return
			}
			// net/http's sentinel deliberately aborts without reporting a panic.
			if recovered == http.ErrAbortHandler {
				panic(http.ErrAbortHandler)
			}
			stack := debug.Stack()
			fmt.Fprintf(os.Stderr, "Go route %s panicked while handling %s %s: %v\n%s",
				nextGoRoutePattern, r.Method, r.URL.EscapedPath(), recovered, stack)
			if response == nil || response.started {
				panic(http.ErrAbortHandler)
			}
			// Send the message and stack separately to the authenticated development proxy.
			// Bound the encoded header to stay below Node's upstream header limit.
			const maxDiagnosticBytes = 8 << 10
			message := nextGoLimitPanicText(fmt.Sprintf("Go panic in %s %s: %v",
				r.Method, r.URL.EscapedPath(), recovered), 2<<10)
			stackText := nextGoLimitPanicText(string(stack), maxDiagnosticBytes-len(message))
			clear(w.Header())
			w.Header().Set(nextGoErrorHeader, panicToken+":"+
				base64.RawStdEncoding.EncodeToString([]byte(message))+":"+
				base64.RawStdEncoding.EncodeToString([]byte(stackText)))
			w.WriteHeader(http.StatusInternalServerError)
		}()
		handler(w, r)
	}
}
