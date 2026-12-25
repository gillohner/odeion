// For page tests: tells when the app goes over the connection status (setConn in
// 28-connection-identify-events.js), also when nothing on the page changes. It writes only what is new,
// so a MutationObserver sees no update that says the same again; but it looks at #conn's class each time.
//   await context.addInitScript(require('./ui-conn-updates'));   // before the page loads
//   in the page: const stop = window.onConnUpdate(() => { … });  // after each update; stop() ends it
module.exports = () => {
  window.onConnUpdate = (cb) => {
    const el = document.querySelector('#conn'); let on = true; let due = false;
    const { get, set } = Object.getOwnPropertyDescriptor(Element.prototype, 'className');
    // (once per update, when it is through)
    const seen = () => { if (due) return; due = true; queueMicrotask(() => { due = false; if (on) cb(); }); };
    Object.defineProperty(el, 'className', { configurable: true, get() { seen(); return get.call(this); }, set(v) { seen(); set.call(this, v); } });
    return () => { on = false; delete el.className; };
  };
};
