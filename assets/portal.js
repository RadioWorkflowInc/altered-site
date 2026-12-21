// Shared helpers for the Altered station pages.
(function () {
  var C = window.ALTERED_CONFIG || {};
  var BASE = String(C.API_BASE || '').replace(/\/$/, '');
  var KEY = 'altered_token';
  var A = (window.Altered = { configured: !!BASE, base: BASE });

  // The login token lives in this browser only.
  A.token = function () { try { return localStorage.getItem(KEY) || ''; } catch (e) { return A._t || ''; } };
  A.setToken = function (t) { A._t = t || ''; try { t ? localStorage.setItem(KEY, t) : localStorage.removeItem(KEY); } catch (e) {} };

  // Device tokens: the service hands one out with every login, per email, so this browser can
  // still log in while someone else's wrong passwords have that login locked.
  var DKEY = 'altered_devices';
  function devices() { try { return JSON.parse(localStorage.getItem(DKEY) || '{}') || {}; } catch (e) { return {}; } }
  function keepDevice(email, t) {
    var d = devices(), keys;
    delete d[email]; d[email] = t; // newest last
    keys = Object.keys(d);
    while (keys.length > 10) delete d[keys.shift()];
    try { localStorage.setItem(DKEY, JSON.stringify(d)); } catch (e) {}
  }

  // Call the portal service. Returns the JSON answer, or throws an Error with a plain message.
  A.api = async function (method, path, body) {
    if (path === '/api/login' && body && body.email) {
      var dev = devices()[String(body.email).trim().toLowerCase()];
      if (dev) body = Object.assign({}, body, { device: dev });
    }
    var opt = { method: method, headers: {} };
    if (A.token()) opt.headers.Authorization = 'Bearer ' + A.token();
    if (body instanceof FormData) opt.body = body;
    else if (body) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    var r;
    try { r = await fetch(BASE + path, opt); }
    catch (e) { throw new Error('Could not reach the server. Check your connection and try again.'); }
    var data = null;
    try { data = await r.json(); } catch (e) {}
    if (!r.ok) { var err = new Error((data && data.error) || 'Something went wrong. Please try again.'); err.status = r.status; if (data && data.code) err.code = data.code; throw err; }
    if (data && data.device && data.station && data.station.email) keepDevice(data.station.email, data.device);
    return data;
  };

  // Start a browser download of a protected file. A form post, so the file streams straight
  // to disk and the short-lived token travels in the body, not in the address (which would
  // land in server logs and browser history).
  A.download = async function (path) {
    var d = await A.api('POST', '/api/download-token');
    var f = document.createElement('form');
    f.method = 'POST'; f.action = BASE + path; f.style.display = 'none';
    var t = document.createElement('input');
    t.type = 'hidden'; t.name = 't'; t.value = d.t;
    f.appendChild(t); document.body.appendChild(f);
    f.submit(); f.remove();
  };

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

  // Signed-in station, or null.
  A.me = async function () {
    if (!A.configured || !A.token()) return null;
    try { return (await A.api('GET', '/api/me')).station; }
    catch (e) { if (e.status === 401) A.setToken(''); return null; }
  };

  A.signOut = function () { A.setToken(''); location.href = 'affiliates.html'; };

  A.err = function (e) {
    return (e && (e.message || e.error_description)) || 'Something went wrong. Please try again.';
  };
})();
