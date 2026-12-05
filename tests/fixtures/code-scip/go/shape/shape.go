package shape

type Square struct{ Side int }

func (s Square) Area() int { return s.Side * s.Side }
