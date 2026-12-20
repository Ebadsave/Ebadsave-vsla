package expo.modules.ebadsavesms

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.provider.Telephony

/**
 * AUTO-UNLOCK. Android wakes this receiver when ANY SMS arrives, even if the app
 * is closed. A MoMo "money sent" SMS to the owner number that meets the fee
 * unlocks the group immediately: no app opening, no tapping.
 */
class MomoSmsReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent?) {
    if (intent == null || intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
    val messages = Telephony.Sms.Intents.getMessagesFromIntent(intent)
    if (messages == null || messages.isEmpty()) return

    // A long SMS arrives in several parts: join the parts that share a sender.
    val bodies = LinkedHashMap<String, StringBuilder>()
    for (part in messages) {
      val address = part.originatingAddress ?: continue
      if (!MomoParser.isAllowedSender(address)) continue
      bodies.getOrPut(address) { StringBuilder() }.append(part.messageBody ?: "")
    }
    if (bodies.isEmpty()) return

    val appContext = context.applicationContext
    val pending = goAsync()
    Thread {
      try {
        for ((address, body) in bodies) {
          handle(appContext, address, body.toString())
        }
      } catch (_: Throwable) {
        // Never crash the system broadcast; the manual verify button is the backup.
      } finally {
        pending.finish()
      }
    }.start()
  }

  private fun handle(context: Context, sender: String, body: String) {
    val now = System.currentTimeMillis()
    val result = synchronized(BillingActions.LOCK) {
      // The SMS is arriving right now, so its date is today.
      BillingEngine.process(PrefsStore(context), sender, body, now, now, 1)
    }
    when (result.outcome) {
      Outcome.UNLOCKED -> BillingActions.onUnlocked(context, result, true)
      Outcome.AMOUNT_TOO_LOW -> BillingActions.notify(
        context,
        7102,
        "Payment received but too low",
        "You sent ${result.amount} UGX but the fee is ${result.required} UGX. Pay the full fee to unlock.",
      )
      else -> {}
    }
  }
}
