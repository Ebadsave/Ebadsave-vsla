package expo.modules.ebadsavesms

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Handler
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Advert to phone contacts. The queue lives only in this file's preferences (never in the group
 * database) and is sent by a persisted Android job, so it carries on with the app closed and after
 * a restart. Item status: waiting / sending / sent / failed / unconfirmed.
 */
object Broadcast {
  private const val JOB_ID = 73001
  private const val PREFS = "ebadsave_broadcast"
  private const val MAX_RUN_MS = 8L * 60L * 1000L // Android ends a job at about 10 minutes
  private val LOCK = Any()
  private val running = AtomicBoolean(false)

  private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  private fun load(context: Context): JSONObject? =
    prefs(context).getString("state", null)?.let { try { JSONObject(it) } catch (_: Exception) { null } }

  private fun save(context: Context, state: JSONObject) {
    prefs(context).edit().putString("state", state.toString()).commit() // on disk before any send
  }

  private fun sendTimes(context: Context): List<Long> =
    (prefs(context).getString("times", "") ?: "").split(",").mapNotNull { it.toLongOrNull() }

  private fun addSendTimes(context: Context, count: Int) {
    val now = System.currentTimeMillis()
    val times = BroadcastRules.recent(sendTimes(context), now) + List(count) { now }
    prefs(context).edit().putString("times", times.joinToString(",")).commit()
  }

  private fun items(state: JSONObject): List<JSONObject> {
    val array = state.getJSONArray("items")
    return List(array.length()) { array.getJSONObject(it) }
  }

  private fun schedule(context: Context, delayMs: Long): Boolean {
    val scheduler = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as JobScheduler
    val delay = maxOf(0L, delayMs)
    val job = JobInfo.Builder(JOB_ID, ComponentName(context, BroadcastJobService::class.java))
      .setPersisted(true)
      .setMinimumLatency(delay)
      .setOverrideDeadline(delay + 60_000L)
      .build()
    return scheduler.schedule(job) == JobScheduler.RESULT_SUCCESS
  }

  /** request: {message, subId, recipients: [{name, phone}]} */
  fun start(context: Context, request: String): String {
    synchronized(LOCK) {
      if (load(context)?.optBoolean("active") == true) return "busy"
      val input = JSONObject(request)
      val message = input.getString("message")
      val recipients = input.getJSONArray("recipients")
      if (message.isBlank() || recipients.length() == 0) return "empty"
      val queue = JSONArray()
      for (i in 0 until recipients.length()) {
        val r = recipients.getJSONObject(i)
        queue.put(JSONObject().put("name", r.optString("name")).put("phone", r.getString("phone")).put("status", "waiting"))
      }
      val parts = SimSms.partCount(context, input.optInt("subId", -1), message)
      save(
        context,
        JSONObject()
          .put("id", System.currentTimeMillis())
          .put("active", true)
          .put("message", message)
          .put("subId", input.optInt("subId", -1))
          .put("parts", parts)
          .put("noNumber", input.optInt("noNumber", 0))
          .put("nextAt", System.currentTimeMillis())
          .put("problem", "")
          .put("items", queue),
      )
    }
    return if (schedule(context, 0L)) "ok" else "not_scheduled"
  }

  fun stop(context: Context) {
    synchronized(LOCK) {
      val state = load(context) ?: return
      save(context, state.put("active", false).put("stopped", true))
    }
    (context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as JobScheduler).cancel(JOB_ID)
  }

  /** Progress for the screen, as JSON. Empty string when nothing was ever sent. */
  fun status(context: Context): String {
    val state = synchronized(LOCK) { load(context) } ?: return ""
    val list = items(state)
    fun count(s: String) = list.count { it.getString("status") == s }
    val parts = state.getInt("parts")
    val waiting = count("waiting") + count("sending")
    val active = state.getBoolean("active")
    // "Force stop" removes scheduled jobs, so put it back when the app is opened again.
    if (active && !running.get()) {
      val scheduler = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as JobScheduler
      if (scheduler.getPendingJob(JOB_ID) == null) schedule(context, state.getLong("nextAt") - System.currentTimeMillis())
    }
    val total = BroadcastRules.batches(list.size, parts)
    return JSONObject()
      .put("active", active)
      .put("stopped", state.optBoolean("stopped"))
      .put("sending", running.get())
      .put("sent", count("sent"))
      .put("failed", count("failed"))
      .put("unconfirmed", count("unconfirmed"))
      .put("waiting", waiting)
      .put("noNumber", state.optInt("noNumber"))
      .put("batch", total - BroadcastRules.batches(waiting, parts))
      .put("batches", total)
      .put("nextAt", state.getLong("nextAt"))
      .put("problem", state.optString("problem"))
      .toString()
  }

