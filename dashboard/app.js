// Token Radar dashboard: renders window.RADAR (written by main.ts) as a sortable,
// filterable board with a detail view for every protocol. No network: all data is local.
(function () {
  var R = window.RADAR || { rows: [] };
  var rows = R.rows || [];
  var state = { q: '', cat: '', chain: '', wl: false, sort: 'rank', dir: 1 };
  var $ = function (id) { return document.getElementById(id); };

  function money(n) {
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return '$' + n;
  }
  function pct(v) {
    if (v === null || v === undefined) return '<span class="tag">—</span>';
    var cls = v >= 0 ? 'up' : 'down';
    return '<span class="' + cls + '">' + (v >= 0 ? '+' : '') + v.toFixed(1) + '%</span>';
  }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // Fill the filter dropdowns from the data itself.
  var cats = [], chains = [];
  rows.forEach(function (r) {
    if (r.category && cats.indexOf(r.category) < 0) cats.push(r.category);
    (r.chains || []).forEach(function (c) { if (chains.indexOf(c) < 0) chains.push(c); });
  });
  cats.sort().forEach(function (c) { $('cat').appendChild(new Option(c, c)); });
  chains.sort().forEach(function (c) { $('chain').appendChild(new Option(c, c)); });

  var wlCount = rows.filter(function (r) { return r.on_watchlist; }).length;
  $('meta').innerHTML =
    '<span>' + rows.length + ' protocols ranked</span>' +
    '<span>' + wlCount + ' on the watchlist</span>' +
    '<span>Snapshot ' + esc(R.as_of || '') + '</span>' +
    '<span>Top implied value ' + money(rows.length ? rows[0].implied_value_usd : 0) + '</span>';

  function filtered() {
    var q = state.q.trim().toLowerCase();
    var list = rows.filter(function (r) {
      if (state.wl && !r.on_watchlist) return false;
      if (state.cat && r.category !== state.cat) return false;
      if (state.chain && (r.chains || []).indexOf(state.chain) < 0) return false;
      if (q && (r.name + ' ' + r.slug).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
    var k = state.sort, d = state.dir;
    list.sort(function (a, b) {
      var av = a[k], bv = b[k];
      if (av === null) return 1; if (bv === null) return -1;
      return (av < bv ? -1 : av > bv ? 1 : 0) * d;
    });
    return list;
  }

  function render() {
    var list = filtered();
    $('rows').innerHTML = list.map(function (r) {
      return '<tr data-slug="' + esc(r.slug) + '">' +
        '<td>' + r.rank + '</td>' +
        '<td><b>' + esc(r.name) + '</b>' + (r.on_watchlist ? '<span class="badge">WATCHLIST</span>' : '') +
        '<br><span class="tag">' + esc(r.slug) + '</span></td>' +
        '<td>' + esc(r.category || '—') + '</td>' +
        '<td class="num">' + money(r.tvl_usd) + '</td>' +
        '<td class="num">' + pct(r.change_7d) + '</td>' +
        '<td class="num"><b>' + money(r.implied_value_usd) + '</b></td>' +
        '<td class="tag">' + (r.chains || []).slice(0, 3).join(', ') + '</td></tr>';
    }).join('');
    $('count').textContent = list.length + ' of ' + rows.length + ' protocols shown — click a row for its farm plan.';
    document.querySelectorAll('#rows tr').forEach(function (tr) {
      tr.addEventListener('click', function () { showDetail(tr.getAttribute('data-slug')); });
    });
  }

  function showDetail(slug) {
    var r = rows.filter(function (x) { return x.slug === slug; })[0];
    if (!r) return;
    var d = $('detail');
    d.hidden = false;
    d.innerHTML = '<button class="close" type="button">Close</button>' +
      '<h2>' + esc(r.name) + (r.on_watchlist ? '<span class="badge">WATCHLIST</span>' : '') + '</h2>' +
      '<div class="facts"><span>Rank <b>#' + r.rank + '</b></span>' +
      '<span>Implied value <b>' + money(r.implied_value_usd) + '</b></span>' +
      '<span>TVL <b>' + money(r.tvl_usd) + '</b></span>' +
      '<span>7d <b>' + (r.change_7d === null ? '—' : (r.change_7d >= 0 ? '+' : '') + r.change_7d.toFixed(1) + '%') + '</b></span>' +
      '<span>Category <b>' + esc(r.category || '—') + '</b></span>' +
      '<span>Chains <b>' + esc((r.chains || []).slice(0, 5).join(', ') + ((r.chains || []).length > 5 ? ' +' + ((r.chains || []).length - 5) + ' more' : '')) + '</b></span>' +
      '<span>Listed <b>' + esc(r.listed_at || 'unknown') + '</b></span></div>' +
      '<p>Records no token in the snapshot, and is not a wrapped, staked or bridged product of a token that trades. ' +
      'The implied value is this radar&rsquo;s estimate from TVL, 7-day growth, no-token age and chain count — not a prediction that a token will launch, or when.</p>' +
      '<h3>How to farm it</h3><ol>' + r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ol>';
    d.querySelector('.close').addEventListener('click', function () { d.hidden = true; });
    document.querySelectorAll('#rows tr').forEach(function (tr) {
      tr.classList.toggle('sel', tr.getAttribute('data-slug') === slug);
    });
    window.scrollTo({ top: d.offsetTop - 8, behavior: 'instant' });
  }

  // Hash routing, so each screenshot view is a plain link: #/detail/<slug> and #/filter/<category>.
  function route() {
    var h = location.hash || '';
    var m = h.match(/^#\/detail\/(.+)$/);
    if (m) { showDetail(decodeURIComponent(m[1])); return; }
    var f = h.match(/^#\/filter\/(.+)$/);
    if (f) { state.cat = decodeURIComponent(f[1]); $('cat').value = state.cat; render(); return; }
    render();
  }

  $('q').addEventListener('input', function () { state.q = this.value; render(); });
  $('cat').addEventListener('change', function () { state.cat = this.value; render(); });
  $('chain').addEventListener('change', function () { state.chain = this.value; render(); });
  $('wl').addEventListener('change', function () { state.wl = this.checked; render(); });
  $('reset').addEventListener('click', function () {
    state = { q: '', cat: '', chain: '', wl: false, sort: 'rank', dir: 1 };
    $('q').value = ''; $('cat').value = ''; $('chain').value = ''; $('wl').checked = false;
    $('detail').hidden = true; location.hash = ''; render();
  });
  document.querySelectorAll('th[data-sort]').forEach(function (th) {
    th.addEventListener('click', function () {
      var k = th.getAttribute('data-sort');
      if (state.sort === k) state.dir = -state.dir; else { state.sort = k; state.dir = 1; }
      render();
    });
  });
  window.addEventListener('hashchange', route);
  document.querySelector('main').setAttribute('aria-busy', 'false');
  route();
})();
