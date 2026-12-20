package expo.modules.ebadsavesms

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.telephony.SmsManager
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** SharedPreferences-backed store. commit() is used so the value is on disk before the receiver's process can end. */
class PrefsStore(context: Context) : KeyValueStore {
  private val prefs = context.applicationContext.getSharedPreferences("ebadsave_billing", Context.MODE_PRIVATE)
  override fun getString(key: String): String? = prefs.getString(key, null)
  override fun putString(key: String, value: String) { prefs.edit().putString(key, value).commit() }
  override fun getLong(key: String, default: Long): Long = prefs.getLong(key, default)
  override fun putLong(key: String, value: Long) { prefs.edit().putLong(key, value).commit() }
}

object BillingActions {
  /** One lock for the receiver, the manual scan and the app, so a payment is never applied twice. */
  val LOCK = Any()

  private const val CHANNEL_ID = "ebadsave_subscription"

  fun dateText(ms: Long): String = SimpleDateFormat("dd MMM yyyy", Locale.ENGLISH).format(Date(ms))

  fun ownerSmsText(r: BillingResult): String =
    "EBADSAVE: Group ${r.group} has paid ${r.amount} UGX. Transaction ID ${r.txId}. " +
      "Unlocked until ${dateText(r.paidUntil)}. Members counted: ${r.members}."

  @Suppress("DEPRECATION")
  private fun smsManager(context: Context): SmsManager =
    if (Build.VERSION.SDK_INT >= 31) context.getSystemService(SmsManager::class.java) else SmsManager.getDefault()

  @Suppress("DEPRECATION")
  private fun newBuilder(context: Context): Notification.Builder {
    if (Build.VERSION.SDK_INT >= 26) {
      val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      nm.createNotificationChannel(
        NotificationChannel(CHANNEL_ID, "Subscription", NotificationManager.IMPORTANCE_HIGH),
      )
      return Notification.Builder(context, CHANNEL_ID)
    }
    return Notification.Builder(context)
  }

  /** Sends a text from the phone's own SIM. Returns "sent", "no_permission" or "failed". No internet needed. */
  fun sendSms(context: Context, phone: String, text: String): String {
    if (context.checkSelfPermission(Manifest.permission.SEND_SMS) != PackageManager.PERMISSION_GRANTED) {
      return "no_permission"
    }
    return try {
      val manager = smsManager(context)
      val parts = manager.divideMessage(text)
      if (parts.size <= 1) {
        manager.sendTextMessage(phone, null, text, null, null)
      } else {
        manager.sendMultipartTextMessage(phone, null, parts, null, null)
      }
      "sent"
    } catch (_: Throwable) {
      "failed"
    }
  }

  fun notify(context: Context, id: Int, title: String, text: String) {
    try {
      val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      val builder = newBuilder(context)
      builder
        .setSmallIcon(android.R.drawable.ic_dialog_info)
        .setContentTitle(title)
        .setContentText(text)
        .setStyle(Notification.BigTextStyle().bigText(text))
        .setAutoCancel(true)
      val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
      if (launch != null) {
        builder.setContentIntent(
          PendingIntent.getActivity(context, 0, launch, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT),
        )
      }
      nm.notify(id, builder.build())
    } catch (_: Throwable) {
      // No notification permission or channel problem: the unlock itself is already saved.
    }
  }

  /** After a successful unlock: SMS to the owner (cost: 1 SMS from the chairperson's airtime) and optionally a notification. */
  fun onUnlocked(context: Context, r: BillingResult, showNotification: Boolean) {
    if (showNotification) {
      notify(
        context,
        7101,
        "Payment Verified - Access Open Until ${dateText(r.paidUntil)}",
        "Ebadsave received ${r.amount} UGX (Transaction ID ${r.txId}). Your group is unlocked.",
      )
    }
    sendSms(context, BillingConfig.OWNER_NUMBER, ownerSmsText(r))
  }
}
