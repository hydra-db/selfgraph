package shop

case class Text(value: String) {
  def size(): Int = value.length
}

object Text {
  def empty(): Text = Text("")
}
