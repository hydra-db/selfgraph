from .core import App, either, make_base, pair, register


class Mixed(make_base()):
    def run(self):
        return self.ping()


def use(app: App, handler):
    app.get("/", lambda c: c.render())
    handler(lambda c: c.render())
    ctx, base = pair()
    ctx.render()
    base.ping()
    first, *rest = pair()
    return first.render()


def extra():
    x, y = either()
    x.render()
    register(print, lambda c: c.render())
