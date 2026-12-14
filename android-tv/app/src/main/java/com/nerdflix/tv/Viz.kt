package com.nerdflix.tv

import android.Manifest
import android.content.pm.PackageManager
import android.media.audiofx.Visualizer
import android.os.SystemClock
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.sp
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.ContextCompat
import androidx.media3.exoplayer.ExoPlayer
import kotlinx.coroutines.delay
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.pow
import kotlin.random.Random
import kotlin.math.sin

private const val BARS = 64
private val NO_GLOW = setOf("aurora", "night", "galaxy", "stars", "dancer", "cozy") + SEASONAL_VIZ

/** Music / radio visuals from the TV's own audio session (android.media.audiofx.Visualizer), so nothing comes from the server.
 *  [style] is one of VIZ_STYLES ("auto" rotates through the others). The Visualizer needs the microphone permission; if it is refused the screen simply stays as it was. */
@Composable
fun Spectrum(player: ExoPlayer, style: String = "auto", modifier: Modifier = Modifier.fillMaxSize()) {
    val ctx = LocalContext.current
    var granted by remember { mutableStateOf(ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) }
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted = it }
    val prefs = remember { ctx.getSharedPreferences("hmp", 0) }
    LaunchedEffect(Unit) { if (!granted && !prefs.getBoolean("viz_asked", false)) { prefs.edit().putBoolean("viz_asked", true).apply(); ask.launch(Manifest.permission.RECORD_AUDIO) } } // asked once, not on every start
    val level = remember { FloatArray(BARS) }
    val peak = remember { FloatArray(BARS) }
    val wave = remember { FloatArray(256) } // -1..1 waveform for the Wave style
    val rnd = remember { Random(7) }
    val star = remember { FloatArray(260 * 3) { rnd.nextFloat() * 2f - 1f }.also { a -> for (i in 0 until 260) a[i * 3 + 2] = rnd.nextFloat() } } // stars: x, y, depth
    val gal = remember { FloatArray(600 * 2) { rnd.nextFloat() } } // galaxy particles: radius, jitter
    val sky = remember { FloatArray(170 * 3) { rnd.nextFloat() } } // night stars: x, y, phase
    val shot = remember { floatArrayOf(0f, 0f, 0f) } // shooting star: x, y, life
    val cf = remember { FloatArray(140 * 5) { rnd.nextFloat() } } // birthday confetti: x, y, speed, hue, rotation
    val bal = remember { FloatArray(18 * 5) { rnd.nextFloat() }.also { for (i in 0 until 18) it[i * 5 + 1] *= 1.3f } } // balloons: x, y, size, hue, phase
    val snow = remember { FloatArray(220 * 5) { rnd.nextFloat() } } // snowflakes: x, y, speed, size, phase
    val bats = remember { FloatArray(10 * 4) { rnd.nextFloat() } } // bats: x, y, size, speed
    val hr = remember { FloatArray(40 * 5) { rnd.nextFloat() }.also { for (i in 0 until 40) it[i * 5 + 1] *= 1.2f } } // hearts: x, y, size, speed, hue
    val fwP = remember { FloatArray(1200 * 6) } // firework sparks: x, y, vx, vy, hue, life (0 = free)
    val fwR = remember { FloatArray(6 * 5) } // rockets: x, y, vy, target y, hue (0 = free)
    val fwT = remember { floatArrayOf(0f, 0f) } // last launch time, smoothed bass
    val cz = remember { FloatArray(70 * 3) { rnd.nextFloat() } } // cabin sky stars: x, y, twinkle
    val ff = remember { FloatArray(14 * 4) { rnd.nextFloat() } } // fireflies: x, y, phase, speed
    val smP = remember { FloatArray(60 * 5) } // chimney smoke puffs: x, y, radius, life (0 = free), drift
    val smT = remember { floatArrayOf(0f, 0f) } // last puff time, next ring slot
    val textMeasurer = rememberTextMeasurer()
    val dph = remember { floatArrayOf(0f) } // dancer: step phase
    var tick by remember { mutableIntStateOf(0) }
    var spin by remember { mutableFloatStateOf(0f) }
    val startedAt = remember { SystemClock.elapsedRealtime() }
    val seasonal = remember { java.util.Calendar.getInstance().let { seasonalStyles(it.get(java.util.Calendar.MONTH) + 1, it.get(java.util.Calendar.DAY_OF_MONTH)) } }
    if (!granted) return
    LaunchedEffect(player) {
        var vis: Visualizer? = null
        var session = 0
        val fft = ByteArray(1024)
        val raw = ByteArray(1024)
        try {
            while (true) {
                val id = player.audioSessionId
                if (id != session || vis == null) {
                    vis?.release(); vis = null; session = id
                    if (id != 0) vis = runCatching { Visualizer(id).apply { captureSize = fft.size; enabled = true } }.getOrNull()
                }
                if (vis != null && runCatching { vis.getFft(fft) }.getOrNull() == Visualizer.SUCCESS) {
                    // fft: [dc, nyquist, re1, im1, ...]; log-spaced bands over the lower ~16 kHz
                    val n = fft.size / 2
                    for (i in 0 until BARS) {
                        val a = max(1, (1 + (n - 2) * (i / BARS.toDouble()).pow(2.2)).toInt())
                        val b = max(a + 1, (1 + (n - 2) * ((i + 1) / BARS.toDouble()).pow(2.2)).toInt()).coerceAtMost(n - 1)
                        var s = 0f
                        for (k in a until b) s += hypot(fft[2 * k].toFloat(), fft[2 * k + 1].toFloat())
                        val v = (s / (b - a) / 90f).coerceIn(0f, 1f)
                        level[i] += (v - level[i]) * 0.5f
                        peak[i] = max(level[i], peak[i] - 0.01f)
                    }
                    if (runCatching { vis.getWaveForm(raw) }.getOrNull() == Visualizer.SUCCESS) for (i in wave.indices) wave[i] = ((raw[i * 4].toInt() and 0xFF) - 128) / 128f
                    spin += 0.004f + level[0] * 0.02f
                    tick++
                }
                delay(33)
            }
        } finally { vis?.release() }
    }
    Box(modifier) {
        Canvas(Modifier.fillMaxSize()) {
            tick // redraw on every frame
            val elapsed = SystemClock.elapsedRealtime() - startedAt
            val st = if (style == "auto") autoVizStyle(elapsed, seasonal) else style
            val now = elapsed / 1000f
            val bass = (level[0] + level[1] + level[2] + level[3]) / 4f
            val hue = 345f - bass * 40f
            var treble = 0f
            for (i in 40 until BARS) treble += level[i]
            treble /= (BARS - 40)
            fun col(h: Float, v: Float, a: Float = 1f) = Color.hsv(((h % 360f) + 360f) % 360f, 0.75f, v.coerceIn(0f, 1f), a)
            if (st != "aurora" && st != "night" && st != "galaxy" && st !in NO_GLOW) drawRect(Brush.radialGradient(listOf(col(hue, 0.9f, 0.15f + bass * 0.4f), Color.Transparent), Offset(size.width / 2, size.height * 0.85f), maxOf(size.width, size.height) * (0.35f + bass * 0.35f)))
            val cx = size.width / 2
            val cy = size.height / 2
            val m = minOf(size.width, size.height)
            when (st) {
                "mirror" -> {
                    val bw = size.width / (BARS * 2)
                    val maxH = size.height * 0.4f
                    for (i in 0 until BARS) {
                        val bh = max(3f, level[i].pow(1.3f) * maxH)
                        val c = col(hue + i * 1.6f, 0.7f + level[i] * 0.3f)
                        for (x in listOf(cx + i * bw, cx - (i + 1) * bw)) { drawRect(c, Offset(x + 1f, cy - bh), Size(bw - 2f, bh)); drawRect(c, Offset(x + 1f, cy), Size(bw - 2f, bh * 0.6f)) }
                    }
                }
                "wave" -> {
                    val path = Path()
                    for (i in wave.indices) { val x = i / (wave.size - 1f) * size.width; val y = cy + wave[i] * size.height * (0.3f + bass * 0.2f); if (i == 0) path.moveTo(x, y) else path.lineTo(x, y) }
                    drawPath(path, col(hue, 0.9f, 0.25f), style = Stroke(10f, cap = StrokeCap.Round, join = StrokeJoin.Round))
                    drawPath(path, col(hue + 20f, 1f), style = Stroke(4f, cap = StrokeCap.Round, join = StrokeJoin.Round))
                }
                "circle" -> {
                    val r0 = m * (0.17f + bass * 0.04f)
                    val len = m * 0.26f
                    for (i in 0 until BARS) {
                        val a = spin + i / BARS.toFloat() * 6.2831855f
                        val l = 3f + level[i].pow(1.3f) * len
                        drawLine(col(hue + i * 2.2f, 0.75f + level[i] * 0.25f), Offset(cx + cos(a) * r0, cy + sin(a) * r0), Offset(cx + cos(a) * (r0 + l), cy + sin(a) * (r0 + l)), strokeWidth = max(3f, 6.2831855f * r0 / BARS * 0.55f), cap = StrokeCap.Round)
                    }
                    drawCircle(col(hue, 0.85f, 0.1f + bass * 0.35f), r0 * 0.85f, Offset(cx, cy))
                }
                "rings" -> {
                    val per = BARS / 8
                    for (k in 0 until 8) {
                        var v = 0f
                        for (i in k * per until (k + 1) * per) v += level[i]
                        v /= per
                        val r = m * 0.45f * (0.15f + k * 0.1f) * (1f + v * 0.18f)
                        val start = spin * (if (k % 2 == 1) 1f else -1f) * 57.29578f
                        drawArc(col(hue + k * 22f, 0.7f + v * 0.3f, 0.35f + v * 0.6f), start, 216f + v * 144f, false, Offset(cx - r, cy - r), Size(2 * r, 2 * r), style = Stroke(3f + v * 14f, cap = StrokeCap.Round))
                    }
                }
                "stars" -> {
                    val speed = 0.004f + bass * 0.03f
                    for (i in 0 until 260) {
                        val z0 = star[i * 3 + 2]
                        var z = z0 - speed
                        if (z <= 0.03f) { star[i * 3] = rnd.nextFloat() * 2f - 1f; star[i * 3 + 1] = rnd.nextFloat() * 2f - 1f; z = 1f }
                        star[i * 3 + 2] = z
                        val x = cx + star[i * 3] / z * size.width * 0.3f
                        val y = cy + star[i * 3 + 1] / z * size.height * 0.3f
                        if (x < 0f || x > size.width || y < 0f || y > size.height) { star[i * 3 + 2] = 0f; continue }
                        val zp = z + speed * 4f
                        val x2 = cx + star[i * 3] / zp * size.width * 0.3f
                        val y2 = cy + star[i * 3 + 1] / zp * size.height * 0.3f
                        val c = col(200f + level[40 + i % 24] * 120f, 0.25f, 1f - z * 0.7f)
                        drawLine(c, Offset(x2, y2), Offset(x, y), strokeWidth = 1.5f + (1f - z) * 3f, cap = StrokeCap.Round)
                    }
                }
                "galaxy" -> {
                    drawRect(Brush.radialGradient(listOf(col(30f, 0.8f, 0.25f + bass * 0.5f), Color.Transparent), Offset(cx, cy), m * (0.25f + bass * 0.15f)))
                    val R = size.width * 0.38f
                    for (i in 0 until 600) {
                        val r = gal[i * 2].pow(0.7f)
                        val a = (i % 3) * 2.0944f + r * 5f + spin * (1.2f - r) + (gal[i * 2 + 1] - 0.5f) * 0.5f
                        val v = level[(r * (BARS - 1)).toInt()]
                        val x = cx + cos(a) * r * R
                        val y = cy + sin(a) * r * R * 0.45f
                        drawCircle(col(220f + r * 90f - v * 60f, 0.5f - r * 0.2f, 0.4f + v * 0.6f), 2f + v * 3.5f + (1f - r) * 1.5f, Offset(x, y))
                    }
                }
                "night" -> {
                    drawRect(Brush.verticalGradient(listOf(Color(0xFF050818), Color(0xFF16204A), Color(0xFF2A2F5C))))
                    for (i in 0 until 170) {
                        val tw = 0.5f + 0.5f * sin(now * 3f + sky[i * 3 + 2] * 20f)
                        drawCircle(Color.White.copy(alpha = 0.25f + 0.6f * tw), 1f + sky[i * 3 + 2] * 2f, Offset(sky[i * 3] * size.width, sky[i * 3 + 1] * size.height * 0.7f))
                    }
                    val mx = size.width * 0.8f; val my = size.height * 0.22f; val mr = m * 0.07f
                    drawCircle(Color(0x33FFF3C0), mr * (1.6f + bass * 0.5f), Offset(mx, my))
                    drawCircle(Color(0xFFFFF3C0), mr, Offset(mx, my))
                    drawCircle(Color(0xFF16204A), mr * 0.85f, Offset(mx + mr * 0.45f, my - mr * 0.15f))
                    if (shot[2] <= 0f && bass > 0.7f && rnd.nextFloat() < 0.15f) { shot[0] = rnd.nextFloat() * size.width * 0.6f; shot[1] = rnd.nextFloat() * size.height * 0.3f; shot[2] = 1f }
                    if (shot[2] > 0f) {
                        val d = (1f - shot[2]) * size.width * 0.3f
                        drawLine(Brush.linearGradient(listOf(Color.Transparent, Color.White), Offset(shot[0] + d - 120f, shot[1] + d * 0.5f - 60f), Offset(shot[0] + d, shot[1] + d * 0.5f)), Offset(shot[0] + d - 120f, shot[1] + d * 0.5f - 60f), Offset(shot[0] + d, shot[1] + d * 0.5f), strokeWidth = 3f, cap = StrokeCap.Round)
                        shot[2] -= 0.03f
                    }
                    val hill = Path().apply {
                        moveTo(0f, size.height)
                        var x = 0f
                        while (x <= size.width) { lineTo(x, size.height * 0.88f - sin(x / size.width * 6f) * size.height * 0.04f - sin(x / size.width * 17f) * size.height * 0.015f); x += 12f }
                        lineTo(size.width, size.height); close()
                    }
                    drawPath(hill, Color(0xFF03050F))
                }
                "dancer" -> {
                    drawRect(Color(0xFF07040F))
                    val u = m * 0.1f
                    val floor = size.height * 0.84f
                    var mid = 0f
                    for (i in 12 until 36) mid += level[i]
                    mid /= 24f
                    dph[0] += 0.06f + bass * 0.12f
                    val ph = dph[0]
                    val tone = hue + 200f
                    val cone = Path().apply { moveTo(cx - u * 0.4f, 0f); lineTo(cx + u * 0.4f, 0f); lineTo(cx + u * 4.2f, floor); lineTo(cx - u * 4.2f, floor); close() }
                    drawPath(cone, Brush.verticalGradient(listOf(col(tone, 1f, 0.22f + bass * 0.3f), col(tone, 0.8f, 0.06f)), startY = 0f, endY = floor))
                    drawOval(col(tone, 0.9f, 0.4f + bass * 0.4f), Offset(cx - u * (3f + bass * 1.5f), floor - u * (0.7f + bass * 0.3f)), Size(2 * u * (3f + bass * 1.5f), 2 * u * (0.7f + bass * 0.3f)), style = Stroke(3f))
                    val bw = size.width / BARS
                    for (i in 0 until BARS) { val bh = 2f + level[i] * size.height * 0.12f; drawRect(col(hue + i * 2f, 0.8f, 0.5f), Offset(i * bw + 1f, size.height - bh), Size(bw - 2f, bh)) }
                    val bounce = kotlin.math.abs(sin(ph)) * u * (0.15f + bass * 0.5f)
                    val sway = sin(ph * 0.5f)
                    val lean = sway * 0.15f
                    val hx = cx + sway * u * 0.6f
                    val hy = floor - u * 2.7f - bounce
                    val sx = hx + sin(lean) * u * 1.7f
                    val sy = hy - cos(lean) * u * 1.7f
                    val pi = 3.1415927f
                    val line = col(hue + 20f, 1f)
                    val halo = col(hue, 1f, 0.25f)
                    fun limb(p: List<Offset>) {
                        val path = Path().apply { moveTo(p[0].x, p[0].y); for (k in 1 until p.size) lineTo(p[k].x, p[k].y) }
                        drawPath(path, halo, style = Stroke(u * 0.6f, cap = StrokeCap.Round, join = StrokeJoin.Round))
                        drawPath(path, line, style = Stroke(u * 0.26f, cap = StrokeCap.Round, join = StrokeJoin.Round))
                    }
                    for (s in listOf(-1f, 1f)) {
                        val off = if (s > 0) 0f else pi
                        val a = s * 0.38f + sin(ph + off) * (0.15f + bass * 0.5f)
                        val kx = hx + sin(a) * u * 1.4f; val ky = hy + cos(a) * u * 1.4f
                        val b = a * 0.3f - max(0f, sin(ph + off)) * (0.4f + bass)
                        limb(listOf(Offset(hx, hy), Offset(kx, ky), Offset(kx + sin(b) * u * 1.4f, minOf(floor, ky + cos(b) * u * 1.4f))))
                        val ua = pi * 0.55f + sin(ph + (if (s > 0) 0f else 1.6f)) * 0.5f + mid * 1.4f
                        val ex = sx + s * sin(ua) * u * 1.1f; val ey = sy - cos(ua) * u * 1.1f
                        val fa = ua + sin(ph * 2f + s) * (0.3f + treble * 2f)
                        limb(listOf(Offset(sx, sy), Offset(ex, ey), Offset(ex + s * sin(fa) * u, ey - cos(fa) * u)))
                    }
                    limb(listOf(Offset(hx, hy), Offset(sx, sy)))
                    val head = Offset(sx + sin(lean + sin(ph) * 0.12f) * u * 0.55f, sy - u * 0.5f)
                    drawCircle(halo, u * 0.6f, head)
                    drawCircle(col(hue + 20f, 1f), u * 0.38f, head)
                }
                "birthday" -> {
                    drawRect(Brush.verticalGradient(listOf(Color(0xFF1A0B33), col(300f + bass * 30f, 0.3f + bass * 0.15f))))
                    for (i in 0 until 140) {
                        val o = i * 5
                        cf[o + 1] += (0.002f + cf[o + 2] * 0.004f) * (1f + bass * 3f)
                        if (cf[o + 1] > 1.05f) { cf[o + 1] = -0.05f; cf[o] = rnd.nextFloat() }
                        rotate(cf[o + 4] * 360f + now * 280f, Offset(cf[o] * size.width, cf[o + 1] * size.height)) { drawRect(col(cf[o + 3] * 360f, 1f), Offset(cf[o] * size.width - 4f, cf[o + 1] * size.height - 2f), Size(8f, 4f)) }
                    }
                    for (i in 0 until 18) {
                        val o = i * 5
                        val s = 0.7f + bal[o + 2] * 0.6f
                        bal[o + 1] -= 0.0012f * (1f + bass * 4f) * s
                        if (bal[o + 1] < -0.2f) { bal[o + 1] = 1.2f; bal[o] = rnd.nextFloat() }
                        val x = bal[o] * size.width + sin(now + bal[o + 4] * 6.28f) * 18f
                        val y = bal[o + 1] * size.height
                        val r = m * 0.05f * s * (1f + level[(i * 3) % BARS] * 0.4f)
                        drawLine(Color(0x59FFFFFF), Offset(x, y + r * 1.2f), Offset(x, y + r * 3.2f), strokeWidth = 1.5f)
                        drawOval(col(bal[o + 3] * 360f, 0.9f), Offset(x - r, y - r * 1.2f), Size(2 * r, 2.4f * r))
                        drawOval(Color(0x59FFFFFF), Offset(x - r * 0.55f, y - r * 0.8f), Size(r * 0.4f, r * 0.64f))
                    }
                    val floor = size.height * 0.95f
                    drawRect(Color(0xFFF48FB1), Offset(cx - m * 0.3f, floor - m * 0.12f), Size(m * 0.6f, m * 0.12f))
                    drawRect(Color(0xFFFFF4F8), Offset(cx - m * 0.3f, floor - m * 0.12f), Size(m * 0.6f, m * 0.025f))
                    drawRect(Color(0xFFFFF4F8), Offset(cx - m * 0.2f, floor - m * 0.22f), Size(m * 0.4f, m * 0.1f))
                    drawRect(Color(0xFFF8BBD0), Offset(cx - m * 0.2f, floor - m * 0.22f), Size(m * 0.4f, m * 0.02f))
                    for (i in 0 until 5) {
                        val x = cx - m * 0.16f + i * m * 0.08f
                        val top = floor - m * 0.28f
                        val fl = m * 0.035f * (1f + treble * 1.5f + 0.25f * sin(now * 14f + i * 2f))
                        drawRect(col(i * 70f, 0.9f), Offset(x - 3f, top), Size(6f, m * 0.06f))
                        drawCircle(Color(0x55FFC850), fl * 2f, Offset(x, top - fl * 0.4f))
                        drawOval(Color(0xFFFFD54F), Offset(x - fl * 0.35f, top - fl * 1.2f), Size(fl * 0.7f, fl * 1.4f))
                    }
                    val lay = textMeasurer.measure("Happy Birthday!", TextStyle(fontSize = (m * 0.09f / density).sp, fontWeight = FontWeight.Bold, color = col(now * 40f, 1f)))
                    drawText(lay, topLeft = Offset(cx - lay.size.width / 2f, size.height * 0.14f - lay.size.height / 2f))
                }
                "christmas" -> {
                    drawRect(Brush.verticalGradient(listOf(Color(0xFF050D24), Color(0xFF143A63))))
                    val base = size.height * 0.9f
                    val th = m * 0.72f
                    val top = base - th
                    for (i in 0 until 220) {
                        val o = i * 5
                        snow[o + 1] += (0.001f + snow[o + 2] * 0.003f) * (1f + bass * 3f)
                        if (snow[o + 1] > 1.02f) { snow[o + 1] = -0.02f; snow[o] = rnd.nextFloat() }
                        drawCircle(Color(0xD9FFFFFF), 1f + snow[o + 3] * 2.5f, Offset(snow[o] * size.width + sin(now + snow[o + 4] * 6.28f) * 12f, snow[o + 1] * size.height))
                    }
                    drawOval(Color(0xFFF2F6FF), Offset(cx - size.width * 0.7f, size.height * 0.88f), Size(size.width * 1.4f, size.height * 0.28f))
                    drawRect(Color(0xFF4A2C14), Offset(cx - th * 0.05f, base - th * 0.1f), Size(th * 0.1f, th * 0.1f))
                    for (k in 0 until 3) {
                        val t0 = top + k * th * 0.26f
                        val hw = th * (0.22f + 0.11f * k)
                        drawPath(Path().apply { moveTo(cx, t0); lineTo(cx + hw, t0 + th * 0.42f); lineTo(cx - hw, t0 + th * 0.42f); close() }, Color.hsv(145f, 0.6f, 0.28f + k * 0.04f))
                    }
                    for (n in 0 until 32) {
                        val yy = top + th * 0.1f + n / 32f * th * 0.8f
                        val hw = (yy - top) * 0.4f
                        val x = cx + sin(n * 2.4f) * hw * 0.85f
                        val v = level[(n * 2) % BARS]
                        val on = (0.35f + 0.65f * max(v * 1.6f, 0.5f + 0.5f * sin(now * 3f + n))).coerceAtMost(1f)
                        val h = (n * 47) % 360f
                        drawCircle(col(h, 1f, 0.25f * on), m * 0.025f * (1f + v), Offset(x, yy))
                        drawCircle(col(h, 1f, on), m * 0.011f * (1f + v * 1.5f), Offset(x, yy))
                    }
                    val sr = m * 0.045f * (1f + bass * 0.7f)
                    drawCircle(Color(0x55FFD54F), sr * 1.8f, Offset(cx, top))
                    drawPath(Path().apply { for (i in 0 until 10) { val a = -1.5707964f + i * 0.62831855f; val r = if (i % 2 == 1) sr * 0.45f else sr; if (i == 0) moveTo(cx + cos(a) * r, top + sin(a) * r) else lineTo(cx + cos(a) * r, top + sin(a) * r) }; close() }, Color(0xFFFFE066))
                    listOf(Triple(-0.34f, Color(0xFFC62828), Color(0xFFFFD54F)), Triple(0.26f, Color(0xFF1565C0), Color.White), Triple(0.4f, Color(0xFF2E7D32), Color(0xFFFFCDD2))).forEachIndexed { i, (dx, c, rb) ->
                        val s = m * (0.09f - i * 0.012f)
                        val x = cx + dx * m
                        drawRect(c, Offset(x, base - s * 0.8f), Size(s, s * 0.8f))
                        drawRect(rb, Offset(x + s * 0.43f, base - s * 0.8f), Size(s * 0.14f, s * 0.8f))
                        drawRect(rb, Offset(x, base - s * 0.45f), Size(s, s * 0.12f))
                    }
                }
                "halloween" -> {
                    drawRect(Brush.verticalGradient(listOf(Color(0xFF0D0318), Color(0xFF4A1C06))))
                    val base = size.height * 0.9f
                    val mx = size.width * 0.2f; val my = size.height * 0.22f; val mr = m * 0.12f
                    drawCircle(Brush.radialGradient(listOf(Color(0x66FFAA3C), Color.Transparent), Offset(mx, my), mr * 3f), mr * 3f, Offset(mx, my))
                    drawCircle(Color(0xFFFFB74D), mr, Offset(mx, my))
                    val dark = Color(0xFF06020C)
                    for (i in 0 until 10) {
                        val o = i * 4
                        bats[o] += (0.0008f + bats[o + 3] * 0.0012f) * (1f + bass * 2.5f)
                        if (bats[o] > 1.1f) { bats[o] = -0.1f; bats[o + 1] = rnd.nextFloat() }
                        val x = bats[o] * size.width
                        val y = (0.1f + bats[o + 1] * 0.45f) * size.height + sin(now * 2f + i) * 14f
                        val f = sin(now * 11f + i) * 0.8f
                        val s = m * 0.04f * (0.6f + bats[o + 2] * 0.8f)
                        drawOval(dark, Offset(x - s * 0.35f, y - s * 0.5f), Size(s * 0.7f, s))
                        for (d in listOf(-1f, 1f)) drawPath(Path().apply { moveTo(x, y); quadraticBezierTo(x + d * s, y - s * (0.9f + f), x + d * s * 2f, y - s * 0.2f * f + s * 0.3f); quadraticBezierTo(x + d * s, y + s * 0.2f, x, y + s * 0.3f); close() }, dark)
                    }
                    drawPath(Path().apply { moveTo(0f, size.height); var x = 0f; while (x <= size.width) { lineTo(x, base + m * 0.03f - sin(x / size.width * 6f + 1f) * size.height * 0.03f); x += 12f }; lineTo(size.width, size.height); close() }, Color(0xFF04010A))
                    for ((tx, d) in listOf(0.08f to 1f, 0.93f to -1f)) {
                        drawLine(dark, Offset(tx * size.width, base), Offset(tx * size.width + d * 10f, base - m * 0.4f), strokeWidth = 8f)
                        for ((a, b) in listOf(0.15f to 0.1f, 0.28f to -0.12f, 0.36f to 0.1f)) drawLine(dark, Offset(tx * size.width + d * 8f, base - m * a * 1.2f), Offset(tx * size.width + d * 8f + b * m, base - m * a * 1.2f - m * 0.12f), strokeWidth = 4f)
                    }
                    val pr = m * 0.2f
                    val py = base - pr * 0.55f
                    val flick = 0.65f + bass * 0.35f + 0.08f * sin(now * 17f)
                    drawCircle(Brush.radialGradient(listOf(Color(0xFFFF961E).copy(alpha = 0.5f * flick), Color.Transparent), Offset(cx, py), pr * 2.4f), pr * 2.4f, Offset(cx, py))
                    for (dx in listOf(-0.45f, 0.45f)) drawOval(Color(0xFFE65100), Offset(cx + dx * pr - pr * 0.6f, py - pr * 0.85f), Size(pr * 1.2f, pr * 1.7f))
                    drawOval(Color(0xFFEF6C00), Offset(cx - pr * 0.7f, py - pr * 0.9f), Size(pr * 1.4f, pr * 1.8f))
                    drawRect(Color(0xFF2E4A1A), Offset(cx - pr * 0.08f, py - pr * 1.05f), Size(pr * 0.16f, pr * 0.25f))
                    val glow = Color(0xFFFFD646).copy(alpha = flick.coerceAtMost(1f))
                    for (d in listOf(-1f, 1f)) drawPath(Path().apply { moveTo(cx + d * pr * 0.45f, py - pr * 0.15f); lineTo(cx + d * pr * 0.15f, py - pr * 0.15f); lineTo(cx + d * pr * 0.3f, py - pr * 0.45f); close() }, glow)
                    drawPath(Path().apply { moveTo(cx - pr * 0.5f, py + pr * 0.2f); for (i in 0..8) lineTo(cx - pr * 0.5f + i * pr * 0.125f, py + pr * (if (i % 2 == 1) 0.2f else 0.4f + treble * 0.4f)); close() }, glow)
                }
                "fireworks" -> {
                    drawRect(Color(0xFF02030A))
                    if (now - fwT[0] > 0.5f && (bass > fwT[1] + 0.1f || now - fwT[0] > 2f)) {
                        for (r in 0 until 6) if (fwR[r * 5 + 4] == 0f) { fwR[r * 5] = size.width * (0.15f + rnd.nextFloat() * 0.7f); fwR[r * 5 + 1] = size.height; fwR[r * 5 + 2] = -size.height * (0.012f + rnd.nextFloat() * 0.004f); fwR[r * 5 + 3] = size.height * (0.15f + rnd.nextFloat() * 0.3f); fwR[r * 5 + 4] = 1f + rnd.nextFloat() * 359f; fwT[0] = now; break }
                    }
                    fwT[1] = bass * 0.5f + fwT[1] * 0.5f
                    for (r in 0 until 6) {
                        if (fwR[r * 5 + 4] == 0f) continue
                        fwR[r * 5 + 1] += fwR[r * 5 + 2]
                        drawCircle(col(fwR[r * 5 + 4], 1f), 3f, Offset(fwR[r * 5], fwR[r * 5 + 1]))
                        if (fwR[r * 5 + 1] <= fwR[r * 5 + 3]) {
                            val n = 50 + (bass * 70f).toInt()
                            var made = 0
                            for (p in 0 until 1200) { if (made >= n) break; if (fwP[p * 6 + 5] <= 0f) { val a = rnd.nextFloat() * 6.2831855f; val sp = (0.3f + rnd.nextFloat()) * size.height * (0.004f + bass * 0.004f); fwP[p * 6] = fwR[r * 5]; fwP[p * 6 + 1] = fwR[r * 5 + 1]; fwP[p * 6 + 2] = cos(a) * sp; fwP[p * 6 + 3] = sin(a) * sp; fwP[p * 6 + 4] = fwR[r * 5 + 4] + rnd.nextFloat() * 40f; fwP[p * 6 + 5] = 1f; made++ } }
                            fwR[r * 5 + 4] = 0f
                        }
                    }
                    for (p in 0 until 1200) {
                        val o = p * 6
                        if (fwP[o + 5] <= 0f) continue
                        fwP[o] += fwP[o + 2]; fwP[o + 1] += fwP[o + 3]; fwP[o + 3] += size.height * 0.00006f; fwP[o + 2] *= 0.985f; fwP[o + 5] -= 0.012f
                        if (fwP[o + 5] > 0f) drawCircle(col(fwP[o + 4], 0.75f + fwP[o + 5] * 0.25f, fwP[o + 5]), 1f + fwP[o + 5] * 2f, Offset(fwP[o], fwP[o + 1]), blendMode = BlendMode.Plus)
                    }
                    for (i in 0 until 28) { val bw = size.width / 28f; val bh = size.height * (0.06f + 0.08f * kotlin.math.abs(sin(i * 12.9f))) * (1f + level[i] * 0.3f); drawRect(Color(0xFF010208), Offset(i * bw, size.height - bh), Size(bw - 2f, bh)) }
                    val lay = textMeasurer.measure("Happy New Year", TextStyle(fontSize = (m * 0.05f / density).sp, color = Color(0x99FFE6A0)))
                    drawText(lay, topLeft = Offset(cx - lay.size.width / 2f, size.height * 0.1f))
                }
                "hearts" -> {
                    drawRect(Brush.verticalGradient(listOf(Color(0xFF2B0518), Color.hsv(335f, 0.7f, 0.3f + bass * 0.2f))))
                    fun heart(c: Color, x: Float, y: Float, s: Float) = drawPath(Path().apply { moveTo(x, y + s * 0.35f); cubicTo(x - s * 1.1f, y - s * 0.4f, x - s * 0.5f, y - s * 1.1f, x, y - s * 0.45f); cubicTo(x + s * 0.5f, y - s * 1.1f, x + s * 1.1f, y - s * 0.4f, x, y + s * 0.35f); close() }, c)
                    for (i in 0 until 40) {
                        val o = i * 5
                        hr[o + 1] -= (0.0008f + hr[o + 3] * 0.0018f) * (1f + bass * 3f)
                        if (hr[o + 1] < -0.1f) { hr[o + 1] = 1.1f; hr[o] = rnd.nextFloat() }
                        val heartHue = (340f + hr[o + 4] * 30f) % 360f
                        heart(Color.hsv(heartHue, 0.85f, 0.65f + level[i % BARS] * 0.3f, 0.75f), hr[o] * size.width + sin(now + i) * 16f, hr[o + 1] * size.height, m * 0.03f * (0.5f + hr[o + 2]) * (1f + level[i % BARS] * 0.8f))
                    }
                    val k = 1f + bass * 0.35f + 0.04f * sin(now * 5f)
                    heart(Color(0x44FF2D6F), cx, cy, m * 0.36f * k)
                    heart(Color(0xFFE91E63), cx, cy, m * 0.3f * k)
                    drawOval(Color(0x40FFFFFF), Offset(cx - m * 0.155f * k, cy - m * 0.21f * k), Size(m * 0.07f * k, m * 0.12f * k))
                }
                "cozy" -> {
                    val ground = size.height * 0.66f
                    val riverTop = size.height * 0.76f
                    val riverH = size.height - riverTop
                    drawRect(Brush.verticalGradient(listOf(Color(0xFF070B1F), Color(0xFF22345A)), endY = ground))
                    for (i in 0 until 70) drawRect(Color.White.copy(alpha = 0.3f + 0.4f * kotlin.math.abs(sin(now * (1f + cz[i * 3 + 2] * 3f) * 0.5f + cz[i * 3 + 2] * 6.28f))), Offset(cz[i * 3] * size.width, cz[i * 3 + 1] * size.height * 0.5f), Size(1.6f, 1.6f))
                    val mx = size.width * 0.8f; val my = size.height * 0.17f; val mr = m * 0.05f
                    drawCircle(Brush.radialGradient(listOf(Color(0x66FFF5D2), Color.Transparent), Offset(mx, my), mr * 4f), mr * 4f, Offset(mx, my))
                    drawCircle(Color(0xFFFFF6D6), mr, Offset(mx, my))
                    drawPath(Path().apply { moveTo(0f, ground); var x = 0f; while (x <= size.width) { lineTo(x, ground - m * 0.12f - sin(x / size.width * 4f + 0.5f) * m * 0.06f - sin(x / size.width * 11f) * m * 0.015f); x += 14f }; lineTo(size.width, ground); close() }, Color(0xFF101A33))
                    drawRect(Color(0xFF0A1020), Offset(0f, ground - 2f), Size(size.width, riverTop - ground + 4f))
                    val bx = size.width * 0.32f; val cw = m * 0.46f; val ch = m * 0.24f
                    val by = ground + (riverTop - ground) * 0.5f
                    val wx = bx + cw * 0.14f; val wy = by - ch * 0.78f; val ww = cw * 0.34f; val wh = ch * 0.5f
                    val flick = 0.85f + 0.15f * sin(now * 13f) * (0.5f + treble) + bass * 0.2f
                    drawCircle(Brush.radialGradient(listOf(Color(0xFFFFAA3C).copy(alpha = (0.28f * flick).coerceIn(0f, 1f)), Color.Transparent), Offset(wx + ww / 2, wy + wh / 2), m * 0.5f), m * 0.5f, Offset(wx + ww / 2, wy + wh / 2))
                    drawRect(Color(0xFF3A2214), Offset(bx, by - ch), Size(cw, ch))
                    for (k in 1 until 6) drawLine(Color(0x59000000), Offset(bx, by - ch + k * ch / 6f), Offset(bx + cw, by - ch + k * ch / 6f), strokeWidth = 1f)
                    val chx = bx + cw * 0.74f
                    drawRect(Color(0xFF4A3A36), Offset(chx, by - ch - ch * 0.75f), Size(cw * 0.1f, ch * 0.75f))
                    drawPath(Path().apply { moveTo(bx - cw * 0.08f, by - ch); lineTo(bx + cw * 0.5f, by - ch - ch * 0.8f); lineTo(bx + cw * 1.08f, by - ch); close() }, Color(0xFF25140C))
                    drawRect(Color(0xFF3A2E2B), Offset(chx - 3f, by - ch - ch * 0.8f), Size(cw * 0.1f + 6f, 5f))
                    drawRect(Color(0xFFFFAA46).copy(alpha = flick.coerceIn(0f, 1f)), Offset(wx, wy), Size(ww, wh))
                    drawRect(Color(0xFF6B3F1E), Offset(wx, wy + wh * 0.68f), Size(ww, wh * 0.06f))
                    for (dx in listOf(0.2f, 0.8f)) drawOval(Color(0xFFFFF4E0), Offset(wx + ww * dx - ww * 0.12f, wy + wh * 0.66f - wh * 0.04f), Size(ww * 0.24f, wh * 0.08f))
                    for (dx in listOf(0.12f, 0.88f)) { drawCircle(Color(0xFF3A1C0C), ww * 0.09f, Offset(wx + ww * dx, wy + wh * 0.4f)); drawRect(Color(0xFF3A1C0C), Offset(wx + ww * dx - ww * 0.08f, wy + wh * 0.48f), Size(ww * 0.16f, wh * 0.2f)) }
                    val cfl = wh * 0.11f * (1f + 0.3f * sin(now * 15f) + treble)
                    drawRect(Color.White, Offset(wx + ww * 0.48f, wy + wh * 0.5f), Size(ww * 0.04f, wh * 0.18f))
                    drawOval(Color(0xFFFFE08A), Offset(wx + ww / 2 - ww * 0.03f, wy + wh * 0.46f - cfl * 0.7f), Size(ww * 0.06f, cfl * 1.4f))
                    drawRect(Color(0xFF1A0F08), Offset(wx + ww / 2 - 1f, wy), Size(2f, wh)); drawRect(Color(0xFF1A0F08), Offset(wx, wy + wh / 2), Size(ww, 2f))
                    drawRect(Color(0xFF1A0F08), Offset(wx, wy), Size(ww, wh), style = Stroke(3f))
                    drawRect(Color(0xFF24140B), Offset(bx + cw * 0.62f, by - ch * 0.62f), Size(cw * 0.16f, ch * 0.62f))
                    drawRect(Color(0xFFFFB450).copy(alpha = (0.2f * flick).coerceIn(0f, 1f)), Offset(bx + cw * 0.62f, by - ch * 0.62f), Size(cw * 0.16f, ch * 0.62f))
                    // chimney smoke: ring buffer of 60 puffs (x, y, radius, life, drift)
                    if (now - smT[0] > 0.14f - bass * 0.08f) {
                        val s = smT[1].toInt() % 60 * 5
                        smP[s] = chx + cw * 0.05f; smP[s + 1] = by - ch - ch * 0.8f; smP[s + 2] = m * 0.012f; smP[s + 3] = 1f; smP[s + 4] = rnd.nextFloat() * 2f - 1f
                        smT[0] = now; smT[1] += 1f
                    }
                    for (i in 0 until 60) {
                        val o = i * 5
                        if (smP[o + 3] <= 0f) continue
                        smP[o + 1] -= m * (0.0012f + bass * 0.004f); smP[o] += sin(now + smP[o + 4] * 3f) * 0.4f + 0.5f; smP[o + 2] += m * 0.0004f; smP[o + 3] -= 0.006f
                        if (smP[o + 3] > 0f) drawCircle(Color(0xFFCDD2E1).copy(alpha = smP[o + 3] * 0.22f), smP[o + 2], Offset(smP[o], smP[o + 1]))
                    }
                    for ((tx, ts) in listOf(0.06f to 1f, 0.13f to 0.7f, 0.88f to 0.9f, 0.95f to 1.1f)) {
                        val x = tx * size.width; val th = m * 0.3f * ts
                        for (k in 0 until 3) { val y0 = ground + 8f - th + k * th * 0.28f; val hw = th * (0.14f + 0.08f * k); drawPath(Path().apply { moveTo(x, y0); lineTo(x + hw, y0 + th * 0.36f); lineTo(x - hw, y0 + th * 0.36f); close() }, Color(0xFF050A14)) }
                        drawRect(Color(0xFF050A14), Offset(x - 3f, ground), Size(6f, 14f))
                    }
                    drawRect(Brush.verticalGradient(listOf(Color(0xFF0B1A33), Color(0xFF16385A)), startY = riverTop, endY = size.height), Offset(0f, riverTop), Size(size.width, riverH))
                    for (k in 0 until 11) {
                        val y = riverTop + riverH * (k / 11f).pow(1.4f) + 4f
                        val a = max(0f, 0.38f - k * 0.025f)
                        drawRect(Color(0xFFFFAA46).copy(alpha = (a * flick).coerceIn(0f, 1f)), Offset(wx + ww / 2 + sin(now * 2f + k) * (4f + k * 3f) - ww * 0.4f, y), Size(ww * 0.8f * (1f - k * 0.04f), 3f))
                        drawRect(Color(0xFFFFF6D6).copy(alpha = a * 0.8f), Offset(mx + sin(now * 1.6f + k) * (3f + k * 2f) - mr, y), Size(mr * 2f, 2f))
                    }
                    for (j in 0 until 14) {
                        val y = riverTop + riverH * (j / 14f).pow(1.5f) + 6f
                        val amp = 1.5f + level[(j * 4) % BARS] * 7f * (1f + j * 0.15f)
                        drawPath(Path().apply { var x = 0f; while (x <= size.width) { val yy = y + sin(x * 0.02f - now * (1f + j * 0.12f) + j) * amp; if (x == 0f) moveTo(x, yy) else lineTo(x, yy); x += 10f } }, Color(0xFFBED7FF).copy(alpha = (0.1f + level[(j * 4) % BARS] * 0.35f).coerceIn(0f, 1f)), style = Stroke(1.5f))
                    }
                    for (i in 0 until 14) {
                        val x = ff[i * 4] * size.width + sin(now * (0.4f + ff[i * 4 + 3]) + ff[i * 4 + 2] * 6.28f) * 24f
                        val y = (0.55f + ff[i * 4 + 1] * 0.3f) * size.height + cos(now * (0.4f + ff[i * 4 + 3]) * 0.8f + ff[i * 4 + 2] * 6.28f) * 12f
                        val a = (max(0f, sin(now * 1.5f + ff[i * 4 + 2] * 6.28f)) * (0.5f + treble)).coerceIn(0f, 1f)
                        drawCircle(Brush.radialGradient(listOf(Color(0xFFDCFF78).copy(alpha = a), Color.Transparent), Offset(x, y), 12f), 12f, Offset(x, y))
                    }
                }
                "aurora" -> {
                    val third = BARS / 3
                    for (k in 0 until 3) {
                        var v = 0f
                        for (i in k * third until (k + 1) * third) v += level[i]
                        v /= third
                        val base = size.height * (0.7f - k * 0.15f)
                        val amp = size.height * (0.04f + v * 0.22f)
                        val path = Path().apply {
                            moveTo(0f, size.height)
                            var x = 0f
                            while (x <= size.width) { lineTo(x, base + sin(x / size.width * (3 + k * 2) * 3.1415927f + spin * (2 + k)) * amp + sin(x / size.width * 9f + spin * 3f) * amp * 0.3f); x += 8f }
                            lineTo(size.width, size.height)
                            close()
                        }
                        drawPath(path, Brush.verticalGradient(listOf(col(hue + 120f - k * 70f, 0.9f, 0.25f + v * 0.45f), Color.Transparent), startY = base - amp, endY = size.height), blendMode = BlendMode.Plus)
                    }
                }
                else -> {
                    val bw = size.width / BARS
                    val maxH = size.height * 0.5f
                    for (i in 0 until BARS) {
                        val bh = max(3f, level[i].pow(1.4f) * maxH)
                        drawRect(col(hue + i * 1.2f, 0.7f + level[i] * 0.3f), Offset(i * bw + 2f, size.height - bh), Size(bw - 4f, bh))
                        drawRect(Color(0x99FFFFFF), Offset(i * bw + 2f, size.height - peak[i].pow(1.4f) * maxH - 8f), Size(bw - 4f, 3f))
                    }
                }
            }
        }
    }
}
