import { config } from './config.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VALID_STATUSES = new Set(['published', 'draft']);

export function isStrictCalendarDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function portalDate(clock = Date.now, timeZone = config.timeZone) {
  const nowMs = clock();
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new Error('Invalid clock value');
  }
  // en-CA formats deterministically as YYYY-MM-DD in the portal's IANA time zone.
  const formatted = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(nowMs));
  if (!isStrictCalendarDate(formatted)) {
    throw new Error('Invalid portal date');
  }
  return formatted;
}

// Shared visibility rule matching the portal's on-air check:
// only published shows whose guide calendar air_date has arrived (<= today in portal time zone).
export function isPublishedOnOrBefore(show, todayDate) {
  return Boolean(
    show &&
    show.status === 'published' &&
    typeof show.air_date === 'string' &&
    show.air_date.length > 0 &&
    show.air_date <= todayDate
  );
}

// Legacy selector used by /api/current-show and /api/shows (preserves existing behavior).
export function selectLegacyOnAir(shows, { clock = Date.now, timeZone = config.timeZone } = {}) {
  const t = portalDate(clock, timeZone);
  return shows
    .filter((s) => isPublishedOnOrBefore(s, t))
    .sort((a, b) => (a.air_date < b.air_date ? 1 : -1))[0] || null;
}

function isValidDisplayNumber(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

// Strict selector for the private internal lookup (REST /api/v1/current-show and MCP get_current_show).
// Shares the same visibility + latest air_date <= today rule, but fails safely on incomplete rows
// or ambiguous same-date ties (because the legacy selector has no authoritative tie-breaker).
export function selectCurrentShowStrict(shows, { clock = Date.now, timeZone = config.timeZone } = {}) {
  if (!Array.isArray(shows)) {
    return { ok: false, code: 'source_unavailable' };
  }

  let todayDate;
  try {
    todayDate = portalDate(clock, timeZone);
  } catch {
    return { ok: false, code: 'source_unavailable' };
  }

  const eligible = [];
  for (const row of shows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      return { ok: false, code: 'incomplete_show_source' };
    }
    if (typeof row.status !== 'string' || !VALID_STATUSES.has(row.status)) {
      return { ok: false, code: 'incomplete_show_source' };
    }
    if (row.status !== 'published') {
      continue;
    }
    if (!isStrictCalendarDate(row.air_date)) {
      return { ok: false, code: 'incomplete_show_source' };
    }
    if (!isPublishedOnOrBefore(row, todayDate)) {
      continue;
    }
    if (!isValidDisplayNumber(row.number)) {
      return { ok: false, code: 'incomplete_show_source' };
    }
    eligible.push(row);
  }

  if (eligible.length === 0) {
    return { ok: true, show: null };
  }

  let latestAirDate = eligible[0].air_date;
  for (let i = 1; i < eligible.length; i++) {
    if (eligible[i].air_date > latestAirDate) {
      latestAirDate = eligible[i].air_date;
    }
  }

  const winners = eligible.filter((s) => s.air_date === latestAirDate);
  if (winners.length !== 1) {
    return { ok: false, code: 'ambiguous_current_show' };
  }

  const winner = winners[0];
  return {
    ok: true,
    show: {
      number: String(winner.number),
      airDate: winner.air_date
    }
  };
}

// Fresh uncached lookup directly against the store (no HTTP self-call, no shared cache).
export async function lookupCurrentShow({ store, clock = Date.now, timeZone = config.timeZone }) {
  if (!store || typeof store.listShows !== 'function') {
    return { ok: false, code: 'source_unavailable' };
  }
  let shows;
  try {
    shows = await store.listShows();
  } catch {
    return { ok: false, code: 'source_unavailable' };
  }
  return selectCurrentShowStrict(shows, { clock, timeZone });
}
