package mw

import "example.com/shop/v2"

func Wrap() {
	r := shop.NewRouter()
	r.Use("wrap")
}
