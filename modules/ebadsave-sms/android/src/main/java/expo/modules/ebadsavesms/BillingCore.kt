package expo.modules.ebadsavesms

import java.security.MessageDigest
import java.util.Calendar
import java.util.Locale

/**
 * Pure Kotlin (no Android classes) so the same rules run in the background SMS
 * receiver, in the manual "I HAVE PAID - VERIFY" scan, and in unit tests.
 * Everything is OFFLINE: the only input is the MoMo SMS already on the phone.
 */
object BillingConfig {
  const val OWNER_NUMBER = "0782685687"
  const val OWNER_SUFFIX = "782685687" // last 9 digits, compared after normalising
  const val OWNER_INTERNATIONAL = "+256782685687"
  const val FEE_PER_MEMBER = 500L
  const val TRIAL_DAYS = 30
  const val PERIOD_DAYS = 30
  const val GRACE_DAYS = 8
  const val DAY_MS = 24L * 60L * 60L * 1000L
}

/** Tiny key/value contract so the engine does not depend on Android. */
interface KeyValueStore {
  fun getString(key: String): String?
  fun putString(key: String, value: String)
  fun getLong(key: String, default: Long): Long
  fun putLong(key: String, value: Long)
}

object BillingKeys {
  const val FEE = "fee"
  const val MEMBERS = "members"
  const val GROUP = "group"
  const val TRIAL_START = "trialStart"
  const val PAID_UNTIL = "paidUntil"
  const val LAST_SEEN = "lastSeen"
  const val USED_TX = "usedTx"
  const val LAST_PAYMENT = "lastPayment"
  const val EXTRA_IDS = "extraIds"
  const val OPEN_EXTRA = "openExtra"
}

/**
 * The subscription of one extra group (id > 0). Its fee and paid date are kept apart;
 * used Transaction IDs and the clock stay shared. It never has a free trial. Id 0 = first group.
 */
class GroupStore(private val base: KeyValueStore, private val id: Long) : KeyValueStore {
  private val own = setOf(BillingKeys.FEE, BillingKeys.MEMBERS, BillingKeys.GROUP, BillingKeys.TRIAL_START, BillingKeys.PAID_UNTIL)
  private fun k(key: String) = if (id > 0L && key in own) "$key:$id" else key
  override fun getString(key: String): String? = base.getString(k(key))
  override fun putString(key: String, value: String) = base.putString(k(key), value)
  override fun getLong(key: String, default: Long): Long = base.getLong(k(key), default)
  override fun putLong(key: String, value: Long) = base.putLong(k(key), value)
}

data class ParsedPayment(
  val amount: Long,
  /** Last 9 digits of the number the money was sent to, or null if none was found. */
  val receiverSuffix: String?,
  val txId: String,
  val txIdSynthetic: Boolean,
  /** Date written inside the SMS text (start of that local day), or null. */
  val bodyDateMs: Long?,
)

enum class Outcome {
  UNLOCKED,
  NOT_MOMO,
  NOT_PAYMENT,
  WRONG_RECEIVER,
  AMOUNT_TOO_LOW,
  DUPLICATE,
  TOO_OLD,
  NO_SNAPSHOT,
}

data class BillingResult(
  val outcome: Outcome,
  val amount: Long = 0,
  val txId: String = "",
  val required: Long = 0,
  val paidUntil: Long = 0,
  val members: Int = 0,
  val group: String = "",
)

object MomoParser {
  private val allowedNames = listOf(
    "mobilemoney", "mtnmomo", "mtnmobilemoney", "momo", "airtelmoney", "airtel", "mtn",
  )
  private val allowedNumbers = setOf("165", "162")

  fun isAllowedSender(sender: String?): Boolean {
    if (sender == null) return false
    val s = sender.lowercase(Locale.ROOT).replace(" ", "").replace("-", "").replace("_", "")
    if (s.isEmpty()) return false
    if (s in allowedNumbers) return true
    return allowedNames.any { s.contains(it) }
  }

