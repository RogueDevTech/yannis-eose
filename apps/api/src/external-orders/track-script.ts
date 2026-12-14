/**
 * Browser script for an external order form (CEO 2026-12-12: "Same script as
 * on the CRM. Device. Number of orders and tries. To know who is still
 * manually filling orders."). Served at GET /api/external/track.js.
 *
 * It never sends anything itself and needs no key: on submit it writes these
 * hidden fields into the form, the form saves them to the Sheet, and the Sheet
 * script sends them with the row (see External_Form_Tracking_Guide):
 *   device_id      random id kept in this browser (localStorage)
 *   user_agent     the browser's user agent (device type)
 *   fill_seconds   first keystroke to submit
 *   tries          submit presses on this page (this order)
 *   device_submits submit presses from this browser, all time
 *   keys_typed     characters typed
 *   pasted         paste actions
 * Nothing the customer types is read or stored. Plain ES5 so it runs on old
 * phones; it never throws into the host page.
 */
export const EXTERNAL_TRACK_SCRIPT = String.raw`(function () {
  'use strict';
  if (window.CrmTrack) return;
  var DEVICE_KEY = 'crm_track_device', SUBMITS_KEY = 'crm_track_submits';
  var NAMES = ['device_id', 'user_agent', 'fill_seconds', 'tries', 'device_submits', 'keys_typed', 'pasted'];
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
  var startedAt = null, typed = 0, pasted = 0, tries = 0;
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
  function fields() {
    return {
      device_id: device,
      user_agent: (navigator.userAgent || '').slice(0, 400),
      fill_seconds: startedAt === null ? '' : String(Math.round((Date.now() - startedAt) / 1000)),
      tries: String(tries),
      device_submits: store(SUBMITS_KEY) || '0',
      keys_typed: String(typed),
      pasted: String(pasted)
    };
  }
  function submitted(form) {
    tries++;
    store(SUBMITS_KEY, String((parseInt(store(SUBMITS_KEY) || '0', 10) || 0) + 1));
    var f = fields();
    if (form && form.appendChild) {
      for (var i = 0; i < NAMES.length; i++) {
        var el = form.querySelector('input[name="' + NAMES[i] + '"]');
        if (!el) { el = document.createElement('input'); el.type = 'hidden'; el.name = NAMES[i]; form.appendChild(el); }
        el.value = f[NAMES[i]];
      }
    }
    return f;
  }
  document.addEventListener('submit', function (e) { try { submitted(e.target); } catch (err) {} }, true);
  window.CrmTrack = { fields: fields, submitted: submitted };
})();
`;
