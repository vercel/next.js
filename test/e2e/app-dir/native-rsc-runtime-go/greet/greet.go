package greet

import "errors"

func Greet(name string) string {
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

func Describe(name string) Person {
	return Person{Name: name, Tags: []string{"gopher"}, Address: &Address{City: "Lisbon"}}
}

func Refuse(reason string) (string, error) {
	return "", errors.New("Go refused: " + reason)
}

func Explode(message string) string {
	panic(message)
}
