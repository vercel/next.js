package compute

import (
	"context"
	"fmt"
	"time"
)

type Input struct {
	Name  string `json:"name"`
	Delay int    `json:"delay"`
}

type Output struct {
	Greeting string `json:"greeting"`
	Length   int    `json:"length"`
}

func Greet(ctx context.Context, input Input) (Output, error) {
	if input.Delay > 0 {
		time.Sleep(time.Duration(input.Delay) * time.Millisecond)
	}
	if input.Name == "fail" {
		return Output{}, fmt.Errorf("rejected name: %s", input.Name)
	}
	msg := fmt.Sprintf("Hello from Go, %s!", input.Name)
	return Output{Greeting: msg, Length: len(msg)}, nil
}
