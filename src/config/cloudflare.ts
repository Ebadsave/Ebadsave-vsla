/** Central Cloudflare Worker configuration for the Ebadsave mobile app. */

export const CLOUDFLARE_API_BASE_URL =
  'https://ebadsave-vsla-cloudflare.info-ebadsave.workers.dev';

export const CLOUDFLARE_ENDPOINTS = {
  health: '/health',
  login: '/v1/auth/login',
  logout: '/v1/auth/logout',
  bootstrapAdmin: '/v1/auth/bootstrap-admin',
  transferKya2000Admin: '/v1/auth/transfer-kya2000-admin',
  users: '/v1/auth/users',

  // Production group registration
  registerGroup: '/v1/groups/register',

  registrations: '/v1/registrations',
  pendingRegistrations: '/v1/registrations/pending',
  myPassbook: '/v1/passbook/me',
  syncPassbook: '/v1/passbook/sync',
  // Full list of ACTIVE members (with or without a PIN) for the Support RAW export.
  syncRoster: '/v1/supervisor/admin/roster',
  backups: '/v1/backups',
} as const;

export const CLOUDFLARE_STORAGE_KEYS = {
  accessToken: 'ebadsave_cloudflare_access_token',
  groupId: 'ebadsave_cloudflare_group_id',
  // Member (own passbook) session is stored separately so that a person who is
  // both Admin and Member never overwrites the Admin session on the same phone.
  memberAccessToken: 'ebadsave_cloudflare_member_access_token',
  memberGroupId: 'ebadsave_cloudflare_member_group_id',
} as const;

export const CLOUDFLARE_REQUEST_TIMEOUT_MS = 20_000;

/** Passbook synchronisation writes many rows, so each upload request may take
 * up to 10 minutes before the app gives up on it. */
export const CLOUDFLARE_SYNC_TIMEOUT_MS = 600_000;

/** Members uploaded per request. Small batches keep every request short and
 * mean a failed request only repeats a few members, never the whole group. */
export const CLOUDFLARE_SYNC_BATCH_SIZE = 10;
