package shop

trait Plain {
  def render(): String = "plain"
}

trait Fancy {
  def render(): String = "fancy"
}

class Page extends Plain with Fancy {
  def show(): String = render()
}
