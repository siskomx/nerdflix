package com.nerdflix.tv

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** Shared design values are measured on the 1920 × 1080 reference canvas. */
internal object TvDesign {
    private val tokens = checkNotNull(javaClass.getResourceAsStream("/design.json"))
        .bufferedReader().use { Json.parseToJsonElement(it.readText()).jsonObject }

    init { check(tokens.getValue("version").jsonPrimitive.int == 1) }

    private fun token(group: String, key: String) = tokens.getValue(group).jsonObject.getValue(key).jsonPrimitive
    private fun color(key: String) = Color(0xff000000L or token("colors", key).content.removePrefix("#").toLong(16))
    private fun space(key: String) = (token("layout", key).int / 2f).dp
    private fun type(key: String) = (token("type", key).int / 2f).sp

    val background = color("background")
    val surface = color("surface")
    val raised = color("raised")
    val text = color("text")
    val secondary = color("secondary")
    val accent = color("accent")
    val positive = color("positive")
    val gutter = space("gutter")
    val gap = space("gap")
    val radius = space("radius")
    val ringWidth = space("ringWidth")
    val header = space("header")
    val title = type("title")
    val section = type("section")
    val body = type("body")
    val caption = type("caption")
    val focusDelay = token("motion", "focusDelay").int.toLong()
    val transition = token("motion", "transition").int
}
