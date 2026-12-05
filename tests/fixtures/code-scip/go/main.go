package main

import "example.com/toy/shape"

type Greeter struct{ name string }

func NewGreeter(name string) *Greeter { return &Greeter{name: name} }

func (g *Greeter) Greet() string { return "hi " + g.name }

func helper() int { return len("x") }

func main() {
	g := NewGreeter("a")
	g.Greet()
	helper()
	s := shape.Square{Side: 2}
	_ = s.Area()
	f := func() {}
	f()
}
