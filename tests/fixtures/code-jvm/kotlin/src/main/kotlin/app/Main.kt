package app

import app.util.AligningHelper
import app.util.Formatter
import app.util.shout

class Builder {
  fun newParagraph(): Int = 1

  fun pad(width: Int): Int = width

  fun indent(): Int = 0

  fun build(text: String): Int {
    fun newParagraph(level: Int): Int = level
    newParagraph(2)
    newParagraph()
    pad(1)
    fun pad(width: Int): Int = width + 1
    indent(4)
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

fun AligningHelper.indent(width: Int): Int = width