  /** Marks the next contact as being sent and returns (position, phone), or null when done/stopped. */
  private fun claim(context: Context, id: Long): Pair<Int, String>? = synchronized(LOCK) {
    val state = load(context) ?: return null
    if (!state.getBoolean("active") || state.getLong("id") != id) return null
    val list = items(state)
    val index = list.indexOfFirst { it.getString("status") == "waiting" }
    if (index < 0) return null
    list[index].put("status", "sending")
    save(context, state)
    index to list[index].getString("phone")
  }

  private fun record(context: Context, id: Long, index: Int, status: String, problem: String) = synchronized(LOCK) {
    val state = load(context)
    if (state != null && state.getLong("id") == id) {
      state.getJSONArray("items").getJSONObject(index).put("status", status)
      save(context, state.put("problem", problem))
    }
  }

  /** Sends one batch on a background thread, then returns the delay until the next one (null = finished). */
  fun runBatch(context: Context, cancelled: AtomicBoolean): Long? {
    if (!running.compareAndSet(false, true)) return 60_000L
    try {
      val state = synchronized(LOCK) {
        val s = load(context) ?: return null
        if (!s.getBoolean("active")) return null
        // Left "sending" means Android killed us mid-send. Never send it twice.
        items(s).filter { it.getString("status") == "sending" }.forEach { it.put("status", "unconfirmed") }
        save(context, s)
        s
      }
      val started = System.currentTimeMillis()
      val nextAt = state.getLong("nextAt")
      if (started < nextAt) return nextAt - started

      val id = state.getLong("id")
      val message = state.getString("message")
      val subId = state.getInt("subId")
      val parts = state.getInt("parts")
      var left = BroadcastRules.messagesAllowed(sendTimes(context), started, parts)
      var failsInARow = 0
      var pause = false

      while (left > 0 && !pause && !cancelled.get() && System.currentTimeMillis() - started < MAX_RUN_MS) {
        val (index, phone) = claim(context, id) ?: break
        val latch = CountDownLatch(1)
        var outcome = "unconfirmed"
        SimSms.send(context, subId, phone, message) { outcome = it; latch.countDown() }
        latch.await(100, TimeUnit.SECONDS)
        when (outcome) {
          "sent" -> { addSendTimes(context, parts); failsInARow = 0; record(context, id, index, "sent", "") }
          "unconfirmed" -> { addSendTimes(context, parts); record(context, id, index, "unconfirmed", "") }
          // Nothing left the phone: keep the contact in the queue and try again later.
          "no_service", "radio_off", "no_permission" -> { record(context, id, index, "waiting", outcome); pause = true }
          else -> {
            failsInARow++
            record(context, id, index, "failed", "failed")
            pause = failsInARow >= BroadcastRules.MAX_FAILS_IN_A_ROW
          }
        }
        left--
        if (!pause) Thread.sleep(BroadcastRules.GAP_MS)
      }

      return synchronized(LOCK) {
        val s = load(context) ?: return null
        if (!s.getBoolean("active") || s.getLong("id") != id) return null
        if (items(s).none { it.getString("status") == "waiting" }) {
          save(context, s.put("active", false))
          return null
        }
        val now = System.currentTimeMillis()
        val next = if (pause) now + BroadcastRules.WINDOW_MS
        else BroadcastRules.nextBatchAt(sendTimes(context), now)
        save(context, s.put("nextAt", next))
        next - now
      }
    } finally {
      running.set(false)
    }
  }

  fun reschedule(context: Context, delayMs: Long) { schedule(context, delayMs) }
}

class BroadcastJobService : JobService() {
  private var cancelled = AtomicBoolean(false)

  override fun onStartJob(params: JobParameters): Boolean {
    val stop = AtomicBoolean(false)
    cancelled = stop
    val app = applicationContext
    Thread {
      val delay = try { Broadcast.runBatch(app, stop) } catch (_: Throwable) { BroadcastRules.WINDOW_MS }
      Handler(Looper.getMainLooper()).post {
        if (!stop.get()) {
          jobFinished(params, false) // finish first: scheduling the same id would cancel a running job
          if (delay != null) Broadcast.reschedule(app, delay)
        }
      }
    }.start()
    return true
  }

  override fun onStopJob(params: JobParameters): Boolean {
    cancelled.set(true)
    return true // Android runs it again later
  }
}
