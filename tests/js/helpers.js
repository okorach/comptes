// Loads the browser scripts (static/charts.js, tables.js, app.js) into a vm context with a minimal DOM stub.
const fs = require('fs'), path = require('path'), vm = require('vm');

const STATIC = path.join(__dirname, '..', '..', 'static');
// Normalise the narrow/no-break spaces produced by Intl so assertions do not depend on the ICU version
const plain = s => String(s).replace(/[  ]/g, ' ');

function makeElement() {
  return {
    innerHTML: '', value: '', checked: false, textContent: '', className: '', classList: {toggle() {}}, style: {}, hidden: false, dataset: {}, files: [],
    children: [], replaceChildren(...c) { this.children = c; },
  };
}

// Like a DOM node: the text set as textContent is read back, HTML escaped, as innerHTML
function makeTextNode() {
  const node = makeElement();
  let text = '';
  Object.defineProperty(node, 'textContent', {
    get: () => text,
    set: v => { text = String(v); node.innerHTML = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); },
  });
  return node;
}

function load(fetchImpl) {
  const els = {}, listeners = {};
  const mk = id => els[id] || (els[id] = makeElement());
  const ctx = {
    console, URL, URLSearchParams, setTimeout, Uint8Array, Math, Number, Set, Object, JSON, Date, Array, String, RegExp, Error,
    encodeURIComponent, decodeURIComponent,
    btoa: s => Buffer.from(s, 'binary').toString('base64'),
    fetch: fetchImpl || (async () => ({json: async () => ({})})),
    document: {querySelector: mk, querySelectorAll: () => [], createElement: makeTextNode},
    location: {hash: ''}, window: {addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); }, scrollTo() {}}, confirm: () => true, alert: m => { throw new Error('alert: ' + m); },
  };
  vm.createContext(ctx);
  for (const f of ['numformat.js', 'charts.js', 'tables.js', 'modal.js', 'app.js']) {
    const file = path.join(STATIC, f);
    vm.runInContext(fs.readFileSync(file, 'utf8') + ';', ctx, {filename: file});
  }
  // most of the tests were written with the French format (1 234,56): they run with it, unless they choose another one
  vm.runInContext("setNumberFormat({decimal: ',', thousands: ' '})", ctx);
  // `const` declarations are not properties of the context: expose them through a lookup helper
  const get = name => vm.runInContext(name, ctx);
  return {ctx, els, mk, get, listeners};
}

module.exports = {load, plain};
