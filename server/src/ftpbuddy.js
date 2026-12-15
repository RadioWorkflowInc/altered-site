// Optional integration with FTP Buddy (ftpbuddy.workflowcorp.com) for automatic affiliate FTP delivery.
// When FTPBUDDY_API_URL, FTPBUDDY_API_KEY, and FTPBUDDY_FOLDER_ID are set:
//   - Approving an affiliate with delivery_method='ftp' provisions a read-only credential on ftp.workflowcorp.com.
//   - Removing access suspends the credential; deleting revokes it immediately.
//   - Publishing a show uploads its 8 breaks into FTP Buddy's Scheduled Drop slot (ALT-01.mp3..ALT-08.mp3,
//     automatically swapped every Wednesday at 6:00 AM America/Chicago before air_date, or immediately if past cutoff).
import crypto from 'node:crypto';
import { config } from './config.js';

export const ftpBuddyEnabled = () =>
  Boolean(config.ftpBuddyUrl && config.ftpBuddyApiKey && config.ftpBuddyFolderId);

async function callFtpBuddy(method, path, body) {
  const res = await fetch(`${config.ftpBuddyUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.ftpBuddyApiKey}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000)
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* non-json */ }
  if (!res.ok) {
    throw new Error((data && data.error) || `FTP Buddy ${method} ${path} failed (${res.status})`);
  }
  return data;
}

function handleFor(s, suffix = '') {
  const base = String(s.call_letters || 'station').toLowerCase().replace(/[^a-z0-9_-]+/g, '').slice(0, 20) || 'station';
  const cleanSuffix = String(suffix || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '').slice(0, 8);
  return cleanSuffix ? `${base}-${cleanSuffix}` : base;
}

export async function provisionStationFtp(station) {
  const payload = (handle) => ({
    folderId: config.ftpBuddyFolderId,
    handle,
    label: `${station.call_letters || 'Station'}${station.market ? ` · ${station.market}` : ''}`,
    accessMode: 'READ_ONLY',
    allowPlainFtp: false,
    externalRef: `altered:${station.id}`
  });
  let res;
  try {
    res = await callFtpBuddy('POST', '/api/v1/credentials', payload(handleFor(station)));
  } catch (err) {
    if (String(err && err.message || '').includes('already exists')) {
      const hash = crypto.createHash('sha256').update(String(station.id || '')).digest('hex').slice(0, 6);
      res = await callFtpBuddy('POST', '/api/v1/credentials', payload(handleFor(station, hash)));
    } else {
      throw err;
    }
  }
  return {
    credentialId: res.credential.id,
    username: res.credential.username,
    password: res.password,
    host: res.host || 'ftp.workflowcorp.com',
    setupCard: res.setupCard
  };
}

export async function setStationFtpStatus(credentialId, status) {
  if (!ftpBuddyEnabled() || !credentialId) return;
  await callFtpBuddy('PATCH', `/api/v1/credentials/${encodeURIComponent(credentialId)}`, { status });
}

export async function revokeStationFtp(credentialId) {
  if (!ftpBuddyEnabled() || !credentialId) return;
  await callFtpBuddy('DELETE', `/api/v1/credentials/${encodeURIComponent(credentialId)}`);
}

export async function rotateStationFtpPassword(credentialId) {
  const res = await callFtpBuddy('POST', `/api/v1/credentials/${encodeURIComponent(credentialId)}/rotate-password`, {});
  return {
    username: res.credential.username,
    password: res.password,
    host: res.host || 'ftp.workflowcorp.com',
    setupCard: res.setupCard
  };
}

async function streamToBuffer(readable) {
  const chunks = [];
  for await (const chunk of readable) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/**
 * Stages a published Altered show (8 breaks) into FTP Buddy's Weekly Show drop slot
 * (ALT-01.mp3..ALT-08.mp3) and activates immediately when past the Wednesday cutoff.
 */
export async function pushShowToFtpDrop(show, files, fileKeyFn) {
  if (!ftpBuddyEnabled() || !config.ftpBuddySlotId) return null;
  const staged = await callFtpBuddy('POST', `/api/v1/drops/${encodeURIComponent(config.ftpBuddySlotId)}/releases`, {
    label: `Show ${show.number}${show.title ? ` · ${show.title}` : ''}`.slice(0, 120),
    airDate: show.air_date || null,
    externalRef: `altered:show:${show.number}`
  });

  const urls = Array.isArray(staged.uploadUrls) ? staged.uploadUrls : [];
  for (let i = 0; i < Math.min(8, urls.length); i++) {
    const target = urls[i];
    const buf = await streamToBuffer(files.read(fileKeyFn(show.number, i + 1)));
    const put = await fetch(target.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'audio/mpeg' },
      body: buf,
      signal: AbortSignal.timeout(60_000)
    });
    if (!put.ok) {
      throw new Error(`FTP Buddy upload failed for ${target.filename} (HTTP ${put.status})`);
    }
  }

  let activatedImmediately = false;
  if (staged.shouldActivateAfterUpload) {
    await callFtpBuddy(
      'POST',
      `/api/v1/drops/${encodeURIComponent(config.ftpBuddySlotId)}/releases/${encodeURIComponent(staged.release.id)}/activate`,
      {}
    );
    activatedImmediately = true;
  }
  return { releaseId: staged.release.id, activatedImmediately };
}
