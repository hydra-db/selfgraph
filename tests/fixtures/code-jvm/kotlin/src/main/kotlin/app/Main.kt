package app

import app.util.AligningHelper
import app.util.Formatter
import app.util.shout

class Builder {
  fun newParagraph(): Int = 1

  fun build(text: String): Int {
    fun newParagraph(level: Int): Int = level
    newParagraph(2)
    newParagraph()
    val helper = AligningHelper(text)
    helper.align()
    if (!check(text)) return 0
    text.shout()
    label(2)
    return Formatter.format(text).length
  }

  fun check(text: String): Boolean = text.isEmpty()
}

fun label(name: String): String = name

fun label(size: Int): Int = size
