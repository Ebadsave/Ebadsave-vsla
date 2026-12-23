package expo.modules.ebadsavesms

/** Pure Kotlin rules for the advert queue, so they can be tested without a phone. */
object BroadcastRules {
  const val BATCH_LIMIT = 30 // Android warns the user above 30 SMS in 30 minutes
  const val WINDOW_MS = 30L * 60L * 1000L
  const val GAP_MS = 1000L
  const val MAX_FAILS_IN_A_ROW = 5

  /** Keeps only the send times that still count against the limit. */
  fun recent(times: List<Long>, now: Long): List<Long> = times.filter { it <= now && now - it < WINDOW_MS }

  /** How many messages may go now. A long message uses one slot per SMS part. */
  fun messagesAllowed(times: List<Long>, now: Long, parts: Int): Int =
    maxOf(0, BATCH_LIMIT - recent(times, now).size) / maxOf(1, parts)

  /** A full new batch is free 30 minutes after the last SMS of the previous one. */
  fun nextBatchAt(times: List<Long>, now: Long): Long = recent(times, now).maxOrNull()?.plus(WINDOW_MS) ?: now

  fun batches(messages: Int, parts: Int): Int {
    val size = maxOf(1, BATCH_LIMIT / maxOf(1, parts))
    return (messages + size - 1) / size
  }
}
