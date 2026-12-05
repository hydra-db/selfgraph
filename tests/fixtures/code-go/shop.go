package shop

type Router struct{ name string }

func NewRouter() *Router { return &Router{} }

func (r *Router) Use(name string) { r.name = name }

type writer struct{}

func (w *writer) flush() {}

type fancy struct {
	*writer
}

func Load(in interface{}) {
	c := in.(*Router)
	c.Use("load")
	f := &fancy{}
	f.writer.flush()
	f.flush()
	w := new(writer)
	w.flush()
}

func Each(rs ...*Router) {
	for _, r := range rs {
		r.Use("each")
	}
}
