package shop

class XmlTest {
  def run(): Int = {
    val node = Xml.loadString("a")
    Text.empty()
    node match {
      case t: Text => t.size()
    }
  }
}
