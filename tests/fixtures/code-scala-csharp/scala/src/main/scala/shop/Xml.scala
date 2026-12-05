package shop

import factory.Loader

object Xml extends Loader {
  def load(text: String): Text = loadString(text)
}
