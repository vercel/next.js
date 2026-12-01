package __NEXT_GO_PACKAGE__

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"unicode/utf8"
)

// Each route package contains only its own route pattern. Production
// executables contain every route package and select one by its route ID, which
// the platform, or Next.js under next start, sends in x-matched-path after
// routing.
const nextGoRoutePattern = "__NEXT_GO_ROUTE_PATTERN__"
const nextGoAcceptsAdapterRoutePath = __NEXT_GO_ADAPTER_ROUTE_PATH__
const nextGoRoutePathHeader = "X-Nextjs-Go-Route-Path"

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
	// Static adapter outputs already have a selected handler and no params.
	requiresPathMatch := fromNextServer || slices.ContainsFunc(nextGoRouteSegments, func(segment string) bool {
		return strings.HasPrefix(segment, "[") && strings.HasSuffix(segment, "]")
	})
	return nextGoHandler(requiresPathMatch, fromNextServer || nextGoAcceptsAdapterRoutePath)
}

func nextGoHandler(requiresPathMatch, acceptsRoutePath bool) http.HandlerFunc {
	handler := nextGoRouteHandler()
	return func(w http.ResponseWriter, r *http.Request) {
		if requiresPathMatch {
			pathname := r.URL.EscapedPath()
			if acceptsRoutePath {
				if values := r.Header.Values(nextGoRoutePathHeader); len(values) != 0 {
					if len(values) != 1 || !strings.HasPrefix(values[0], "/") || strings.ContainsAny(values[0], "?#") {
						http.Error(w, "Invalid route parameters", http.StatusBadRequest)
						return
					}
					pathname = values[0]
				}
			}
			params, matched, err := nextGoMatchParams(pathname)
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
		r.Header.Del(nextGoRoutePathHeader)
		defer func() {
			if recovered := recover(); recovered != nil {
				fmt.Fprintln(os.Stderr, "native route panic:", recovered)
				panic(http.ErrAbortHandler)
			}
		}()
		handler(w, r)
	}
}
