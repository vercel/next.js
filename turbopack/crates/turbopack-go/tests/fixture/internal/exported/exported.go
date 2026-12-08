// Package exported is scanned by the exports test. Nothing imports it.
package exported

import (
	stdcontext "context"
	"time"
)

type Point struct {
	X, Y int
}

func Sum(values []int) (int, error) {
	total := 0
	for _, value := range values {
		total += value
	}
	return total, nil
}

func Locate(ctx stdcontext.Context, name string) (*Point, error) {
	return &Point{}, ctx.Err()
}

func Drain(values chan int) {}

func Since(start time.Time) string {
	return time.Since(start).String()
}

func unexported() {}

type Blob []byte

func Encode(data []byte) string {
	return string(data)
}

func Raw() Blob {
	return nil
}

type Instant = time.Time

func Wait(until Instant) {}
