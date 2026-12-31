/*
 * The helpers every widget page shares, written once.
 *
 * A widget page is one static file with no way to import another, so each page carries its own copy of
 * what it uses. This is the copy they are stamped from: edit a helper HERE, then run
 * `npm run sync:widgets`, which rewrites it in every page that has it (`--check` fails CI on a page
 * that drifted). A page takes only the helpers it already declares, and nothing here is ever loaded.
 */

  function icon(path) {
    return '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true">' + (path || '') + '</svg>';
  }

  function errorText(err) { return String((err && err.message) || err); }

  function t(key, tags) { return t.homey.__('widget.' + key, tags); }

  function counted(key, count) { return t(key + (count === 1 ? '_one' : '_other'), { count: count }); }

  function localize(Homey) {
    t.homey = Homey;
    [].forEach.call(document.querySelectorAll('[data-i18n]'), function (el) { el.textContent = Homey.__(el.dataset.i18n); });
    [].forEach.call(document.querySelectorAll('[data-i18n-label]'), function (el) {
      el.setAttribute('aria-label', Homey.__(el.dataset.i18nLabel));
    });
  }

  function escape(text) {
    return String(text).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function ago(ms, at) {
    var s = Math.max(0, Math.round(ms / 1000));
    if (s < 45) return t('just_now');
    var m = Math.round(s / 60);
    if (m < 60) return t('minutes_ago', { count: m });
    var h = Math.round(m / 60);
    if (h < 24) return t('hours_ago', { count: h });
    return new Date(at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  }

  function fitter(Homey, wrap) {
    var last = 0;
    return function fit() {
      var height = Math.ceil(wrap.getBoundingClientRect().height);
      if (height === last || !Homey.setHeight) return;
      last = height;
      Homey.setHeight(height);
    };
  }

  function batteryMarkup(level, low) {
    if (level === null || level === undefined) return '';
    var pct = Math.max(0, Math.min(100, level));
    if (low === undefined) low = pct <= 20;
    return '<span class="battery' + (low ? ' low' : '') + '"><span class="bar"><span class="fill" style="width:' +
      pct + '%"></span></span>' + pct + '%</span>';
  }

  function deviceIcon(id, fallback) {
    if (!id || !iconHost) return fallback;
    if (!(id in deviceIcons)) {
      deviceIcons[id] = undefined;
      iconHost.Homey.api('GET', '/icon?id=' + encodeURIComponent(id))
        .then(function (r) {
          deviceIcons[id] = (r && r.svg) || null;
          if (deviceIcons[id]) iconHost.redraw();
        })
        .catch(function () { deviceIcons[id] = null; });
    }
    var svg = deviceIcons[id];
    return svg ? '<span class="dev-ico" style="-webkit-mask-image:url(' + svg + ');mask-image:url(' + svg + ')"></span>' : fallback;
  }
