package greet

import (
	gocontext "context"
	"errors"
	"time"
)

func Greet(_ gocontext.Context, name string) string {
	return "Hello, " + name + "!"
}

type Address struct {
	City string `json:"city"`
}

type Person struct {
	Name    string   `json:"name"`
	Tags    []string `json:"tags"`
	Address *Address `json:"address"`
}

func Describe(_ gocontext.Context, name string) Person {
	return Person{Name: name, Tags: []string{"gopher"}, Address: &Address{City: "Lisbon"}}
}

// Sleep returns after ms milliseconds, or when ctx is done.
func Sleep(ctx gocontext.Context, ms int) error {
	select {
	case <-time.After(time.Duration(ms) * time.Millisecond):
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func PayloadSize(_ gocontext.Context, payload string) int {
	return len(payload)
}

func Refuse(_ gocontext.Context, reason string) (string, error) {
	return "", errors.New("Go refused: " + reason)
}

func Explode(_ gocontext.Context, message string) string {
	panic(message)
}
