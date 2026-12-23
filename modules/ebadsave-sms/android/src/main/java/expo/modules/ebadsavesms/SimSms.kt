package expo.modules.ebadsavesms

import android.Manifest
import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.telephony.SmsManager
import android.telephony.SubscriptionManager
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/** Bulk SMS on a chosen SIM, reporting what the network actually did with each message. */
object SimSms {
  private const val TIMEOUT_MS = 90_000L
  private val counter = AtomicInteger()

  private fun granted(context: Context, permission: String) =
    context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

  /** JSON list of the SIMs in the phone. Empty when READ_PHONE_STATE is not allowed. */
  fun listSims(context: Context): String {
    val result = JSONArray()
    if (!granted(context, Manifest.permission.READ_PHONE_STATE)) return result.toString()
    try {
      val subscriptions = context.getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE) as SubscriptionManager
      subscriptions.activeSubscriptionInfoList?.sortedBy { it.simSlotIndex }?.forEach {
        result.put(
          JSONObject()
            .put("subId", it.subscriptionId)
            .put("slot", it.simSlotIndex)
            .put("name", (it.carrierName ?: it.displayName ?: "SIM").toString()),
        )
      }
    } catch (_: SecurityException) {
      // Permission withdrawn between the check and the call.
    }
    return result.toString()
  }

  @Suppress("DEPRECATION")
  private fun managerFor(context: Context, subId: Int): SmsManager {
    if (Build.VERSION.SDK_INT >= 31) {
      val base = context.getSystemService(SmsManager::class.java)
      return if (subId < 0) base else base.createForSubscriptionId(subId)
    }
    return if (subId < 0) SmsManager.getDefault() else SmsManager.getSmsManagerForSubscriptionId(subId)
  }

  /** How many SMS one message of this text is billed as. */
  fun partCount(context: Context, subId: Int, text: String): Int =
    try { managerFor(context, subId).divideMessage(text).size } catch (_: Throwable) { 1 }

  private fun failureName(code: Int): String = when (code) {
    SmsManager.RESULT_ERROR_NO_SERVICE -> "no_service"
    SmsManager.RESULT_ERROR_RADIO_OFF -> "radio_off"
    else -> "failed"
  }

  /**
   * subId < 0 means the phone's default SMS SIM. onResult is called exactly once with
   * sent / no_permission / no_service / radio_off / failed / unconfirmed.
   */
  fun send(context: Context, subId: Int, phone: String, text: String, onResult: (String) -> Unit) {
    if (!granted(context, Manifest.permission.SEND_SMS)) {
      onResult("no_permission")
      return
    }
    val handler = Handler(Looper.getMainLooper())
    val finished = AtomicBoolean(false)
    var receiver: BroadcastReceiver? = null
    var timeout: Runnable? = null

    fun finish(outcome: String) {
      if (!finished.compareAndSet(false, true)) return
      timeout?.let { handler.removeCallbacks(it) }
      receiver?.let { try { context.unregisterReceiver(it) } catch (_: Exception) {} }
      onResult(outcome)
    }

    try {
      val manager = managerFor(context, subId)
      val parts = manager.divideMessage(text)
      val action = "${context.packageName}.SMS_SENT.${System.currentTimeMillis()}.${counter.incrementAndGet()}"
      var remaining = parts.size
      var outcome = "sent"

      val sentReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
          if (resultCode != Activity.RESULT_OK) outcome = failureName(resultCode)
          remaining -= 1
          if (remaining <= 0) finish(outcome)
        }
      }
      if (Build.VERSION.SDK_INT >= 33) {
        context.registerReceiver(sentReceiver, IntentFilter(action), Context.RECEIVER_NOT_EXPORTED)
      } else {
        context.registerReceiver(sentReceiver, IntentFilter(action))
      }
      receiver = sentReceiver
      timeout = Runnable { finish("unconfirmed") }.also { handler.postDelayed(it, TIMEOUT_MS) }

      val sentIntents = ArrayList<PendingIntent>()
      for (i in parts.indices) {
        sentIntents.add(
          PendingIntent.getBroadcast(
            context, i, Intent(action).setPackage(context.packageName),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_ONE_SHOT,
          ),
        )
      }
      if (parts.size <= 1) {
        manager.sendTextMessage(phone, null, text, sentIntents[0], null)
      } else {
        manager.sendMultipartTextMessage(phone, null, parts, sentIntents, null)
      }
    } catch (_: Throwable) {
      finish("failed")
    }
  }
}
