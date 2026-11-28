package sample

import (
	"fmt"
	str "strings"
)

// Add adds two ints.
// It is simple.
func Add(a, b int) int {
	return helper(a) + b
}

// Point is a point.
type Point struct {
	X int
}

type Shape interface {
	Area() float64
}

// Area of a point.
func (p *Point) Area() float64 {
	fmt.Println(str.ToUpper("x"))
	return 0
}

const Max = 3
