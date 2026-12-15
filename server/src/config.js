// All settings come from environment variables (Cloud Run env vars / Secret Manager).
const env = process.env;

function list(v) {
  return String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
}

export const config = {
  port: parseInt(env.PORT || '3000', 10),
  // HMAC key for login tokens. Required, 32+ characters.
  sessionSecret: env.SESSION_SECRET || '',
  // One-time key that lets the show team create the admin login. Required.
  adminSetupKey: env.ADMIN_SETUP_KEY || '',
  // Origins allowed to call the API from a browser. "*" is for local development only.
  allowedOrigins: list(env.ALLOWED_ORIGINS || 'https://www.alteredradio.com,https://alteredradio.com'),
  // Public address of the website, used in emails.
  siteUrl: (env.SITE_URL || 'https://www.alteredradio.com').replace(/\/$/, ''),
  // "firestore" (default) or "memory" (local development and tests).
  dataBackend: env.DATA_BACKEND || 'firestore',
  dataFile: env.DATA_FILE || '',
  // Named Firestore database. Leave empty to use the project's default database.
  firestoreDatabaseId: env.FIRESTORE_DATABASE_ID || '',
  // "gcs" (default) or "local".
  filesBackend: env.FILES_BACKEND || 'gcs',
  gcsBucket: env.GCS_BUCKET || '',
  localFilesDir: env.LOCAL_FILES_DIR || './.files',
  // Number given to the very first show.
  firstShowNumber: parseInt(env.FIRST_SHOW_NUMBER || '101', 10),
  // Email (optional). Without a key the service works but sends nothing.
  resendApiKey: (env.RESEND_API_KEY || '').trim(),
  emailFrom: (env.EMAIL_FROM || 'Altered with Fletcher Ford <info@alteredradio.com>').trim(),
  // Where "a station requested access" notices go (optional).
  notifyEmail: (env.NOTIFY_EMAIL || '').trim(),
  // IANA zone that decides when a show's air date has arrived.
  timeZone: env.TIME_ZONE || 'America/Chicago',
  // New stations must sign the affiliation agreement before they can be approved.
  // "false" turns that off (tests, or to approve by hand in an emergency).
  requireAgreement: String(env.REQUIRE_AGREEMENT || 'true').toLowerCase() !== 'false',
  // Network phone number printed in the affiliation agreement (optional).
  networkPhone: (env.NETWORK_PHONE || '').trim(),
  // Optional FTP Buddy integration (https://ftpbuddy.workflowcorp.com) for automatic affiliate FTP delivery.
  ftpBuddyUrl: (env.FTPBUDDY_API_URL || '').trim().replace(/\/$/, ''),
  ftpBuddyApiKey: (env.FTPBUDDY_API_KEY || '').trim(),
  ftpBuddyFolderId: (env.FTPBUDDY_FOLDER_ID || '').trim(),
  ftpBuddySlotId: (env.FTPBUDDY_SLOT_ID || '').trim()
};

export function assertConfig() {
  const problems = [];
  if (config.sessionSecret.length < 32) problems.push('SESSION_SECRET must be set to 32 or more characters');
  if (config.adminSetupKey.length < 12) problems.push('ADMIN_SETUP_KEY must be set to 12 or more characters');
  if (config.filesBackend === 'gcs' && !config.gcsBucket) problems.push('GCS_BUCKET must be set when FILES_BACKEND is gcs');
  if (problems.length) throw new Error('Configuration error: ' + problems.join('; '));
}
