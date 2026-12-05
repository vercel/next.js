// Package dotimport is scanned by the exports test. Nothing imports it.
package dotimport

import . "net/http"

func Fetch(c Client) {}
