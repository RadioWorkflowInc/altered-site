// Home page: show the episode that is on the air now.
// Until the station portal is connected, the page keeps the text written into it.
(function () {
  var C = window.ALTERED_CONFIG || {};
  if (!C.SUPABASE_URL || !C.SUPABASE_ANON_KEY) return;
  function $(id) { return document.getElementById(id); }
  function mmss(sec) { sec = Math.round(Number(sec) || 0); return Math.floor(sec / 60) + ':' + (sec % 60 < 10 ? '0' : '') + (sec % 60); }

  fetch(C.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/rpc/current_show', {
    method: 'POST',
    headers: { apikey: C.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + C.SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: '{}'
  }).then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function (show) {
    if (!show || !show.title) return;
    var title = $('week-title'), words = show.title.trim().split(/\s+/), last = words.pop();
    title.textContent = words.length ? words.join(' ') + ' ' : '';
    var span = document.createElement('span'); span.style.color = '#9FD3FF'; span.textContent = last; title.appendChild(span);
    if (show.summary) $('week-summary').textContent = show.summary;
    var p = String(show.air_date || '').split('-');
    if (p.length === 3) {
      var d = new Date(+p[0], +p[1] - 1, +p[2]), old = $('week-date').textContent, at = old.indexOf(' at ');
      $('week-date').textContent = d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }) + (at > -1 ? old.slice(at) : '');
    }
    var list = $('week-breaks'), sample = list.querySelector('li');
    if (!sample || !show.breaks || !show.breaks.length) return;
    var liStyle = sample.getAttribute('style'), spans = sample.querySelectorAll('span');
    var rowStyle = spans[0].getAttribute('style'), lenStyle = spans[2].getAttribute('style'), nameStyle = spans[3].getAttribute('style');
    list.textContent = '';
    show.breaks.forEach(function (b) {
      var li = document.createElement('li'); li.setAttribute('style', liStyle);
      var row = document.createElement('span'); row.setAttribute('style', rowStyle);
      var n = document.createElement('span'); n.textContent = (b.n < 10 ? '0' : '') + b.n;
      var len = document.createElement('span'); len.setAttribute('style', lenStyle); len.textContent = mmss(b.seconds);
      row.appendChild(n); row.appendChild(len);
      var name = document.createElement('span'); name.setAttribute('style', nameStyle); name.textContent = b.title;
      li.appendChild(row); li.appendChild(name); list.appendChild(li);
    });
  }).catch(function () { /* keep the built-in text */ });
})();
