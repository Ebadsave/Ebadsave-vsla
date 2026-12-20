// Ebadsave monthly subscription: fixed rules from the final spec.
export const OWNER_NUMBER = '0782685687';
export const FEE_PER_MEMBER = 500; // UGX per counted member per month

export const TRIAL_DAYS = 30; // every new group is free for 30 days
export const PERIOD_DAYS = 30; // one payment opens the app for 30 days
export const GRACE_DAYS = 8; // after the paid month ends the app still works fully for 8 days
export const TRIAL_WARNING_FROM_DAY = 23; // daily warning from day 23 (7 days remaining)

// A new member is charged only after BOTH: 25 days in the app AND 4 meetings attended/saved.
export const NEW_MEMBER_MIN_DAYS = 25;
export const NEW_MEMBER_MIN_MEETINGS = 4;

// The manual SMS scan accepts a payment SMS received in the last 3 days, so a phone that was
// OFF or an app that was killed when the SMS came can still verify. The automatic background
// path only accepts an SMS that arrives today.
export const MANUAL_VERIFY_MAX_AGE_DAYS = 3;

// Backup "Unlock Code" (for when the SMS cannot be read). The owner generates a code from the
// request code shown on the lock screen with tools/ebadsave-unlock-code.js. KEEP THIS SECRET
// PRIVATE: change it before publishing the source anywhere public.
export const UNLOCK_SECRET = 'b9dcb9c7666f92ec37cea2ea41b9bf4ac767498330447ce0';
