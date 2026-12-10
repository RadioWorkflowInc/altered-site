// Shared helpers for the Altered station pages.
(function () {
  var C = window.ALTERED_CONFIG || {};
  var A = (window.Altered = {
    configured: !!(C.SUPABASE_URL && C.SUPABASE_ANON_KEY && window.supabase),
    first: parseInt(C.FIRST_SHOW_NUMBER, 10) || 101,
    sb: null
  });
  if (A.configured) A.sb = window.supabase.createClient(C.SUPABASE_URL, C.SUPABASE_ANON_KEY);

  A.$ = function (id) { return document.getElementById(id); };

  // el('div', {class:'x', text:'hi', onclick:fn}, [children])
  A.el = function (tag, attrs, kids) {
    var e = document.createElement(tag), k;
    for (k in attrs || {}) {
      if (attrs[k] == null || attrs[k] === false) continue;
      if (k === 'text') e.textContent = attrs[k];
      else if (k === 'class') e.className = attrs[k];
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), attrs[k]);
      else e.setAttribute(k, attrs[k] === true ? '' : attrs[k]);
    }
    (kids || []).forEach(function (c) { if (c) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  };

  A.msg = function (node, kind, text) {
    node.className = 'p-msg ' + (kind || 'info');
    node.textContent = text || '';
  };

  A.pad2 = function (n) { return (n < 10 ? '0' : '') + n; };
  A.fileName = function (num, n) { return 'ALT' + num + '-' + A.pad2(n) + '.mp3'; };
  A.folder = function (num, airDate) { return num + '_' + airDate; };

  // 198.99 -> "3:18.99"
  A.len = function (sec) {
    sec = Number(sec) || 0;
    var m = Math.floor(sec / 60), s = sec - m * 60;
    return m + ':' + (s < 10 ? '0' : '') + s.toFixed(2);
  };

  // "2026-12-06" -> local Date (no timezone shift)
  A.date = function (iso) {
    var p = String(iso || '').split('-');
    return p.length === 3 ? new Date(+p[0], +p[1] - 1, +p[2]) : null;
  };
  A.dateLong = function (iso) {
    var d = A.date(iso);
    return d ? d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }) : 'No air date yet';
  };
  A.dateShort = function (iso) {
    var d = A.date(iso);
    return d ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : 'No date';
  };
  A.today = function () {
    var d = new Date();
    return d.getFullYear() + '-' + A.pad2(d.getMonth() + 1) + '-' + A.pad2(d.getDate());
  };

  // The show that is on the air now: newest published show whose air date has arrived.
  A.onAir = function (shows) {
    var t = A.today(), best = null;
    shows.forEach(function (s) {
      if (s.status === 'published' && s.air_date && s.air_date <= t && (!best || s.air_date > best.air_date)) best = s;
    });
    return best;
  };

  // Signed-in user plus their station row, or null.
  A.me = async function () {
    if (!A.configured) return null;
    var r = await A.sb.auth.getSession();
    var session = r.data && r.data.session;
    if (!session) return null;
    var q = await A.sb.from('stations').select('*').eq('id', session.user.id).maybeSingle();
    return { user: session.user, station: q.data || null };
  };

  A.signOut = async function () {
    if (A.configured) await A.sb.auth.signOut();
    location.href = 'affiliates.html';
  };

  A.err = function (e) {
    return (e && (e.message || e.error_description)) || 'Something went wrong. Please try again.';
  };
})();
