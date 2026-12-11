package greet

import (
	gocontext "context"
	"errors"
	"sync"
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

type rendezvousSlot struct {
	firstVal  string
	secondVal chan string
}

var (
	rendezvousMu    sync.Mutex
	rendezvousSlots = map[string]*rendezvousSlot{}
)

// Rendezvous waits for a second concurrent call with the same key and swaps
// their values. Both calls can only complete if the JS thread isn't blocked by
// the first call and both Go calls execute concurrently.
func Rendezvous(ctx gocontext.Context, key string, value string) (string, error) {
	rendezvousMu.Lock()
	if slot, waiting := rendezvousSlots[key]; waiting {
		delete(rendezvousSlots, key)
		rendezvousMu.Unlock()
		slot.secondVal <- value
		return slot.firstVal, nil
	}
	slot := &rendezvousSlot{
		firstVal:  value,
		secondVal: make(chan string, 1),
	}
	rendezvousSlots[key] = slot
	rendezvousMu.Unlock()

	select {
	case peer := <-slot.secondVal:
		return peer, nil
	case <-time.After(5 * time.Second):
		rendezvousMu.Lock()
		if rendezvousSlots[key] == slot {
			delete(rendezvousSlots, key)
		}
		rendezvousMu.Unlock()
		return "", errors.New("timed out waiting for concurrent Rendezvous peer")
	case <-ctx.Done():
		rendezvousMu.Lock()
		if rendezvousSlots[key] == slot {
			delete(rendezvousSlots, key)
		}
		rendezvousMu.Unlock()
		return "", ctx.Err()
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