  private val outgoing = Regex("\\b(sent|paid|payment|transferred|transfer)\\b", RegexOption.IGNORE_CASE)
  private val incoming = Regex(
    "\\b(you have received|you received|received from|has sent you|have received)\\b",
    RegexOption.IGNORE_CASE,
  )
  private val amountAfterVerb = Regex(
    "(?:sent|paid|payment of|payment|transferred)\\s*:?\\s*(?:UGX|USHS?\\.?)?\\s*([0-9][0-9,.]*)",
    RegexOption.IGNORE_CASE,
  )
  private val amountPrefix = Regex("(?:UGX|USHS?\\.?)\\s*([0-9][0-9,.]*)", RegexOption.IGNORE_CASE)
  private val amountSuffix = Regex("([0-9][0-9,.]*)\\s*(?:UGX|USHS?\\b)", RegexOption.IGNORE_CASE)
  private val digitRun = Regex("\\+?\\d[\\d \\-]{7,14}\\d")
  private val toWord = Regex("\\bto\\b", RegexOption.IGNORE_CASE)
  private val txLabel = Regex(
    "(?:financial\\s*transaction\\s*id|transaction\\s*id|trans\\.?\\s*id|transid|txn\\s*id|tid|ref(?:erence)?(?:\\s*(?:no|number|id))?)\\s*[:#\\-]?\\s*([A-Z0-9]{6,24})",
    RegexOption.IGNORE_CASE,
  )

  private fun toAmount(raw: String): Long? {
    val cleaned = raw.trimEnd('.', ',').replace(",", "")
    if (cleaned.isEmpty()) return null
    return try {
      val v = cleaned.toDouble()
      if (v.isNaN() || v.isInfinite() || v <= 0.0) null else v.toLong()
    } catch (_: NumberFormatException) {
      null
    }
  }

  /** Last 9 digits of a Ugandan mobile number written as 0782685687 / 256782685687 / +256782685687 / 782685687. */
  private fun phoneSuffix(run: String): String? {
    val digits = run.filter { it.isDigit() }
    val nine = when (digits.length) {
      9 -> digits
      10 -> if (digits.startsWith("0")) digits.substring(1) else return null
      12 -> if (digits.startsWith("256")) digits.substring(3) else return null
      else -> return null
    }
    return if (nine.startsWith("7")) nine else null
  }

  private fun findReceiver(text: String): String? {
    val to = toWord.find(text)
    if (to != null) {
      val tail = text.substring(to.range.last + 1)
      for (m in digitRun.findAll(tail)) {
        phoneSuffix(m.value)?.let { return it }
      }
    }
    for (m in digitRun.findAll(text)) {
      phoneSuffix(m.value)?.let { return it }
    }
    return null
  }

  private fun findTxId(text: String): String? {
    for (m in txLabel.findAll(text)) {
      val id = m.groupValues[1]
      if (id.any { it.isDigit() }) return id.uppercase(Locale.ROOT)
    }
    return null
  }

  private val monthNames = listOf("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec")

  private fun dayStart(year: Int, month0: Int, day: Int): Long? {
    if (year < 2000 || year > 2100 || month0 !in 0..11 || day !in 1..31) return null
    val c = Calendar.getInstance()
    c.clear()
    c.set(year, month0, day, 0, 0, 0)
    return c.timeInMillis
  }

  private fun findBodyDate(text: String): Long? {
    Regex("(\\d{4})-(\\d{1,2})-(\\d{1,2})").find(text)?.let {
      dayStart(it.groupValues[1].toInt(), it.groupValues[2].toInt() - 1, it.groupValues[3].toInt())?.let { ms -> return ms }
    }
    Regex("(\\d{1,2})[-/ ]?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[-/ ,]*(\\d{2,4})", RegexOption.IGNORE_CASE)
      .find(text)?.let {
        var y = it.groupValues[3].toInt()
        if (y < 100) y += 2000
        val m = monthNames.indexOf(it.groupValues[2].lowercase(Locale.ROOT))
        dayStart(y, m, it.groupValues[1].toInt())?.let { ms -> return ms }
      }
    Regex("(\\d{1,2})/(\\d{1,2})/(\\d{2,4})").find(text)?.let {
      var y = it.groupValues[3].toInt()
      if (y < 100) y += 2000
      dayStart(y, it.groupValues[2].toInt() - 1, it.groupValues[1].toInt())?.let { ms -> return ms }
    }
    return null
  }

