package expo.modules.ebadsavesms

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.provider.ContactsContract.CommonDataKinds.Phone
import android.provider.ContactsContract.Contacts
import org.json.JSONArray
import org.json.JSONObject

/** Reads the phone book: one row per contact, mobile number preferred, "" when there is none. */
object PhoneContacts {
  fun list(context: Context): String {
    val result = JSONArray()
    if (context.checkSelfPermission(Manifest.permission.READ_CONTACTS) != PackageManager.PERMISSION_GRANTED) {
      return result.toString()
    }
    val numbers = HashMap<Long, String>()
    val mobiles = HashSet<Long>()
    context.contentResolver.query(Phone.CONTENT_URI, arrayOf(Phone.CONTACT_ID, Phone.NUMBER, Phone.TYPE), null, null, null)?.use { c ->
      while (c.moveToNext()) {
        val id = c.getLong(0)
        val number = c.getString(1) ?: continue
        val mobile = c.getInt(2) == Phone.TYPE_MOBILE
        if (!numbers.containsKey(id) || (mobile && !mobiles.contains(id))) numbers[id] = number
        if (mobile) mobiles.add(id)
      }
    }
    context.contentResolver.query(
      Contacts.CONTENT_URI, arrayOf(Contacts._ID, Contacts.DISPLAY_NAME), null, null,
      "${Contacts.DISPLAY_NAME} COLLATE NOCASE ASC",
    )?.use { c ->
      while (c.moveToNext()) {
        val id = c.getLong(0)
        val phone = numbers[id] ?: ""
        result.put(JSONObject().put("id", id.toString()).put("name", c.getString(1) ?: phone).put("phone", phone))
      }
    }
    return result.toString()
  }
}
