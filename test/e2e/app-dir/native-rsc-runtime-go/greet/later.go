package greet

import (
	gocontext "context"
	"errors"
	"time"
)

// Sleep returns after ms milliseconds, or when ctx is done.
func Sleep(ctx gocontext.Context, ms int) error {
	select {
	case <-time.After(time.Duration(ms) * time.Millisecond):
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func RefuseLater(ctx gocontext.Context, reason string) (string, error) {
	return "", errors.New("Go refused later: " + reason)
}

func ExplodeLater(_ gocontext.Context, message string) string {
	panic(message)
}