  private fun sha256Hex(s: String): String {
    val d = MessageDigest.getInstance("SHA-256").digest(s.toByteArray(Charsets.UTF_8))
    return d.joinToString("") { "%02x".format(it) }
  }

  /** Returns null when the text is not an outgoing money-sent message. */
  fun parse(sender: String?, rawBody: String): ParsedPayment? {
    val body = rawBody.replace('\u00A0', ' ').replace(Regex("\\s+"), " ").trim()
    if (body.isEmpty()) return null
    if (!outgoing.containsMatchIn(body)) return null
    if (incoming.containsMatchIn(body)) return null

    val amount = amountAfterVerb.find(body)?.let { toAmount(it.groupValues[1]) }
      ?: amountPrefix.find(body)?.let { toAmount(it.groupValues[1]) }
      ?: amountSuffix.find(body)?.let { toAmount(it.groupValues[1]) }
      ?: return null

    val receiver = findReceiver(body)
    val real = findTxId(body)
    val tx = real ?: ("H" + sha256Hex((sender ?: "") + "|" + body).substring(0, 16).uppercase(Locale.ROOT))
    return ParsedPayment(amount, receiver, tx, real == null, findBodyDate(body))
  }
}

object BillingEngine {
  private const val MAX_USED_TX = 400

  fun usedTx(store: KeyValueStore): List<String> =
    (store.getString(BillingKeys.USED_TX) ?: "").split("|").filter { it.isNotEmpty() }

  private fun rememberTx(store: KeyValueStore, txId: String) {
    val list = usedTx(store).toMutableList()
    if (!list.contains(txId)) list.add(txId)
    val trimmed = if (list.size > MAX_USED_TX) list.subList(list.size - MAX_USED_TX, list.size) else list
    store.putString(BillingKeys.USED_TX, trimmed.joinToString("|"))
  }

  /** Never lets a rolled-back phone clock extend the trial or the paid period. */
  fun effectiveNow(store: KeyValueStore, nowMs: Long): Long = maxOf(nowMs, store.getLong(BillingKeys.LAST_SEEN, 0L))

  fun currentEnd(store: KeyValueStore): Long {
    val paid = store.getLong(BillingKeys.PAID_UNTIL, 0L)
    if (paid > 0L) return paid
    val trial = store.getLong(BillingKeys.TRIAL_START, 0L)
    return if (trial > 0L) trial + BillingConfig.TRIAL_DAYS * BillingConfig.DAY_MS else 0L
  }

  /**
   * Adds one 30 day period. Inside the current period or its 8 day grace the new
   * period continues from the old end date; after the lock it starts today.
   */
  fun grantPeriod(store: KeyValueStore, nowMs: Long, days: Int = BillingConfig.PERIOD_DAYS): Long {
    val now = effectiveNow(store, nowMs)
    val end = currentEnd(store)
    val graceEnd = end + BillingConfig.GRACE_DAYS * BillingConfig.DAY_MS
    val base = if (end > 0L && now <= graceEnd) end else now
    val newEnd = base + days * BillingConfig.DAY_MS
    store.putLong(BillingKeys.PAID_UNTIL, newEnd)
    store.putLong(BillingKeys.LAST_SEEN, now)
    return newEnd
  }

  fun extraIds(store: KeyValueStore): List<Long> =
    (store.getString(BillingKeys.EXTRA_IDS) ?: "").split("|").mapNotNull { it.toLongOrNull() }

  /**
   * Which group a payment belongs to: a group that is due and that the amount covers (the open
   * group first, then the newest extra group, then the first group). Nothing due: the open group.
   */
  fun targetFor(store: KeyValueStore, amount: Long, now: Long): Long {
    val open = store.getLong(BillingKeys.OPEN_EXTRA, 0L)
    val order = (listOf(open) + extraIds(store).sortedDescending() + 0L).distinct()
    return order.firstOrNull {
      val group = GroupStore(store, it)
      val fee = group.getLong(BillingKeys.FEE, 0L)
      fee > 0L && amount >= fee && now >= currentEnd(group)
    } ?: open
  }

