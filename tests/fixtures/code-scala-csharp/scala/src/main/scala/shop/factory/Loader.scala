package shop
package factory

trait Loader {
  def loadString(text: String): Text = Text(text)
}
