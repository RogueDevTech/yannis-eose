/**
 * Browser script for an external order form (CEO 2026-12-12: "Same script as
 * on the CRM. Device. Number of orders and tries. To know who is still
 * manually filling orders."). Served at GET /api/external/track.js.
 *
 * Script-only (owner 2026-12-14): the form developer adds one script line and
 * nothing else. On submit the script beacons to POST /api/external/track:
 *   device_id      random id kept in this browser (localStorage)
 *   user_agent     the browser's user agent (device type)
 *   fill_seconds   first keystroke to submit
 *   tries          submit presses on this page (this order)
 *   device_submits submit presses from this browser, all time
 *   keys_typed     characters typed (counted, never read)
 *   pasted         paste actions
 *   phone          the phone box's value, so the API can match the Sheet row
 *                  (hashed on arrival, never stored raw)
 *   page           host + path of the form page
 * The form itself is not changed. Phone box: [data-crm-phone], else a tel
 * input, else a field named like phone/mobile. Plain ES5, never throws.
 */
export const EXTERNAL_TRACK_SCRIPT = String.raw`(function () {
  'use strict';
  if (window.CrmTrack) return;
  var DEVICE_KEY = 'crm_track_device', SUBMITS_KEY = 'crm_track_submits';
  var me = document.currentScript;
  var base = 'https://api-office.hqyannis.com/api/external';
  try { if (me && me.src) base = me.src.replace(/\/track\.js(\?.*)?$/, ''); } catch (e) {}
  function store(k, v) {
    try { if (v === undefined) return window.localStorage.getItem(k); window.localStorage.setItem(k, v); } catch (e) {}
    return null;
  }
  function newId() {
    try { if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID(); } catch (e) {}
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0; return (c === 'x' ? r : (r & 3) | 8).toString(16);
    });
  }
  var device = store(DEVICE_KEY);
  if (!device || !/^[A-Za-z0-9-]{8,64}$/.test(device)) { device = newId(); store(DEVICE_KEY, device); }
  var startedAt = null, typed = 0, pasted = 0, tries = 0, lastSent = 0;
  function isField(t) {
    if (!t || !t.tagName) return false;
    var tag = t.tagName.toUpperCase();
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return false;
    return (t.type || '').toLowerCase() !== 'hidden';
  }
  function start() { if (startedAt === null) startedAt = Date.now(); }
  document.addEventListener('paste', function (e) { if (isField(e.target)) { pasted++; start(); } }, true);
  document.addEventListener('input', function (e) {
    if (!isField(e.target)) return;
    start();
    var it = e.inputType || '';
    if (it === 'insertFromPaste' || it === 'insertFromDrop') return; // counted by paste
    if (it === '' || it.indexOf('insert') === 0) typed += e.data ? e.data.length : 1;
  }, true);
  function phoneIn(root) {
    root = root || document;
    var el = root.querySelector('[data-crm-phone]') || root.querySelector('input[type="tel"]');
    if (el) return el.value || '';
    var inputs = root.querySelectorAll('input'), fallback = '';
    for (var i = 0; i < inputs.length; i++) {
      var x = inputs[i];
      var label = [x.name, x.id, x.placeholder, x.getAttribute('aria-label'), x.getAttribute('autocomplete')].join(' ');
      if (/phone|mobile|tel\b|telephone|gsm/i.test(label) && !/whats/i.test(label)) return x.value || '';
      if (!fallback && /whats/i.test(label)) fallback = x.value || '';
    }
    return fallback;
  }
  function fields(form) {
    return {
      device_id: device,
      user_agent: (navigator.userAgent || '').slice(0, 400),
      fill_seconds: startedAt === null ? '' : String(Math.round((Date.now() - startedAt) / 1000)),
      tries: String(tries),
      device_submits: store(SUBMITS_KEY) || '0',
      keys_typed: String(typed),
      pasted: String(pasted),
      phone: String(phoneIn(form) || '').replace(/[^\d+]/g, '').slice(0, 20),
      page: (location.host + location.pathname).slice(0, 200)
    };
  }
  function send(data) {
    var url = base + '/track';
    try {
      var body = new URLSearchParams(data);
      if (navigator.sendBeacon && navigator.sendBeacon(url, body)) return;
      if (window.fetch) fetch(url, { method: 'POST', body: body, mode: 'no-cors', keepalive: true });
    } catch (e) {}
  }
  function submitted(form) {
    var now = Date.now();
    if (now - lastSent < 1500) return null; // the click and the submit event of one press
    lastSent = now;
    tries++;
    store(SUBMITS_KEY, String((parseInt(store(SUBMITS_KEY) || '0', 10) || 0) + 1));
    var f = fields(form);
    send(f);
    return f;
  }
  document.addEventListener('submit', function (e) { try { submitted(e.target); } catch (err) {} }, true);
  document.addEventListener('click', function (e) {
    try {
      var b = e.target && e.target.closest ? e.target.closest('button, input[type="submit"], [role="button"]') : null;
      if (!b) return;
      var type = (b.getAttribute('type') || '').toLowerCase();
      var form = b.form || (b.closest && b.closest('form'));
      var text = (b.textContent || b.value || '').toLowerCase();
      // A form's submit button, or a button labelled like submit/order on a page without a form tag.
      if ((form && type !== 'button' && type !== 'reset') || /submit|order|buy|place|send|confirm/.test(text)) submitted(form || null);
    } catch (err) {}
  }, true);
  window.CrmTrack = { fields: function () { return fields(null); }, submitted: submitted };
})();
`;