  /**
   * Checks one SMS against the rules and, if everything passes, unlocks.
   * maxAgeDays: 1 for the live receiver (the SMS must be from today), 3 for the
   * manual scan so a phone that was OFF when the SMS was sent can still verify.
   */
  fun process(
    store: KeyValueStore,
    sender: String?,
    body: String,
    smsTimeMs: Long,
    nowMs: Long,
    maxAgeDays: Int,
  ): BillingResult {
    if (!MomoParser.isAllowedSender(sender)) return BillingResult(Outcome.NOT_MOMO)
    val parsed = MomoParser.parse(sender, body) ?: return BillingResult(Outcome.NOT_PAYMENT)
    if (parsed.receiverSuffix != BillingConfig.OWNER_SUFFIX) {
      return BillingResult(Outcome.WRONG_RECEIVER, parsed.amount, parsed.txId)
    }

    val now = effectiveNow(store, nowMs)
    val paymentTime = if (smsTimeMs > 0L) smsTimeMs else (parsed.bodyDateMs ?: now)
    if (paymentTime < now - maxAgeDays * BillingConfig.DAY_MS || paymentTime > now + BillingConfig.DAY_MS) {
      return BillingResult(Outcome.TOO_OLD, parsed.amount, parsed.txId)
    }

    val account = GroupStore(store, targetFor(store, parsed.amount, now))
    val fee = account.getLong(BillingKeys.FEE, 0L)
    if (fee <= 0L) return BillingResult(Outcome.NO_SNAPSHOT, parsed.amount, parsed.txId)

    if (parsed.amount < fee) {
      return BillingResult(Outcome.AMOUNT_TOO_LOW, parsed.amount, parsed.txId, required = fee)
    }
    if (usedTx(store).contains(parsed.txId)) {
      return BillingResult(Outcome.DUPLICATE, parsed.amount, parsed.txId, required = fee)
    }

    val newEnd = grantPeriod(account, now)
    rememberTx(store, parsed.txId)
    val members = account.getLong(BillingKeys.MEMBERS, 0L).toInt()
    val group = account.getString(BillingKeys.GROUP) ?: ""
    store.putString(
      BillingKeys.LAST_PAYMENT,
      "{\"amount\":${parsed.amount},\"txId\":\"${parsed.txId}\",\"at\":$now,\"until\":$newEnd}",
    )
    return BillingResult(Outcome.UNLOCKED, parsed.amount, parsed.txId, fee, newEnd, members, group)
  }

  /** Brings back what a restored backup says was paid. It can only move a paid date later and a trial start earlier. */
  fun restore(store: KeyValueStore, trialStart: Long, paid: Map<Long, Long>, used: List<String>) {
    val current = store.getLong(BillingKeys.TRIAL_START, 0L)
    if (trialStart > 0L && (current <= 0L || trialStart < current)) store.putLong(BillingKeys.TRIAL_START, trialStart)
    for ((id, until) in paid) {
      val account = GroupStore(store, id)
      if (until > account.getLong(BillingKeys.PAID_UNTIL, 0L)) account.putLong(BillingKeys.PAID_UNTIL, until)
    }
    for (id in used) rememberTx(store, id)
  }

  /** Marks a one-off manual unlock code as used (same reuse protection as a Transaction ID). */
  fun markUsed(store: KeyValueStore, id: String) = rememberTx(store, id)
}

/** In-memory store for tests and tooling. */
class MemoryStore : KeyValueStore {
  private val strings = HashMap<String, String>()
  private val longs = HashMap<String, Long>()
  override fun getString(key: String): String? = strings[key]
  override fun putString(key: String, value: String) { strings[key] = value }
  override fun getLong(key: String, default: Long): Long = longs[key] ?: default
  override fun putLong(key: String, value: Long) { longs[key] = value }
}
