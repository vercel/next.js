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
const nextGoAcceptsAdapterRouteParams = __NEXT_GO_ADAPTER_ROUTE_PARAMS__
const nextGoRouteParamsHeader = "X-Next-Internal-Go-Route-Params"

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
	return params, true, nil
}

// The router adds nxtP (or nxtI for an interception) to the worker's
// query. Remove those fields without re-encoding the public query.
func nextGoTakeRouteParams(r *http.Request, trustQuery bool) (map[string][]string, error) {
	query := r.URL.RawQuery
	if !strings.Contains(query, "nxt") && !strings.Contains(query, "%") && !strings.Contains(query, "nextInternalLocale") {
		return nil, nil
	}
	var params map[string][]string
	fields := strings.Split(query, "&")
	public := fields[:0]
	for _, field := range fields {
		key, raw, _ := strings.Cut(field, "=")
		key, err := url.QueryUnescape(key)
		prefixed := err == nil && len(key) > 4 && (strings.HasPrefix(key, "nxtP") || strings.HasPrefix(key, "nxtI"))
		if !prefixed && key != "nextInternalLocale" {
			public = append(public, field)
			continue
		}
		if prefixed && trustQuery {
			value, err := url.QueryUnescape(raw)
			if err != nil || !utf8.ValidString(value) {
				return nil, fmt.Errorf("invalid route parameters")
			}
			if params == nil {
				params = make(map[string][]string)
			}
			params[key[4:]] = append(params[key[4:]], value)
		}
	}
	if len(public) != len(fields) {
		r.URL.RawQuery = strings.Join(public, "&")
		target, _, _ := strings.Cut(r.RequestURI, "?")
		r.RequestURI = target
		if r.URL.RawQuery != "" {
			r.RequestURI += "?" + r.URL.RawQuery
		}
	}
	return params, nil
}

// Hosting encodes every slash in a catch-all into the same flat query value.
// If the original pathname matches the selected route and the same values,
// keep its segment boundaries and avoid decoding an already escaped value
// twice. A rewrite can supply different values, which always take precedence.
func nextGoParamsAgree(path, query map[string][]string) bool {
	for key, segments := range path {
		values := query[key]
		if len(values) == 1 {
			if strings.Join(segments, "/") != values[0] {
				return false
			}
		} else if !slices.Equal(segments, values) {
			return false
		}
	}
	for key, values := range query {
		if len(path[key]) == 0 && !(len(values) == 1 && values[0] == "") {
			return false
		}
	}
	return true
}

// Decode the same nxtP values that route.ts receives. Next's local bridge
// already knows the segments and sends a separate query value for each.
func nextGoResolveRouteParams(query map[string][]string, fromNextServer bool) (map[string][]string, bool) {
	params := make(map[string][]string)
	for _, segment := range nextGoRouteSegments {
		if !strings.HasPrefix(segment, "[") || !strings.HasSuffix(segment, "]") {
			continue
		}
		optional := strings.HasPrefix(segment, "[[...") && strings.HasSuffix(segment, "]]")
		name := segment[1 : len(segment)-1]
		if optional {
			name = name[1 : len(name)-1]
		}
		name, repeat := strings.CutPrefix(name, "...")
		values := query[name]
		if len(values) == 0 {
			if optional {
				continue
			}
			return nil, false
		}
		if !fromNextServer {
			for i, value := range values {
				// normalizeQueryParams in server-utils attempts another URI decode
				// after parsing the query, and retains the value when it fails.
				if decoded, err := url.PathUnescape(value); err == nil && utf8.ValidString(decoded) {
					value = decoded
				}
				values[i] = strings.TrimSuffix(value, ".rsc")
			}
		}
		if optional && len(values) == 1 && (values[0] == "" || (!fromNextServer && (values[0] == "index" || values[0] == segment))) {
			continue
		}
		if !repeat && (len(values) != 1 || values[0] == "") {
			return nil, false
		}
		if repeat && !fromNextServer && len(values) == 1 {
			values = strings.Split(values[0], "/")
		}

		params[name] = values
	}
	return params, true
}

// NextInternalGoHandler is called by the entrypoint that Next.js generates. It is
// not part of the route API.
func NextInternalGoHandler(fromNextServer bool) http.HandlerFunc {
	dynamic := slices.ContainsFunc(nextGoRouteSegments, func(segment string) bool {
		return strings.HasPrefix(segment, "[") && strings.HasSuffix(segment, "]")
	})
	handler := nextGoRouteHandler()
	return func(w http.ResponseWriter, r *http.Request) {
		// Switchyard can dispatch an unrewritten request without a Node routing
		// pass. It strips the internal marker, so only Node can attest to
		// having replaced client-supplied query parameters.
		useQuery := (fromNextServer && r.Header.Get(nextGoRouteParamsHeader) == "1") ||
			(!fromNextServer && nextGoAcceptsAdapterRouteParams)
		var query map[string][]string
		var err error
		if useQuery || fromNextServer {
			query, err = nextGoTakeRouteParams(r, useQuery)
		}
		if err != nil {
			http.Error(w, "Invalid route parameters", http.StatusBadRequest)
			return
		}
		if !fromNextServer && len(query) == 0 {
			// No routing query was sent. Keep the pathname contract, including
			// errors for malformed encodings on optional catch-all routes.
			useQuery = false
		}
		if dynamic {
			var params map[string][]string
			var matched bool
			if !useQuery || !fromNextServer {
				params, matched, err = nextGoMatchParams(r.URL.EscapedPath())
			}
			if useQuery && (!matched || !nextGoParamsAgree(params, query)) {
				params, matched = nextGoResolveRouteParams(query, fromNextServer)
				if matched {
					err = nil
				}
			}
			if err != nil {
				http.Error(w, "Invalid route parameters", http.StatusBadRequest)
				return
			}
			if !matched {
				http.NotFound(w, r)
				return
			}
			for name, values := range params {
				if !fromNextServer || !useQuery {
					for i, value := range values {
						values[i] = strings.TrimPrefix(value, "_NEXTSEP_")
					}
				}
				r.SetPathValue(name, strings.Join(values, "/"))
			}
			r = r.WithContext(context.WithValue(r.Context(), nextGoParamsKey{}, params))
		}
		r.Header.Del("x-next-internal-go-token")
		r.Header.Del("x-matched-path")
		r.Header.Del(nextGoRouteParamsHeader)
		defer func() {
			if recovered := recover(); recovered != nil {
				fmt.Fprintln(os.Stderr, "native route panic:", recovered)
				panic(http.ErrAbortHandler)
			}
		}()
		handler(w, r)
	}
}
