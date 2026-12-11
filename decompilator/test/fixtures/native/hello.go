// Fixture for the native tests: a Go program with a named function and a method.
package main

import (
	"fmt"
	"os"
)

type Counter struct{ total int }

//go:noinline
func (c *Counter) AddText(text string) { c.total += computeChecksum(text) }

//go:noinline
func computeChecksum(text string) int {
	sum := 0
	for i := 0; i < len(text); i++ {
		sum = (sum*31 + int(text[i])) % 65521
	}
	return sum
}

func main() {
	input := "decompilator"
	if len(os.Args) > 1 {
		input = os.Args[1]
	}
	c := &Counter{}
	c.AddText(input)
	fmt.Printf("checksum(%s) = %d\n", input, computeChecksum(input))
	fmt.Println(c.total)
}
