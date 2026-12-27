package expo.modules.ebadsavesms

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.view.WindowManager
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject

/**
 * JS bridge for the subscription. All logic lives in BillingCore.kt (tested) and the
 * background MomoSmsReceiver; this file only moves JSON strings across.
 */
class EbadsaveSmsModule : Module() {
  private fun context(): Context =
    appContext.reactContext?.applicationContext ?: throw IllegalStateException("App context is not available.")

  private fun resultJson(r: BillingResult): String =
    JSONObject()
      .put("outcome", r.outcome.name)
      .put("amount", r.amount)
      .put("txId", r.txId)
      .put("required", r.required)
      .put("paidUntil", r.paidUntil)
      .put("members", r.members)
      .put("group", r.group)
      .toString()

  private fun rank(o: Outcome): Int = when (o) {
    Outcome.UNLOCKED -> 7
    Outcome.DUPLICATE -> 6
    Outcome.AMOUNT_TOO_LOW -> 5
    Outcome.TOO_OLD -> 4
    Outcome.NO_SNAPSHOT -> 3
    Outcome.WRONG_RECEIVER -> 2
    else -> 0
  }

  override fun definition() = ModuleDefinition {
    Name("EbadsaveSms")

    /** Everything JS needs to work out the status (trial / active / grace / locked). */
    Function("getBillingState") { ->
      val store = PrefsStore(context())
      val state = JSONObject()
        .put("trialStart", store.getLong(BillingKeys.TRIAL_START, 0L))
        .put("paidUntil", store.getLong(BillingKeys.PAID_UNTIL, 0L))
        .put("lastSeen", store.getLong(BillingKeys.LAST_SEEN, 0L))
        .put("fee", store.getLong(BillingKeys.FEE, 0L))
        .put("members", store.getLong(BillingKeys.MEMBERS, 0L))
        .put("group", store.getString(BillingKeys.GROUP) ?: "")
        .put("usedCount", BillingEngine.usedTx(store).size)
        .put("usedTx", org.json.JSONArray(BillingEngine.usedTx(store)))
        .put("openExtra", store.getLong(BillingKeys.OPEN_EXTRA, 0L))
      val extras = JSONObject()
      for (id in BillingEngine.extraIds(store)) {
        extras.put(id.toString(), GroupStore(store, id).getLong(BillingKeys.PAID_UNTIL, 0L))
      }
      state.put("extras", extras)
      val last = store.getString(BillingKeys.LAST_PAYMENT)
      if (last != null) {
        try { state.put("lastPayment", JSONObject(last)) } catch (_: Exception) {}
      }
      state.toString()
    }

    /** The app writes the fee it counted from the member register; the receiver trusts only this. */
    Function("setBillingSnapshot") { json: String ->
      val input = JSONObject(json)
      synchronized(BillingActions.LOCK) {
        val store = PrefsStore(context())
        input.optJSONObject("restore")?.let { saved ->
          val paid = mutableMapOf(0L to saved.optLong("paidUntil", 0L))
          saved.optJSONArray("extras")?.let { list ->
            for (i in 0 until list.length()) {
              val extra = list.getJSONObject(i)
              paid[extra.getLong("id")] = extra.optLong("paidUntil", 0L)
            }
          }
          val used = saved.optJSONArray("usedTx")
          BillingEngine.restore(
            store,
            saved.optLong("trialStart", 0L),
            paid,
            if (used == null) emptyList() else (0 until used.length()).map { used.getString(it) },
          )
        }
        store.putLong(BillingKeys.FEE, input.optLong("fee", 0L))
        store.putLong(BillingKeys.MEMBERS, input.optLong("members", 0L))
        store.putString(BillingKeys.GROUP, input.optString("group", ""))
        val trialStart = input.optLong("trialStart", 0L)
        if (trialStart > 0L && store.getLong(BillingKeys.TRIAL_START, 0L) <= 0L) {
          store.putLong(BillingKeys.TRIAL_START, trialStart) // set once, never moved
        }
        input.optJSONArray("extras")?.let { list ->
          val ids = mutableListOf<Long>()
          for (i in 0 until list.length()) {
            val extra = list.getJSONObject(i)
            val id = extra.getLong("id")
            val group = GroupStore(store, id)
            group.putLong(BillingKeys.FEE, extra.optLong("fee", 0L))
            group.putLong(BillingKeys.MEMBERS, extra.optLong("members", 0L))
            group.putString(BillingKeys.GROUP, extra.optString("name", ""))
            ids.add(id)
          }
          store.putString(BillingKeys.EXTRA_IDS, ids.joinToString("|"))
        }
        if (input.has("openExtra")) store.putLong(BillingKeys.OPEN_EXTRA, input.optLong("openExtra", 0L))
        store.putLong(BillingKeys.LAST_SEEN, BillingEngine.effectiveNow(store, System.currentTimeMillis()))
      }
      "ok"
    }

    /** Remembers the latest time seen so rolling the phone clock back gains nothing. */
    Function("touchClock") { ->
      synchronized(BillingActions.LOCK) {
        val store = PrefsStore(context())
        store.putLong(BillingKeys.LAST_SEEN, BillingEngine.effectiveNow(store, System.currentTimeMillis()))
      }
      "ok"
    }

    /** MANUAL BACKUP: scans the SMS inbox (last N days) for the MoMo payment and unlocks if valid. */
    AsyncFunction("verifyFromInbox") { maxAgeDays: Int ->
      val ctx = context()
      if (ctx.checkSelfPermission(Manifest.permission.READ_SMS) != PackageManager.PERMISSION_GRANTED) {
        return@AsyncFunction JSONObject().put("outcome", "NO_PERMISSION").toString()
      }
      val now = System.currentTimeMillis()
      val since = now - maxAgeDays.toLong() * BillingConfig.DAY_MS
      var best = BillingResult(Outcome.NOT_PAYMENT)
      var scanned = 0
      val cursor = ctx.contentResolver.query(
        Uri.parse("content://sms/inbox"),
        arrayOf("address", "body", "date"),
        "date >= ?",
        arrayOf(since.toString()),
        "date DESC",
      )
      cursor?.use { c ->
        val addressIdx = c.getColumnIndex("address")
        val bodyIdx = c.getColumnIndex("body")
        val dateIdx = c.getColumnIndex("date")
        while (c.moveToNext() && scanned < 300) {
          scanned++
          val address = if (addressIdx >= 0) c.getString(addressIdx) else null
          val body = if (bodyIdx >= 0) c.getString(bodyIdx) else null
          val received = if (dateIdx >= 0) c.getLong(dateIdx) else 0L
          if (address == null || body == null || !MomoParser.isAllowedSender(address)) continue
          val result = synchronized(BillingActions.LOCK) {
            BillingEngine.process(PrefsStore(ctx), address, body, received, now, maxAgeDays)
          }
          if (rank(result.outcome) > rank(best.outcome)) best = result
          if (result.outcome == Outcome.UNLOCKED) {
            BillingActions.onUnlocked(ctx, result, false)
            break
          }
        }
      }
      resultJson(best)
    }

    /** Manual unlock code: JS has checked the code; this applies the period once per code. */
    Function("grantDays") { days: Int, refId: String ->
      synchronized(BillingActions.LOCK) {
        val store = PrefsStore(context())
        if (BillingEngine.usedTx(store).contains(refId)) {
          JSONObject().put("ok", false).put("reason", "USED").toString()
        } else {
          // An unlock code pays for the group that is open.
          val account = GroupStore(store, store.getLong(BillingKeys.OPEN_EXTRA, 0L))
          val until = BillingEngine.grantPeriod(account, System.currentTimeMillis(), days)
          BillingEngine.markUsed(store, refId)
          JSONObject().put("ok", true).put("paidUntil", until).toString()
        }
      }
    }

    /** Sends one SMS through the SIM with no screen and no internet. Returns sent / no_permission / failed. */
    AsyncFunction("sendSmsDirect") { phone: String, text: String ->
      BillingActions.sendSms(context(), phone, text)
    }

    AsyncFunction("listContacts") { -> PhoneContacts.list(context()) }

    AsyncFunction("startBroadcast") { request: String -> Broadcast.start(context(), request) }

    AsyncFunction("getBroadcast") { -> Broadcast.status(context()) }

    AsyncFunction("stopBroadcast") { -> Broadcast.stop(context()) }

    AsyncFunction("listSims") { -> SimSms.listSims(context()) }

    AsyncFunction("sendSmsOnSim") { phone: String, text: String, subId: Int, promise: Promise ->
      SimSms.send(context(), subId, phone, text) { promise.resolve(it) }
    }

    /** Stops the screen sleeping while a list of SMS is being sent. */
    Function("setKeepAwake") { on: Boolean ->
      val activity = appContext.currentActivity
      activity?.runOnUiThread {
        if (on) activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      }
      "ok"
    }

    /** Older name kept so nothing that already calls it breaks. */
    AsyncFunction("sendSms") { phone: String, message: String ->
      BillingActions.sendSms(context(), phone, message)
    }
  }
}
