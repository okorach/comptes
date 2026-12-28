const test = require('node:test');
const assert = require('node:assert/strict');
const {load, plain} = require('./helpers');

const json = body => async () => ({json: async () => body});

test('esc escapes HTML special characters and tolerates null', () => {
  const esc = load().get('esc');
  assert.equal(esc('<a href="x">&</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
  assert.equal(esc(null), '');
  assert.equal(esc(undefined), '');
  assert.equal(esc(42), '42');
});

test('jsq escapes quotes and backslashes for inline JS string literals', () => {
  const jsq = load().get('jsq');
  assert.equal(jsq("l'a"), "l\\'a");
  assert.equal(jsq('a\\b'), 'a\\\\b');
  assert.equal(jsq('a"b<c&d'), 'a&quot;b&lt;c&amp;d');
  assert.equal(jsq('a\nb'), 'a\\nb');
});

test('enc url-encodes account ids', () => {
  assert.equal(load().get('enc')('PEE Volvo/1'), 'PEE%20Volvo%2F1');
});

test('sym maps known currencies and falls back to the code', () => {
  const sym = load().get('sym');
  assert.equal(sym('EUR'), '€');
  assert.equal(sym('USD'), '$');
  assert.equal(sym('GBP'), '£');
  assert.equal(sym('JPY'), 'JPY');
});

test('cls flags negative numbers only', () => {
  const cls = load().get('cls');
  assert.equal(cls(-1), 'neg');
  assert.equal(cls(0), '');
  assert.equal(cls(5), '');
});

test('num formats with French separators and 2 decimals', () => {
  const num = load().get('num');
  assert.equal(plain(num(1234.5)), '1 234,50 €');
  assert.equal(plain(num(12, 'CHF')), '12,00 CHF');
  assert.equal(num(null), '');
});

test('pct formats ratios as percentages', () => {
  const pct = load().get('pct');
  assert.equal(plain(pct(0.0512)), '5,1 %');
  assert.equal(pct(null), '–');
});

test('b64 encodes buffers, including larger than one chunk', () => {
  const {ctx} = load();
  assert.equal(ctx.b64(Buffer.from('hello')), Buffer.from('hello').toString('base64'));
  const big = Buffer.alloc(0x8000 * 2 + 17, 7);
  assert.equal(ctx.b64(big), big.toString('base64'));
});

test('api returns the parsed body and sends JSON requests', async () => {
  let call;
  const {ctx} = load(async (url, opts) => { if (url === '/api/thing') call = {url, opts}; return {json: async () => ({ok: 1})}; });  // the page itself loads data when the script starts
  const res = await ctx.api('thing', 'POST', {a: 1});
  assert.equal(res.ok, 1);
  assert.equal(call.url, '/api/thing');
  assert.equal(call.opts.method, 'POST');
  assert.equal(call.opts.body, '{"a":1}');
});

test('api throws when the server reports an error', async () => {
  const {ctx} = load(json({error: 'boom'}));
  await assert.rejects(() => ctx.api('x'), /boom/);
});

test('route renders server errors as text, not HTML', async () => {
  const {ctx, els} = load(json({error: '<img src=x onerror=alert(1)>'}));
  ctx.location.hash = '#/spending';
  await ctx.route();
  const [err] = els['#main'].children;
  assert.equal(err.className, 'err');
  assert.equal(err.textContent, 'Erreur : <img src=x onerror=alert(1)>');
  assert.equal(els['#main'].innerHTML, 'Chargement…');
});

test('account page escapes untrusted values in text and in inline handlers', async () => {
  const evil = '"><img src=x onerror=alert(1)>&quot;+alert(2)+&quot;';
  const tx = {id: 7, date: '<b>2024</b>', amount_main: 1, balance_main: 1, description: evil, subcategory: evil, in_budget: '<i>1</i>'};
  const account = {account: {id: evil, type: 'Courant', bank: evil, currency: 'EUR', status: 'Open', mode: 'flow'}, interests: null, deposits: []};
  const meta = {categories: [{subcategory: evil}], currencies: ['EUR']};
  const body = url => (url.includes('transactions') ? [tx] : url.endsWith('/meta') ? meta : account);
  const {ctx, els} = load(async url => ({json: async () => body(url)}));
  await ctx.account('x', '<u>msg</u>');
  const html = els['#main'].innerHTML;
  assert.doesNotMatch(html, /<img/);
  assert.doesNotMatch(html, /<b>2024|<i>1<|<u>msg/);
  const edit = html.match(/onclick="editTx\(([^"]*)\)"/)[1];
  const decoded = edit.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  assert.equal(JSON.parse(decoded).description, evil);
});

test('monthlySavings is the average monthly growth over the previous 24 months, rounded to 100', () => {
  const {ctx, get} = load();
  const totals = Array.from({length: 27}, (_, i) => 1000000 + i * 1234);
  const s = ctx.monthlySavings(totals);
  assert.equal(s.length, 27);
  assert.ok(s.slice(0, 24).every(v => v === null));
  assert.equal(s[24], 1200);  // (24 * 1234) / 24 = 1234 -> 1200
  assert.equal(get('SAVINGS_MONTHS'), 24);
  assert.equal(ctx.monthlySavings([100, null, 300], 1)[1], null);
  assert.equal(ctx.monthlySavings([100, null, 300], 1)[2], null);
  assert.equal(ctx.monthlySavings([0, 1234, 1234, 4000], 1)[1], 1200);
});

test('monthlySavings is floored at 0 when the net worth decreases', () => {
  const s = load().ctx.monthlySavings([5000, 1000, 1000, 3000], 1);
  assert.equal(s[1], 0);
  assert.equal(s[2], 0);
  assert.equal(s[3], 2000);
});

test('the right axis of the home chart starts at 0 when the savings are floored at 0', () => {
  const {ctx} = load();
  const savings = ctx.monthlySavings([5000, 1000, 1000, 3000], 1);
  const html = ctx.drawChart(['a', 'b', 'c', 'd'], [
    {color: '#0a0', type: 'bar', axis: 'right', values: savings},
    {color: '#00f', type: 'line', values: [5000, 1000, 1000, 3000]}]);
  const labels = [...html.matchAll(/text-anchor="start"[^>]*>([^<]*)</g)].map(m => m[1]);
  assert.equal(labels[0], '0');
  assert.ok(labels.every(l => !l.startsWith('-')));
});

test('rateHtml shows the yield in EUR with the yield in the account currency below it', () => {
  const rateHtml = load().get('rateHtml');
  const eur = plain(rateHtml(0.123, 0.041, 'CHF'));
  assert.match(eur, /12,3 %<\/span><small class="native-rate mut" title="[^"]*CHF[^"]*">4,1 % CHF<\/small>/);
  assert.doesNotMatch(plain(rateHtml(0.123, 0.041, 'EUR')), /small/);
  assert.doesNotMatch(plain(rateHtml(0.123, null, 'CHF')), /small/);
  assert.match(plain(rateHtml(0.05, -0.02, 'USD')), /<small class="native-rate mut neg"/);
  assert.match(rateHtml(null, 0.1, 'CHF'), /–/);
});

test('rateCells renders one cell per period', () => {
  const rateCells = load().get('rateCells');
  const cells = rateCells({y1: 0.1, n1: 0.05, y2: null, n2: null, y4: null, n4: null, y3: null, n3: null, y5: 0.2, n5: 0.1, y8: null, n8: null, y_all: 0.3, n_all: 0.2, currency: 'CHF'});
  assert.equal(cells.match(/<td class="n">/g).length, 7);
  assert.equal(cells.match(/<small/g).length, 3);
});

const FX_ACCOUNT = {account: {id: 'Suisse', type: 'Courant', bank: 'B', currency: 'CHF', status: 'Open', mode: 'flow'}, interests: null, deposits: []};
const FX_META = {categories: [], currencies: ['CHF', 'USD', 'EUR', 'USD']};
const fxPage = txs => load(async url => ({json: async () => (url.includes('transactions') ? txs : url.endsWith('/meta') ? FX_META : FX_ACCOUNT)}));
const TX = {id: 1, date: '2024-01-01', amount_main: -80, balance_main: -80, native_amount: -160, native_balance: -160, description: 'US', in_budget: null};

test('the new entry form of an account in a foreign currency has a single amount, in that currency, no original currency, and no automatic conversion field', async () => {
  const {ctx, els} = fxPage([TX]);
  await ctx.account('Suisse');
  const html = els['#main'].innerHTML;
  assert.equal((html.match(/<label>Montant/g) || []).length, 1);
  assert.match(html, /<label>Montant \(CHF\)<input id="f_amt" size="12"><\/label>/);
  assert.doesNotMatch(html, /f_fxc|f_fxa|Devise d'origine|Montant d'origine|placeholder="auto"/);
});

test('an account with a default category has no category column nor category field; the category is chosen at the top of the account', async () => {
  const fixedAccount = {...FX_ACCOUNT, account: {...FX_ACCOUNT.account, default_category: 'Courses'}};
  const calls = [];
  const page = (info) => load(async (url, init) => { calls.push({url, method: init?.method, body: init?.body && JSON.parse(init.body)}); return {json: async () => (url.includes('transactions') ? [{...TX, subcategory: 'Loisirs'}] : url.endsWith('/meta') ? {...FX_META, categories: [{subcategory: 'Courses'}, {subcategory: 'Loisirs'}]} : info)}; });
  const free = page(FX_ACCOUNT);
  await free.ctx.account('Suisse');
  assert.deepEqual(heads(free.els['#main'].innerHTML), ['Date', 'Montant €', 'Solde €', 'Montant CHF', 'Solde CHF', 'Description', 'Catégorie']);
  assert.match(free.els['#main'].innerHTML, /<label>Catégorie<select id="f_sub">/);
  assert.match(free.els['#main'].innerHTML, /<label>Catégorie par défaut<select id="a_defcat" onchange="setDefaultCategory\('Suisse'\)"><option value=""><\/option><option>Courses<\/option>/);
  const fixed = page(fixedAccount);
  await fixed.ctx.account('Suisse');
  const html = fixed.els['#main'].innerHTML;
  assert.deepEqual(heads(html), ['Date', 'Montant €', 'Solde €', 'Montant CHF', 'Solde CHF', 'Description']);
  assert.doesNotMatch(html, /id="f_sub"|<td>Loisirs<\/td>/);
  assert.match(html, /<option selected>Courses<\/option>/);
  fixed.mk('#a_defcat').value = '';
  await fixed.ctx.setDefaultCategory('Suisse');
  assert.deepEqual(calls.find(c => c.method === 'PUT').body, {default_category: ''});
});

test('the date of a transaction never wraps (a nowrap cell), in the account and in the search', async () => {
  const {ctx, els} = fxPage([TX]);
  await ctx.account('Suisse');
  assert.match(els['#main'].innerHTML, /<td class="nw">2024-01-01<\/td>/);
  assert.match(require('node:fs').readFileSync(require('node:path').join(__dirname, '../../static/style.css'), 'utf8'), /td\.nw\{white-space:nowrap\}/);
});

test('the balance of the account is shown at the top right, big like the net worth: the one of today, in the currency of the application, and in the one of the account below it', async () => {
  const future = new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10);
  const txs = [{...TX, id: 3, date: future, balance_main: 999, native_balance: 999}, {...TX, id: 2, date: '2024-01-02', balance_main: -80, native_balance: -160}, {...TX, id: 1, balance_main: 5, native_balance: 10}];
  const {ctx, els} = fxPage(txs);
  await ctx.account('Suisse');
  const html = els['#main'].innerHTML;
  assert.match(html, /^<div class="account-head"><h2><span class="d">Suisse<\/span>[\s\S]*<\/h2>\s*<div class="account-balance"><div class="mut">Solde<\/div><div class="big">[^<]*80[^<]*<\/div><div class="mut d">[^<]*160[^<]*<\/div><\/div><\/div>/);
  assert.doesNotMatch(html, /<div class="big">999/);                       // a transaction in the future is not in the balance of today
  const same = load(async url => ({json: async () => (url.includes('transactions') ? [{...TX, balance_main: 42}] : url.endsWith('/meta') ? {categories: [], currencies: ['EUR'], master_currency: 'EUR'} : {...FX_ACCOUNT, account: {...FX_ACCOUNT.account, currency: 'EUR'}})}));
  await same.ctx.account('Suisse');
  assert.match(same.els['#main'].innerHTML, /<div class="big">42[^<]*<\/div><\/div><\/div>/);   // same currency: no second line
});

test('balance and snapshot accounts do not take an original amount', async () => {
  const {ctx, els} = load(async url => ({json: async () => (url.includes('transactions') ? [] : url.endsWith('/meta') ? FX_META : {...FX_ACCOUNT, account: {...FX_ACCOUNT.account, mode: 'snapshot'}})}));
  await ctx.account('Suisse');
  assert.doesNotMatch(els['#main'].innerHTML, /f_fxa/);
});

test('transactions table shows the original amount and currency next to the amount in the account currency', async () => {
  const {ctx, els} = fxPage([{...TX, fx_currency: 'USD', fx_amount: -100, fx_auto: 1}, {...TX, id: 2, fx_currency: null, fx_amount: null}]);
  await ctx.account('Suisse');
  const html = els['#main'].innerHTML;
  assert.match(html, /Montant CHF[\s\S]*Solde CHF[\s\S]*Montant d'origine[\s\S]*Devise d'origine[\s\S]*Description/);
  const row = plain(html.match(/<tr id="tx-1"><td class="nw">2024-01-01<\/td>.*?<\/tr>/s)[0]);
  assert.match(row, /-160,00[\s\S]*-160,00[\s\S]*-100,00\s*<\/td><td>USD<\/td><td>US/);
});

test('the original amount columns only appear once a transaction has one', async () => {
  const {ctx, els} = fxPage([TX]);
  await ctx.account('Suisse');
  assert.doesNotMatch(els['#main'].innerHTML, /Montant d'origine<\/th>|Montant d'origine <button/);
});

test('editing a transaction shows its amount in the currency of the account, even when it was converted', async () => {
  const {ctx, els} = fxPage([]);
  await ctx.account('Suisse');
  ctx.editTx({...TX, fx_currency: 'USD', fx_amount: -100, fx_auto: 1, native_amount: -165});
  assert.equal(els['#f_amt'].value, -165);
});

test('saving a new transaction sends no original amount; editing one keeps the original amount it has', async () => {
  const calls = [];
  const {ctx, mk} = load(async (url, init) => {
    calls.push({url, method: init?.method, body: init?.body && JSON.parse(init.body)});
    return {json: async () => (url.includes('transactions') ? [] : url.endsWith('/meta') ? FX_META : FX_ACCOUNT)};
  });
  await ctx.account('Suisse');
  mk('#f_date').value = '2024-03-01';
  mk('#f_amt').value = '-100';
  await ctx.saveTx('Suisse');
  const post = calls.find(c => c.body && c.body.date === '2024-03-01');
  assert.equal(post.body.native_amount, '-100');
  assert.equal(post.body.fx_currency, null);
  assert.equal(post.body.fx_amount, null);
  ctx.editTx({...TX, id: 7, fx_currency: 'USD', fx_amount: -100, fx_auto: 1, native_amount: -165});
  mk('#f_date').value = '2024-03-02';
  await ctx.saveTx('Suisse');
  const put = calls.find(c => c.method === 'PUT');
  assert.equal(put.body.fx_currency, 'USD');
  assert.equal(put.body.fx_amount, -100);
});

/* ---------------------------------------------------------------- master currency of the application */
// the page loads its own data when the script starts: let it finish before driving another page
const settle = () => new Promise(r => setTimeout(r, 10));
const masterPage = (master, extra = {}) => load(async url => {
  const body = {
    accounts: [{id: 'Courant', status: 'Open', type: 'Courant', bank: 'B', availability: 0, last_date: '2024-01-01', currency: 'EUR', balance_main: 200, balance_native: 100},
               {id: 'Suisse', status: 'Open', type: 'Courant', bank: 'B', availability: 0, last_date: '2024-01-01', currency: 'CHF', balance_main: 200, balance_native: 200}],
    meta: {categories: [], currencies: ['CHF', 'USD', 'EUR', 'USD'], master_currency: master, types: [], banks: []},
    networth: [], interests: [],
  };
  const key = Object.keys(body).find(k => url.includes(k));
  return {json: async () => (extra[key] ?? body[key] ?? {})};
});

test('amounts are shown in the master currency of the application', async () => {
  const {ctx, els} = masterPage('CHF');
  await ctx.home();
  const html = plain(els['#main'].innerHTML);
  assert.match(html, /Solde CHF/);
  assert.doesNotMatch(html, /Solde €/);
  assert.match(html, /200,00 CHF/);
});

test('only the accounts that are not in the master currency show their balance in their own currency', async () => {
  const {ctx, els} = masterPage('CHF');
  await ctx.home();
  const rows = plain(els['#main'].innerHTML).match(/<tr class="click".*?<\/tr>/gs);
  assert.match(rows.find(r => r.includes('Courant')), /200,00 CHF<\/td><td class="fit">[^<]*<\/td><td class="n mut">100,00 €<\/td>/);   // EUR account: native balance shown, after the balance in the master currency and its date
  const heads = [...els['#main'].innerHTML.match(/<table class="data"><thead><tr>(.*?)<\/tr>/s)[1].matchAll(/<th[^>]*>([^<]*?)(?: <button|<\/th>)/g)].map(m => m[1]);
  assert.deepEqual(heads, ['Compte', 'Solde CHF', 'Dernière MAJ', 'Solde (devise)', 'Type', 'Banque']);
  assert.doesNotMatch(rows.find(r => r.includes('Suisse')), /<td class="n mut">[^<\s]/);                // CHF account: it is the master currency
});

test('the home chart is in the master currency', async () => {
  const {ctx, els} = masterPage('USD', {networth: [{month: '2024-01', total: 5}, {month: '2024-02', total: 6}]});
  await ctx.home();
  assert.equal(plain(els['#main'].innerHTML).match(/\$/g).length > 0, true);
  assert.doesNotMatch(els['#main'].innerHTML, /Patrimoine: [\d  ]+ €/);
});

test('account page: the amount columns follow the master currency', async () => {
  const {ctx, els} = load(async url => ({json: async () => (url.includes('transactions') ? [] : url.endsWith('/meta') ? {categories: [], currencies: ['EUR'], master_currency: 'CHF'} : {...FX_ACCOUNT, account: {...FX_ACCOUNT.account, currency: 'EUR'}})}));
  await ctx.account('Courant');
  const html = els['#main'].innerHTML;
  assert.match(html, /Montant CHF[\s\S]*Solde CHF[\s\S]*Montant €[\s\S]*Solde €/);  // master currency columns, then the ones of the EUR account
  const same = load(async url => ({json: async () => (url.includes('transactions') ? [] : url.endsWith('/meta') ? {categories: [], currencies: ['CHF'], master_currency: 'CHF'} : FX_ACCOUNT)}));
  await same.ctx.account('Suisse');
  assert.equal((same.els['#main'].innerHTML.match(/>Montant CHF </g) || []).length, 1);  // no duplicated native columns
});

test('administration page lets the master currency be changed, and reloads everything', async () => {
  const calls = [];
  const {ctx, els, mk} = load(async (url, init) => {
    calls.push({url, body: init?.body && JSON.parse(init.body)});
    return {json: async () => (url.endsWith('/meta') ? {categories: [], types: [], banks: [], currencies: ['CHF', 'USD', 'EUR'], master_currency: 'CHF'} : [])};
  });
  await settle();
  await ctx.admin();
  assert.match(els['#main'].innerHTML, /<option selected>CHF<\/option>/);
  mk('#m_cur').value = 'USD';
  await ctx.setMaster();
  assert.deepEqual(calls.find(c => c.url === '/api/master_currency').body, {currency: 'USD'});
  assert.match(els['#main'].innerHTML, /Devise principale modifiée/);
});

test('administration page: a table gives the general category of each category, saved when the field changes', async () => {
  const calls = [];
  let rows = [{subcategory: 'Courses', category: 'Alimentation'}, {subcategory: 'Paie', category: 'Salaire'}, {subcategory: 'Neuf', category: null}];
  const {ctx, els, mk} = load(async (url, init) => {
    calls.push({url, body: init?.body && JSON.parse(init.body)});
    if (url.endsWith('/meta')) return {json: async () => ({categories: [], types: [], banks: [], currencies: ['EUR'], master_currency: 'EUR'})};
    return {json: async () => (url.endsWith('/categories') ? rows : [])};
  });
  await settle();
  await ctx.admin();
  const html = els['#catmap'].innerHTML;
  assert.match(html, /<th>Catégorie<\/th><th>Catégorie générale<\/th>/);
  assert.match(html, /<td>Courses<\/td><td><input[^>]*value="Alimentation"[^>]*data-sub="Courses"/);
  assert.match(html, /data-sub="Neuf"/);
  assert.match(html, /<datalist id="generals"><option>Alimentation<\/option><option>Salaire<\/option><\/datalist>/);
  rows = [{subcategory: 'Neuf', category: 'Divers'}];
  await ctx.saveGeneralCategory({dataset: {sub: 'Neuf'}, value: 'Divers'});
  assert.deepEqual(calls.find(c => c.url === '/api/categories' && c.body).body, {subcategory: 'Neuf', category: 'Divers'});
  assert.match(els['#catmap'].innerHTML, /value="Divers"/);   // the table is read again
});

test('administration page: the master currency and the exchange rates are side by side, the Internet update is on the form line with its explanation as a tooltip, the rates are collapsed', async () => {
  const {ctx, els} = load(async url => ({json: async () => (url.endsWith('/meta') ? {categories: [], types: [], banks: [], currencies: ['CHF', 'EUR'], master_currency: 'EUR'} : [])}));
  await settle();
  await ctx.admin();
  const html = els['#main'].innerHTML;
  assert.match(html, /<div class="admin-pair">\s*<div class="card"><b>Devise principale<\/b>[\s\S]*<div class="card"><b>Taux de change<\/b>[\s\S]*<\/details><\/div>\s*<\/div>\s*<div class="card"><b>Format des nombres/);
  assert.match(html, /onclick="addFx\(\)">Ajouter<\/button>\s*<span class="vsep"><\/span><button onclick="refreshRates\(\)" title="Un taux par semaine/);
  assert.doesNotMatch(html, /<div class="mut"[^>]*>(Un taux par semaine|Tous les montants, soldes)/);   // no visible explanations
  assert.match(html, /<details class="fx-details"><summary>Taux enregistrés<\/summary><div id="fxl">/);
  assert.doesNotMatch(html, /<details class="fx-details" open/);
});

test('administration page shows the refusal of an unknown master currency', async () => {
  const {ctx, els, mk} = load(async url => ({json: async () => (url.endsWith('/meta') ? {categories: [], types: [], banks: [], currencies: ['EUR'], master_currency: 'EUR'} : url.endsWith('master_currency') ? {error: 'no FX rates for JPY'} : [])}));
  await settle();
  await ctx.admin();
  mk('#m_cur').value = 'JPY';
  await ctx.setMaster();
  assert.match(els['#m_err'].textContent, /no FX rates for JPY/);
});

test('a master currency that is not a currency code is ignored', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const {ctx, els} = masterPage(evil, {networth: [{month: '2024-01', total: 5}, {month: '2024-02', total: 6}]});
  await ctx.home();
  assert.doesNotMatch(els['#main'].innerHTML, /<img/);
  assert.match(els['#main'].innerHTML, /Solde €/);
});

test('administration page retrieves the exchange rates from the internet on demand and shows the outcome', async () => {
  const calls = [];
  const {ctx, els} = load(async (url, init) => {
    calls.push({url, method: init?.method});
    if (url.endsWith('/meta')) return {json: async () => ({categories: [], types: [], banks: [], currencies: ['CHF', 'EUR'], master_currency: 'EUR'})};
    return {json: async () => (url.endsWith('fx/refresh') ? {added: 3, currencies: {CHF: 3}, errors: [], offline: false, message: '3 taux de change ajoutés <b>(CHF : 3)</b>'} : [])};
  });
  await settle();
  await ctx.admin();
  assert.match(els['#main'].innerHTML, /onclick="refreshRates\(\)"/);
  await ctx.refreshRates();
  assert.ok(calls.some(c => c.url === '/api/fx/refresh' && c.method === 'POST'));
  assert.match(els['#main'].innerHTML, /3 taux de change ajoutés &lt;b&gt;/);   // the message is text, not HTML
});

test('a failed update of the exchange rates is shown', async () => {
  const {ctx, els} = load(async url => ({json: async () => (url.endsWith('/meta') ? {categories: [], types: [], banks: [], currencies: ['EUR'], master_currency: 'EUR'} : url.endsWith('fx/refresh') ? {error: 'boom'} : [])}));
  await settle();
  await ctx.admin();
  await ctx.refreshRates();
  assert.match(els['#fx_status'].textContent, /boom/);
});

/* ---------------------------------------------------------------- search of transactions */
const FOUND = [
  {id: 7, account: 'Suisse', currency: 'CHF', date: '2024-02-20', amount_main: 100, native_amount: 200, fx_currency: null, fx_amount: null, description: 'Virement <b>', subcategory: 'Paie', category: 'Salaire'},
  {id: 8, account: 'Courant', currency: 'EUR', date: '2024-01-10', amount_main: -50, native_amount: -50, fx_currency: 'USD', fx_amount: -55, description: 'Hotel', subcategory: null, category: null},
];
const searchApp = (rows = FOUND, calls = []) => load(async url => {
  calls.push(url);
  const body = url.includes('/search') ? {rows, total: rows.length, truncated: false} : url.includes('/meta') ? {categories: [{category: 'Salaire', subcategory: 'Paie'}, {category: 'Divers', subcategory: 'Loisirs'}], currencies: ['EUR'], master_currency: 'EUR'}
    : url.includes('accounts') ? [{id: 'Courant'}, {id: 'Suisse'}] : {};
  return {json: async () => body};
});

test('the search page offers every criterion: text, account, category, dates and amounts', async () => {
  const {ctx, els} = searchApp();
  await ctx.searchPage();
  const html = els['#main'].innerHTML;
  for (const id of ['s_text', 's_account', 's_category', 's_subcategory', 's_date_from', 's_date_to', 's_amount_min', 's_amount_max']) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(html, /<option>Courant<\/option><option>Suisse<\/option>/);
  assert.match(html, /id="s_category"><option value="">\(tous\)<\/option><option>Divers<\/option><option>Salaire<\/option>/);
});

test('searching sends only the filled criteria and links each result to its transaction in its account', async () => {
  const calls = [];
  const {ctx, els, mk} = searchApp(FOUND, calls);
  await ctx.searchPage();
  mk('#s_text').value = ' café ';
  mk('#s_amount_min').value = '12,5';
  await ctx.searchRun();
  assert.ok(calls.includes('/api/search?text=caf%C3%A9&amount_min=12%2C5'));
  const html = plain(els['#s_res'].innerHTML);
  assert.match(html, /href="#\/account\/Suisse\/tx\/7">voir<\/a>/);
  assert.match(html, /location\.hash='#\/account\/Courant\/tx\/8'/);
  assert.match(html, /Montant du compte[\s\S]*Montant d'origine/);   // a CHF account, and an original amount
  assert.match(html, /200,00 CHF/);
});

test('the search results escape the texts and encode the account in the link', async () => {
  const {ctx, els} = searchApp([{...FOUND[0], account: 'A b/c', description: '<img src=x onerror=alert(1)>'}]);
  await ctx.searchPage();
  await ctx.searchRun();
  const html = els['#s_res'].innerHTML;
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /#\/account\/A%20b%2Fc\/tx\/7/);
});

test('no result, a truncated result and an error are said', async () => {
  const empty = searchApp([]);
  await empty.ctx.searchPage();
  await empty.ctx.searchRun();
  assert.match(empty.els['#s_res'].innerHTML, /Aucune écriture trouvée/);
  const {ctx, els} = load(async url => ({json: async () => (url.includes('/search') ? {rows: FOUND, total: 900, truncated: true} : url.includes('/meta') ? {categories: [], master_currency: 'EUR'} : [])}));
  await ctx.searchPage();
  await ctx.searchRun();
  assert.match(els['#s_res'].innerHTML, /900 écritures correspondent : les 2 plus récentes/);
  const failing = load(async url => ({json: async () => (url.includes('/search') ? {error: 'Date de début invalide : hier'} : url.includes('/meta') ? {categories: [], master_currency: 'EUR'} : [])}));
  await failing.ctx.searchPage();
  await failing.ctx.searchRun();
  assert.equal(failing.els['#s_err'].textContent, 'Date de début invalide : hier');
});

test('coming back to the search page runs the previous search again, and clearing forgets it', async () => {
  const calls = [];
  const {ctx, els, mk} = searchApp(FOUND, calls);
  await ctx.searchPage();
  mk('#s_text').value = 'hotel';
  await ctx.searchRun();
  calls.length = 0;
  await ctx.searchPage();
  assert.ok(calls.includes('/api/search?text=hotel'));
  assert.match(els['#main'].innerHTML, /id="s_text" value="hotel"/);
  mk('#s_text').value = '';
  await ctx.searchPage();   // the fields are re-created empty by the page
  await ctx.searchClear();
  calls.length = 0;
  await ctx.searchPage();
  assert.deepEqual(calls.filter(u => u.includes('/search')), []);
});

test('the route #/account/<id>/tx/<n> shows the account with transaction n highlighted and a way back to the search', async () => {
  const calls = [];
  const {ctx, els} = load(async url => {
    calls.push(url);
    return {json: async () => (url.includes('transactions') ? [{...TX, id: 1}, {...TX, id: 3, description: 'cherchée'}] : url.endsWith('/meta') ? FX_META : FX_ACCOUNT)};
  });
  await ctx.account('Suisse', '', 3);
  assert.ok(calls.includes('/api/account/Suisse/transactions'));
  const html = els['#main'].innerHTML;
  assert.match(html, /<tr id="tx-3" class="hl">/);
  assert.match(html, /<tr id="tx-1"><td class="nw">/);
  assert.match(html, /Retour à la recherche/);
  assert.doesNotMatch(html, /Écriture introuvable/);
});

test('a transaction that no longer exists is reported, and the usual account page has no highlighted row', async () => {
  const {ctx, els} = fxPage([TX]);
  await ctx.account('Suisse', '', 99);
  assert.match(els['#main'].innerHTML, /Écriture introuvable/);
  await ctx.account('Suisse');
  assert.doesNotMatch(els['#main'].innerHTML, /class="hl"|Retour à la recherche|limit=/);
});

test('route sends #/search to the search page and #/account/<id>/tx/<n> to the account', async () => {
  const calls = [];
  const {ctx} = load(async url => {
    calls.push(url);
    return {json: async () => (url.includes('transactions') ? [] : url.endsWith('/meta') ? FX_META : url.includes('accounts') ? [] : FX_ACCOUNT)};
  });
  await settle();
  calls.length = 0;
  ctx.location.hash = '#/search';
  await ctx.route();
  assert.ok(calls.some(u => u.endsWith('/accounts')) && !calls.some(u => u.includes('transactions')));
  calls.length = 0;
  ctx.location.hash = '#/account/Suisse/tx/12';
  await ctx.route();
  assert.ok(calls.includes('/api/account/Suisse/transactions'));
});

/* ---------------------------------------------------------------- responsive layout */
test('the panes of the pages stack on a narrow screen: classes instead of fixed widths', async () => {
  const {ctx, els} = fxPage([TX]);
  await ctx.account('Suisse');
  assert.match(els['#main'].innerHTML, /<div class="account-grid solo"><div class="g-tx">/);
  assert.doesNotMatch(els['#main'].innerHTML, /min-width:\d+px/);
  const home = masterPage('EUR');
  await home.ctx.home();
  assert.equal((home.els['#main'].innerHTML.match(/<details class="pane"/g) || []).length, 3);
  assert.doesNotMatch(home.els['#main'].innerHTML, /min-width:\d+px/);
});

test('the blocks by bank, year and type are collapsed by default, and stay as the user left them when the page is redrawn', async () => {
  const {ctx, els} = masterPage('EUR');
  await ctx.home();
  const panes = html => html.match(/<details class="pane"[^>]*>/g);
  assert.equal(panes(els['#main'].innerHTML).length, 3);
  assert.ok(panes(els['#main'].innerHTML).every(p => !p.includes(' open')));
  for (const title of ['Par banque', 'Par année de disponibilité', 'Par type']) assert.match(els['#main'].innerHTML, new RegExp(`<summary><h3>${title}</h3></summary>`));
  ctx.paneToggle('bank', true);   // the user opens « Par banque »
  await ctx.home();
  const [bank, year, type] = panes(els['#main'].innerHTML);
  assert.match(bank, / open /);
  assert.ok(!year.includes(' open') && !type.includes(' open'));
  ctx.paneToggle('bank', false);
  await ctx.home();
  assert.ok(panes(els['#main'].innerHTML).every(p => !p.includes(' open')));
});

test('the blocks by category and by period of the spending page are collapsible, collapsed by default', async () => {
  const report = {categories: [{category: 'Courses', total: 10, pct: 1}], series: [{period: '2024-01', spread: 1, raw: 1, avg12: 1}], matrix: {Courses: {'2024-01': 1}}, excluded: [], all_categories: ['Courses']};
  const {ctx, els} = load(async url => ({json: async () => (url.includes('spending') ? report : url.includes('meta') ? {categories: [], master_currency: 'EUR'} : [])}));
  await settle();
  await ctx.spending();
  const html = els['#main'].innerHTML;
  assert.match(html, /<details class="pane"[^>]*><summary><h3>Par catégorie générale<\/h3><\/summary><table id="sp-category">[\s\S]*<\/table><\/details>/);
  assert.match(html, /<details class="pane"[^>]*><summary><h3>Par période<\/h3><\/summary><div class="scroll"[\s\S]*<\/table><\/div><\/details>/);
  assert.doesNotMatch(html, /<details[^>]* open/);
});

const todayIso = (monthsAgo = 0) => { const d = new Date(); d.setMonth(d.getMonth() - monthsAgo); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

test('the availability is not a column: it shows when hovering on the name of the account; the last update has a column', async () => {
  const {ctx, els} = masterPage('EUR', {accounts: [
    {id: 'PER', status: 'Open', type: 'Livret', bank: 'B', availability: 2035, last_date: todayIso(), currency: 'EUR', balance_main: 10, balance_native: 10},
    {id: 'Courant', status: 'Open', type: 'Courant', bank: 'B', availability: 0, last_date: todayIso(), currency: 'EUR', balance_main: 5, balance_native: 5}]});
  await ctx.home();
  const html = els['#main'].innerHTML;
  assert.doesNotMatch(html, /Dispo\./);
  assert.match(html, /<td title="Disponibilité: 2035">PER<\/td>/);
  assert.match(html, /<td title="Disponibilité: Immédiate">Courant<\/td>/);
  const row = html.match(/<tr class="click"[^>]*><td title="Disponibilité: 2035">.*?<\/tr>/s)[0];
  assert.equal((row.match(/<td/g) || []).length, 6);   // name, balance, last update, native balance, type, bank
  assert.ok(row.includes('<td class="fit">' + todayIso() + '</td>'));
});

test('the accounts table is filterable by type, bank and date of the last update, and sortable on every column', async () => {
  const {ctx, els} = masterPage('EUR');
  await ctx.home();
  const html = els['#main'].innerHTML;
  const filters = html.match(/<tr class="filters">(.*?)<\/tr>/s)[1];
  assert.deepEqual([...filters.matchAll(/aria-label="Filtrer ([^"]+)"/g)].map(m => m[1]), ['Dernière MAJ', 'Type', 'Banque']);
  assert.equal((html.match(/class="sort(?: on)?"/g) || []).length, 6);
});

test('the accounts of the overview are sorted by name at first, and the sort chosen is remembered when the page is left and come back to', async () => {
  const acc = (id, balance_main) => ({id, status: 'Open', type: 'Livret', bank: 'B', availability: 0, last_date: todayIso(), currency: 'EUR', balance_main, balance_native: balance_main});
  const {ctx, els, get} = masterPage('EUR', {accounts: [acc('Livret B', 300), acc('Compte A', 100), acc('PEA C', 200)]});
  const namesIn = html => [...html.matchAll(/<tr class="click"[^>]*><td[^>]*>([^<]*)</g)].map(m => m[1]);
  const names = () => namesIn(els['#main'].innerHTML);
  const sortButton = i => els['#main'].innerHTML.match(new RegExp('<button class="([^"]*)" id="ts-\\d+-' + i + '"[^>]*>([^<]*)<'));
  await ctx.home();
  assert.deepEqual(names(), ['Compte A', 'Livret B', 'PEA C']);                           // by name, not by balance
  assert.deepEqual(sortButton(0).slice(1), ['sort on', '▲']);                             // and the header says it
  assert.deepEqual(sortButton(1).slice(1), ['sort', '⇅']);
  const id = () => Number(els['#main'].innerHTML.match(/id="tb-(\d+)"/)[1]);
  ctx.tableSort(id(), 1);                                                                  // by balance, ascending
  ctx.tableSort(id(), 1);                                                                  // descending
  assert.deepEqual(namesIn(els['#tb-' + id()].innerHTML), ['Livret B', 'PEA C', 'Compte A']);   // the body is redrawn in place
  await ctx.home();                                                                        // leaving the page and coming back
  assert.deepEqual(names(), ['Livret B', 'PEA C', 'Compte A']);
  assert.deepEqual(sortButton(1).slice(1), ['sort on', '▼']);
  ctx.tableSort(id(), 1);                                                                  // no sort any more: the original order (balance, biggest first)
  assert.deepEqual(get('HOME_SORT'), null);
  await ctx.home();
  assert.deepEqual(names(), ['Livret B', 'PEA C', 'Compte A']);
  assert.deepEqual(sortButton(0).slice(1), ['sort', '⇅']);
});

test('the accounts table ends with the total of the balance in the master currency, of the filtered accounts only', async () => {
  const acc = (id, bank, type, balance_main) => ({id, status: 'Open', type, bank, availability: 0, last_date: todayIso(), currency: 'EUR', balance_main, balance_native: balance_main});
  const {ctx, els, get} = masterPage('EUR', {accounts: [acc('A', 'X', 'Livret', 100), acc('B', 'Y', 'PEA', 250.5), acc('C', 'X', 'PEA', -50)]});
  await ctx.home();
  const total = () => plain(els['#main'].innerHTML.match(/<tfoot[^>]*>(.*?)<\/tfoot>/s)[1]);
  assert.match(total(), /<tr class="total"><td class="s">Total<\/td><td class="n ">300,50 €<\/td><td><\/td><td><\/td><td><\/td><td><\/td><\/tr>/);
  const id = Number(els['#main'].innerHTML.match(/id="tb-(\d+)"/)[1]);
  const bank = get('tables').get(id).cols.findIndex(c => c.label === 'Banque');
  ctx.tableFilter(id, bank, String(get('tables').get(id).cols[bank].options.indexOf('X')));   // only the accounts of bank X
  assert.match(plain(els[`#tf-${id}`].innerHTML), /<td class="n ">50,00 €<\/td>/);
  ctx.tableFilter(id, bank, '');
  assert.match(plain(els[`#tf-${id}`].innerHTML), /300,50 €/);
});

test('the blocks by bank, year and type are below the accounts table', async () => {
  const {ctx, els} = masterPage('EUR');
  await ctx.home();
  const html = els['#main'].innerHTML, at = text => html.indexOf(text);
  assert.ok(at('<h3>Comptes</h3>') > 0 && at('<h3>Comptes</h3>') < at('Par banque') && at('Par banque') < at('Par année de disponibilité') && at('Par année de disponibilité') < at('Par type'));
  assert.ok(at('</table>') < at('Par banque') || at('</tfoot>') < at('Par banque'));
});

test('an amount that rounds to zero is shown as 0, never -0, and is not negative', () => {
  const {get} = load(), num = get('num'), cls = get('cls');
  assert.equal(plain(num(-0.004)), '0,00 €');
  assert.equal(plain(num(-1e-12)), '0,00 €');
  assert.equal(plain(num(-0)), '0,00 €');
  assert.equal(plain(num(-0.006)), '-0,01 €');
  assert.equal(cls(-0.004), '');
  assert.equal(cls(-0.006), 'neg');
});

test('closed accounts have a grey row, and a balance that is never red nor -0', async () => {
  const acc = (id, status, balance_main) => ({id, status, type: 'Courant', bank: 'B', availability: 0, last_date: todayIso(), currency: 'EUR', balance_main, balance_native: balance_main});
  const {ctx, els, mk} = masterPage('EUR', {accounts: [acc('Ouvert', 'Open', -5), acc('Ferme0', 'Closed', -1e-10), acc('FermeNeg', 'Closed', -3)]});
  mk('#showClosed').checked = true;   // « Montrer les comptes fermés » ticked
  await ctx.home();
  const rows = plain(els['#main'].innerHTML).match(/<tr class="click[^"]*".*?<\/tr>/gs);
  const row = id => rows.find(r => r.includes(`>${id}</td>`));
  assert.match(row('Ouvert'), /^<tr class="click"/);
  assert.match(row('Ouvert'), /<td class="n neg">-5,00 €<\/td>/);
  assert.match(row('Ferme0'), /^<tr class="click closed"/);
  assert.match(row('Ferme0'), /<td class="n ">0,00 €<\/td>/);
  assert.doesNotMatch(row('Ferme0'), /-0/);
  assert.doesNotMatch(row('FermeNeg'), /neg/);   // never red on a closed account
});

test('the « Montrer les comptes fermés » checkbox is next to the title of the accounts table, not at the top of the page', async () => {
  const {ctx, els} = masterPage('EUR');
  await ctx.home();
  const html = els['#main'].innerHTML;
  assert.match(html, /<div class="title-row"><h3>Comptes<\/h3><label><input type="checkbox" id="showClosed"  onchange="home\(\)"> Montrer les comptes fermés<\/label><\/div>/);
  assert.equal((html.match(/id="showClosed"/g) || []).length, 1);
  assert.ok(html.indexOf('id="showClosed"') > html.indexOf('chart-'));   // below the chart
});

test('closed accounts are hidden by default, shown when « Montrer les comptes fermés » is ticked, and the checkbox keeps its state', async () => {
  const acc = (id, status) => ({id, status, type: 'Courant', bank: 'B', availability: 0, last_date: todayIso(), currency: 'EUR', balance_main: 1, balance_native: 1});
  const {ctx, els, mk} = masterPage('EUR', {accounts: [acc('Ouvert', 'Open'), acc('Ferme', 'Closed')]});
  await ctx.home();
  assert.doesNotMatch(els['#main'].innerHTML, />Ferme<\/td>/);
  assert.match(els['#main'].innerHTML, />Ouvert<\/td>/);
  assert.doesNotMatch(els['#main'].innerHTML, /id="showClosed" checked/);
  mk('#showClosed').checked = true;
  await ctx.home();
  assert.match(els['#main'].innerHTML, />Ferme<\/td>/);
  assert.match(els['#main'].innerHTML, /id="showClosed" checked/);
  mk('#showClosed').checked = false;
  await ctx.home();
  assert.doesNotMatch(els['#main'].innerHTML, />Ferme<\/td>/);
});

/* ---------------------------------------------------------------- accounts shown without the amounts */
const typedPage = (type, currency = 'EUR') => load(async url => ({json: async () => (url.includes('transactions') ? [TX] : url.endsWith('/meta') ? {categories: [], currencies: ['EUR', 'CHF'], master_currency: 'EUR'}
  : {...FX_ACCOUNT, account: {...FX_ACCOUNT.account, type, currency}})}));
const heads = html => [...html.match(/<table class="data"><thead><tr>(.*?)<\/tr>/s)[1].matchAll(/<th[^>]*>([^<]*?)(?: <button|<\/th>)/g)].map(m => m[1]).filter(Boolean);

test('the transactions of Assurance Vie, PER, PERCO, PEA, Actions, PEE and Investment accounts have no Montant column', async () => {
  for (const type of ['Assurance Vie', 'PER', 'PERCO', 'PEA', 'Actions', 'PEE', 'Investment']) {
    const {ctx, els} = typedPage(type);
    await ctx.account('X');
    const html = els['#main'].innerHTML;
    assert.deepEqual(heads(html), ['Date', 'Solde €', 'Description', 'Catégorie'], type);
    const row = html.match(/<tr id="tx-1">.*?<\/tr>/s)[0];
    assert.equal((row.match(/<td/g) || []).length, 5, type);   // date, balance, description, sub-category, buttons
  }
});

test('the other accounts keep their Montant columns', async () => {
  for (const type of ['Courant', 'Livret A', 'PEL']) {
    const {ctx, els} = typedPage(type);
    await ctx.account('X');
    assert.deepEqual(heads(els['#main'].innerHTML), ['Date', 'Montant €', 'Solde €', 'Description', 'Catégorie'], type);
  }
});

test('in a foreign currency, both the Montant columns are hidden and the balances stay', async () => {
  const {ctx, els} = typedPage('Actions', 'CHF');
  await ctx.account('X');
  const html = els['#main'].innerHTML;
  assert.deepEqual(heads(html), ['Date', 'Solde €', 'Solde CHF', 'Description', 'Catégorie']);
  assert.equal((html.match(/<tr id="tx-1">.*?<\/tr>/s)[0].match(/<td/g) || []).length, 6);
  const other = typedPage('Courant', 'CHF');
  await other.ctx.account('X');
  assert.deepEqual(heads(other.els['#main'].innerHTML), ['Date', 'Montant €', 'Solde €', 'Montant CHF', 'Solde CHF', 'Description', 'Catégorie']);
});

test('the transaction rows have a pen and a trash icon instead of the words modifier and suppr.', async () => {
  const {ctx, els} = typedPage('Courant');
  await ctx.account('X');
  const row = els['#main'].innerHTML.match(/<tr id="tx-1">.*?<\/tr>/s)[0];
  assert.doesNotMatch(row, />modifier<|>suppr\.</);
  const buttons = [...row.matchAll(/<button class="icon" title="([^"]+)" aria-label="([^"]+)" onclick="([^"]+)"><svg.*?<\/svg><\/button>/gs)];
  assert.deepEqual(buttons.map(b => [b[1], b[2]]), [['Modifier', 'Modifier'], ['Supprimer', 'Supprimer']]);
  assert.match(buttons[0][3], /^editTx\(/);
  assert.equal(buttons[1][3], "delTx(1,'Suisse')");
});

test('the deposits have a trash icon instead of suppr.', async () => {
  const {ctx, els} = load(async url => ({json: async () => (url.includes('transactions') ? [] : url.endsWith('/meta') ? {categories: [], currencies: ['EUR'], master_currency: 'EUR'}
    : {account: {id: 'Livret', type: 'Livret A', bank: 'B', currency: 'EUR', status: 'Open', mode: 'flow'}, interests: null, deposits: [{id: 5, date: '2024-01-01', amount_main: 100}]})}));
  await ctx.account('Livret');
  const row = els['#main'].innerHTML.match(/<tr><td>2024-01-01<\/td><td class="n">100,00[^<]*<\/td>.*?<\/tr>/s)[0];
  assert.doesNotMatch(row, /suppr\./);
  assert.match(row, /<button class="icon" title="Supprimer" aria-label="Supprimer" onclick="delDep\(5,'Livret'\)"><svg/);
});

test('account page layout: transactions, yields and deposits are the areas of a grid that is wide (side by side) or stacked (yields, transactions, deposits)', async () => {
  const {ctx, els} = load(async url => ({json: async () => (url.includes('transactions') ? [TX] : url.endsWith('/meta') ? {categories: [], currencies: ['EUR'], master_currency: 'EUR'}
    : {account: {id: 'Livret', type: 'Livret A', bank: 'B', currency: 'EUR', status: 'Open', mode: 'flow'}, interests: {y1: 0.02}, deposits: [{id: 5, date: '2024-01-01', amount_main: 100}]})}));
  await ctx.account('Livret');
  const html = els['#main'].innerHTML, at = t => html.indexOf(t);
  assert.match(html, /<div class="account-grid "><div class="g-tx">/);
  assert.ok(at('g-tx') < at('g-yields') && at('g-yields') < at('g-deposits'));
  assert.doesNotMatch(html.slice(at('g-yields'), at('g-deposits')), /Versements|d_amt/);   // the yields hold no deposit
  assert.match(html.slice(at('g-deposits')), /<h3>Versements<\/h3>[\s\S]*d_amt[\s\S]*delDep\(5,'Livret'\)/);
  const css = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'static', 'style.css'), 'utf8').replace(/\r/g, '');
  assert.match(css, /\.account-grid\{[^}]*grid-template-areas:"tx yields" "tx deposits"/);                                   // wide
  assert.match(css, /@media\(max-width:840px\)\{\.account-grid:not\(\.solo\)\{[^}]*grid-template-areas:"yields" "tx" "deposits"/);   // stacked
});

/* ---------------------------------------------------------------- guards of the destructive operations (modal windows) */
const guardedPage = (calls = [], balance = 0, failPut = null) => load(async (url, init) => {
  calls.push({url, method: init?.method || 'GET'});
  if (init?.method === 'PUT' && failPut) return {json: async () => ({error: failPut})};
  return {json: async () => (url.endsWith('/accounts') ? [{id: 'Livret A', currency: 'EUR', status: 'Open', balance_main: balance, balance_native: balance}] : url.includes('transactions') ? []
    : url.endsWith('/meta') ? {categories: [], currencies: ['EUR'], master_currency: 'EUR'}
    : {account: {id: 'Livret A', type: 'Livret A', bank: 'B', currency: 'EUR', status: 'Open', mode: 'flow'}, interests: null, deposits: []})};
});
const writes = calls => calls.filter(c => c.method !== 'GET').map(c => c.method + ' ' + c.url);
const shown = els => (els['#guard'] || {innerHTML: ''}).innerHTML;
const tick = () => new Promise(r => setTimeout(r, 0));

/* ---------------------------------------------------------------- categories of the administration page */
const categoryPage = (calls, rows) => load(async (url, init) => {
  calls.push({url, method: init?.method || 'GET', body: init?.body && JSON.parse(init.body)});
  if (url.endsWith('/meta')) return {json: async () => ({categories: [], types: [], banks: [], currencies: ['EUR'], master_currency: 'EUR'})};
  return {json: async () => (url.endsWith('/categories') ? rows : [])};
});
const CATEGORY_ROWS = [{subcategory: 'Courses', category: 'Alimentation', used: 12}, {subcategory: 'Neuve', category: 'Divers', used: 0}, {subcategory: 'Paie', category: 'Salaire', used: 3}];

test('the categories table has a remove button for each category and a button to add one', async () => {
  const {ctx, els} = categoryPage([], CATEGORY_ROWS);
  await settle();
  await ctx.admin();
  assert.equal((els['#catmap'].innerHTML.match(/title="Supprimer la catégorie"/g) || []).length, 3);
  assert.match(els['#catmap'].innerHTML, /data-sub="Neuve"[^>]*onclick="removeCategory\(this\.dataset\.sub\)"/);
  assert.match(els['#main'].innerHTML, /onclick="addCategory\(\)">Ajouter une catégorie<\/button>/);
});

test('the categories are in alphabetical order, whatever the case and the accents', async () => {
  const rows = ['zèbre', 'Banque', 'alpha', 'Épargne', 'Charges'].map(subcategory => ({subcategory, category: 'X', used: 0}));
  const {ctx, els} = categoryPage([], rows);
  await settle();
  await ctx.admin();
  assert.deepEqual([...els['#catmap'].innerHTML.matchAll(/<tr><td>([^<]*)<\/td>/g)].map(x => x[1]), ['alpha', 'Banque', 'Charges', 'Épargne', 'zèbre']);
});

test('removing a category nobody uses needs no confirmation', async () => {
  const calls = [];
  const {ctx, els} = categoryPage(calls, CATEGORY_ROWS);
  await settle();
  await ctx.admin();
  await ctx.removeCategory('Neuve');
  assert.equal(shown(els), '');                                                           // no window
  assert.deepEqual(calls.find(c => c.url.endsWith('categories/delete')).body, {subcategory: 'Neuve'});
});

test('removing a category in use asks for the replacement category among the others, and nothing happens if cancelled', async () => {
  const calls = [];
  const {ctx, els, get, mk} = categoryPage(calls, CATEGORY_ROWS);
  await settle();
  await ctx.admin();
  let done = ctx.removeCategory('Courses');
  await tick();
  const html = shown(els);
  assert.match(html, /« Courses » est utilisée \(12\)/);
  assert.match(html, /<select id="m_f_replacement"><option value="Neuve">Neuve<\/option><option value="Paie">Paie<\/option><option value="">\(sans catégorie\)<\/option><\/select>/);
  get('modalDone')(false);
  await done;
  assert.equal(calls.some(c => c.url.endsWith('categories/delete')), false);
  done = ctx.removeCategory('Courses');
  await tick();
  mk('#m_f_replacement').value = 'Paie';
  get('modalDone')(true);
  await done;
  assert.deepEqual(calls.find(c => c.url.endsWith('categories/delete')).body, {subcategory: 'Courses', replacement: 'Paie'});
});

test('adding a category asks for its general category in the same window; both are required; an existing name is refused', async () => {
  const calls = [];
  const {ctx, els, get, mk} = categoryPage(calls, CATEGORY_ROWS);
  await settle();
  await ctx.admin();
  let done = ctx.addCategory();
  await tick();
  const html = shown(els);
  assert.match(html, /<h2 id="m_title">Nouvelle catégorie<\/h2>/);
  assert.match(html, /Catégorie<input id="m_f_name"[\s\S]*Catégorie générale<input id="m_f_general"[^>]*list="m_f_general_list"><datalist id="m_f_general_list"><option>Alimentation<\/option><option>Divers<\/option><option>Salaire<\/option>/);
  mk('#m_f_name').value = 'Voyages'; mk('#m_f_general').value = '';
  get('modalDone')(true);                                                                 // the general category is missing: the window stays
  assert.match(shown(els), /Nouvelle catégorie/);
  mk('#m_f_general').value = ' Loisirs ';
  get('modalDone')(true);
  await done;
  assert.deepEqual(calls.find(c => c.method === 'POST' && c.url.endsWith('/categories')).body, {subcategory: 'Voyages', category: 'Loisirs'});
  done = ctx.addCategory();
  await tick();
  mk('#m_f_name').value = 'courses'; mk('#m_f_general').value = 'X';
  get('modalDone')(true);
  await tick();
  assert.match(shown(els), /La catégorie « courses » existe déjà/);
  get('modalDone')(true);                                                                 // closes the error window
  await done;
});

test('an account of a bank whose export can be found has a button to import the latest export; the preview shows the file, the import takes that same file', async () => {
  const calls = [];
  const {ctx, els} = load(async (url, init) => {
    calls.push({url, body: init?.body && JSON.parse(init.body)});
    if (url.endsWith('/import')) return {json: async () => ({new: [{date: '2026-11-20', amount: -4.3, description: 'Daily'}], duplicates: 2, committed: false, filename: 'export-operations-1.csv'})};
    return {json: async () => (url.includes('transactions') ? [] : url.endsWith('/meta') ? {categories: [], currencies: ['EUR'], master_currency: 'EUR'}
      : {account: {id: 'Perso', type: 'Courant', bank: 'BoursoBank', currency: 'EUR', status: 'Open', mode: 'flow'}, interests: null, deposits: [], import_format: 'BoursoBank', latest_export: true})};
  });
  await ctx.account('Perso');
  assert.match(els['#main'].innerHTML, /<button title="Importe le dernier fichier[^"]*" onclick="importLatest\('Perso'\)">Importer le dernier export<\/button>/);
  await ctx.importLatest('Perso');
  assert.deepEqual(calls.find(c => c.url.endsWith('/import')).body, {latest: true});
  assert.match(els['#imp'].innerHTML, /Import de export-operations-1\.csv<\/b> : 1 nouvelle\(s\) écriture\(s\), 2 doublon\(s\)/);
  await ctx.importCommit('Perso');
  assert.deepEqual(calls.filter(c => c.url.endsWith('/import')).at(-1).body, {latest: true, name: 'export-operations-1.csv', commit: true});
  const other = load(async url => ({json: async () => (url.includes('transactions') ? [] : url.endsWith('/meta') ? {categories: [], currencies: ['EUR'], master_currency: 'EUR'} : {...FX_ACCOUNT, latest_export: false})}));
  await other.ctx.account('Suisse');
  assert.doesNotMatch(other.els['#main'].innerHTML, /importLatest/);
});

test('a share account entry form: the number of shares is the one of the previous entry, the price is the field to type and is required; the description is automatic', async () => {
  const calls = [];
  const page = (type, mode, txs) => load(async (url, init) => {
    calls.push({url, method: init?.method, body: init?.body && JSON.parse(init.body)});
    return {json: async () => (url.includes('transactions') ? (init?.method === 'POST' ? {id: 9} : txs) : url.endsWith('/meta') ? {categories: [], currencies: ['EUR', 'USD'], master_currency: 'EUR'}
      : {account: {id: 'HPE', type, bank: 'B', currency: 'USD', status: 'Open', mode}, interests: null, deposits: []})};
  });
  const {ctx, els, mk} = page('Actions', 'shares', [{id: 2, date: '2026-11-13', qty: 1221.739, price: 48.09, native_balance: 1}, {id: 1, date: '2026-11-07', qty: 1200, price: 44.77, native_balance: 1}]);
  await ctx.account('HPE');
  const html = els['#main'].innerHTML;
  assert.match(html, /<label>Nb de titres<input id="f_qty" size="10" value="1221\.739"[^>]*><\/label><label>Prix unitaire \*<input id="f_px" size="10" required><\/label>/);
  assert.match(html, /<input id="f_desc" size="34" placeholder="automatique"/);
  mk('#f_date').value = '2026-11-22'; mk('#f_qty').value = '1221.739'; mk('#f_px').value = '  ';
  await ctx.saveTx('HPE');
  assert.match(els['#form_err'].textContent, /Prix unitaire requis/);                      // nothing sent without a price
  assert.equal(calls.some(c => c.method === 'POST'), false);
  mk('#f_px').value = '40,91';
  await ctx.saveTx('HPE');
  assert.deepEqual([calls.find(c => c.method === 'POST').body.price, calls.find(c => c.method === 'POST').body.description], ['40,91', '']);   // the server writes the description
  mk('#f_qty').value = '5'; mk('#f_px').value = '1';
  ctx.resetForm();
  assert.equal(els['#f_qty'].value, 1221.739);                                              // cancelling restores the number of the previous entry
  assert.equal(els['#f_px'].value, '');
  const av = page('Assurance Vie', 'snapshot', [{id: 1, date: '2026-11-07', native_balance: 5}]);
  await av.ctx.account('AV');
  assert.match(av.els['#main'].innerHTML, /<input id="f_desc" size="34" placeholder="automatique"/);
  assert.doesNotMatch(av.els['#main'].innerHTML, /f_px/);
  const plain = page('Courant', 'flow', []);
  await plain.ctx.account('X');
  assert.doesNotMatch(plain.els['#main'].innerHTML, /placeholder="automatique"/);
});

test('deleting an account: a first confirmation, the CSV export, a second confirmation with the name of the account, and only then the deletion', async () => {
  const calls = [], downloads = [];
  const {ctx, els, mk, get} = guardedPage(calls);
  ctx.location.assign = url => { downloads.push(url); calls.push({url, method: 'DOWNLOAD'}); };
  await ctx.account('Livret A');
  assert.match(els['#main'].innerHTML, /<button class="danger" onclick="askDeleteAccount\('Livret A'\)">Supprimer le compte<\/button>/);
  let done = ctx.askDeleteAccount('Livret A');
  await tick();
  assert.match(shown(els), /Supprimer le compte \?[\s\S]*0 écritures[\s\S]*exportées en CSV[\s\S]*<div class="modal-name d">Livret A<\/div>/);
  get('modalDone')(false);                                                                  // cancelled at the first confirmation
  await done;
  assert.deepEqual(downloads, []);
  assert.equal(writes(calls).length, 0);
  done = ctx.askDeleteAccount('Livret A');
  await tick();
  get('modalDone')(true);                                                                   // first confirmation: the export starts
  await tick();
  assert.deepEqual(downloads, ['/api/account/Livret%20A/export.csv']);
  assert.match(shown(els), /Dernière confirmation[\s\S]*conservez-le[\s\S]*id="m_input"/);
  assert.equal(writes(calls).filter(w => w.startsWith('DELETE')).length, 0);                // nothing deleted yet
  mk('#m_input').value = 'Livret';
  get('modalCheck')();
  get('modalDone')(true);                                                                   // the name is not typed: nothing happens
  assert.equal(writes(calls).filter(w => w.startsWith('DELETE')).length, 0);
  mk('#m_input').value = 'Livret A';
  get('modalCheck')();
  get('modalDone')(true);
  await done;
  assert.ok(writes(calls).includes('DELETE /api/account/Livret%20A'));
  assert.equal(ctx.location.hash, '#/');                                                     // back to the overview
});

test('the refusal of the server to delete an account is shown', async () => {
  const {ctx, els, mk, get} = load(async (url, init) => {
    if (init?.method === 'DELETE') return {json: async () => ({error: "Exportez d'abord les écritures du compte en CSV"})};
    return {json: async () => (url.includes('transactions') ? [] : url.endsWith('/meta') ? {categories: [], currencies: ['EUR'], master_currency: 'EUR'}
      : {account: {id: 'X', type: 'Livret', bank: 'B', currency: 'EUR', status: 'Open', mode: 'flow'}, interests: null, deposits: []})};
  });
  ctx.location.assign = () => {};
  await ctx.account('X');
  const done = ctx.askDeleteAccount('X');
  await tick();
  get('modalDone')(true);
  await tick();
  mk('#m_input').value = 'X'; get('modalCheck')(); get('modalDone')(true);
  await tick();
  assert.match(shown(els), /Suppression impossible[\s\S]*Exportez d'abord/);
  get('modalDone')(true);
  await done;
  assert.notEqual(ctx.location.hash, '#/');                                                  // still on the account
});

test('the closing button asks to close the account', async () => {
  const {ctx, els} = guardedPage();
  await ctx.account('Livret A');
  assert.match(els['#main'].innerHTML, /onclick="askCloseAccount\('Livret A'\)">Clôturer le compte/);
});

test('closing an account opens a window asking for its name; nothing is closed until it is typed exactly', async () => {
  const calls = [];
  const {ctx, els, mk, get} = guardedPage(calls);
  await ctx.account('Livret A');
  const done = ctx.askCloseAccount('Livret A');
  await tick();
  const html = shown(els);
  assert.match(html, /role="alertdialog"[\s\S]*<h2 id="m_title">Clôturer le compte \?<\/h2>[\s\S]*<div class="modal-name d">Livret A<\/div>[\s\S]*id="m_input"/);
  assert.match(html, /<button type="submit" class="danger" id="m_ok" disabled>Clôturer le compte<\/button>/);   // the button waits for the name
  for (const typed of ['', 'livret a', 'Livret', 'Livret A ']) {
    mk('#m_input').value = typed;
    get('modalCheck')();
    assert.equal(mk('#m_ok').disabled, true, `"${typed}"`);
    get('modalDone')(true);                                                       // even a forced answer does nothing
    assert.notEqual(shown(els), '', `"${typed}"`);
    assert.deepEqual(writes(calls), []);
  }
  mk('#m_input').value = 'Livret A';
  get('modalCheck')();
  assert.equal(mk('#m_ok').disabled, false);
  get('modalDone')(true);
  await done;
  assert.deepEqual(writes(calls), ['PUT /api/account/Livret%20A']);
  assert.equal(shown(els), '');                                                  // the window is closed
});

test('cancelling the closing window (button or click outside) closes nothing', async () => {
  const calls = [];
  const {ctx, els, get} = guardedPage(calls);
  await ctx.account('Livret A');
  const done = ctx.askCloseAccount('Livret A');
  await tick();
  assert.match(shown(els), /id="m_cancel" onclick="modalDone\(false\)">Annuler/);
  assert.match(shown(els), /onclick="if \(event\.target === this\) modalDone\(false\)"/);   // click outside the window
  get('modalDone')(false);
  await done;
  assert.equal(shown(els), '');
  assert.deepEqual(writes(calls), []);
});

test('Escape cancels the window', async () => {
  const {els, get, listeners} = guardedPage();
  const answer = get('confirmDialog')({title: 'T', message: 'M'});
  await tick();
  assert.notEqual(shown(els), '');
  listeners.keydown.forEach(f => f({key: 'Enter'}));          // another key: nothing
  assert.notEqual(shown(els), '');
  listeners.keydown.forEach(f => f({key: 'Escape'}));
  assert.equal(await answer, false);
  assert.equal(shown(els), '');
});

test('reopening an account needs no confirmation', async () => {
  const calls = [];
  const {ctx, els, get} = guardedPage(calls);
  await ctx.account('Livret A');
  await get('reopenAccount')('Livret A');
  assert.deepEqual(writes(calls), ['PUT /api/account/Livret%20A']);
  assert.equal(shown(els), '');
});

test('the texts of a modal window are escaped', async () => {
  const {els, get} = guardedPage();
  get('confirmDialog')({title: '<b>t</b>', message: '<img src=x onerror=alert(1)>', strong: '<i>nom</i>', require: 'x', inputLabel: '"><script>'});
  await tick();
  assert.doesNotMatch(shown(els), /<img|<i>|<b>t|<script/);
});

test('an account whose balance is not zero cannot be closed: an error window is shown instead of the confirmation', async () => {
  for (const balance of [612.15, -3, 0.01]) {
    const calls = [];
    const {ctx, els, get} = guardedPage(calls, balance);
    await ctx.account('Livret A');
    const done = ctx.askCloseAccount('Livret A');
    await tick();
    const html = plain(shown(els));
    assert.match(html, /<h2 id="m_title">Clôture impossible<\/h2><p id="m_msg">Ce compte ne peut pas être clôturé : son solde n'est pas nul \(/, String(balance));
    assert.doesNotMatch(html, /m_input/);
    assert.match(html, /<button type="button" class="primary" id="m_ok" onclick="modalDone\(true\)">Fermer<\/button>/);
    get('modalDone')(true);
    await done;
    assert.equal(shown(els), '');
    assert.deepEqual(writes(calls), []);
  }
  const {ctx, els, get} = guardedPage([], 612.15);
  await ctx.account('Livret A');
  const done = ctx.askCloseAccount('Livret A');
  await tick();
  assert.match(plain(shown(els)), /\(612,15 €\)\./);
  get('modalDone')(true);
  await done;
});

test('a balance that rounds to zero does not prevent the closing', async () => {
  const {ctx, els, get} = guardedPage([], 0.001);
  await ctx.account('Livret A');
  const done = ctx.askCloseAccount('Livret A');
  await tick();
  assert.match(shown(els), /id="m_input"/);
  get('modalDone')(false);
  await done;
});

test('a refusal of the server at the closing is shown in an error window', async () => {
  const {ctx, els, mk, get} = guardedPage([], 0, "Impossible de clôturer X : son solde n'est pas nul (5,00 EUR)");
  await ctx.account('Livret A');
  const done = ctx.askCloseAccount('Livret A');
  await tick();
  mk('#m_input').value = 'Livret A';
  get('modalDone')(true);
  await tick(); await tick();
  assert.match(shown(els), /<h2 id="m_title">Clôture impossible<\/h2>[\s\S]*solde n'est pas nul \(5,00 EUR\)/);
  get('modalDone')(true);
  await done;
  assert.equal(shown(els), '');
});

test('deleting a transaction or a deposit opens a confirmation window, and does nothing when it is refused', async () => {
  for (const [fn, expected, title] of [['delTx', 'DELETE /api/transaction/7', "Supprimer l'écriture ?"], ['delDep', 'DELETE /api/deposit/7', 'Supprimer le versement ?']]) {
    for (const answer of [false, true]) {
      const calls = [];
      const {ctx, els, get} = guardedPage(calls);
      const done = ctx[fn](7, 'Livret A');
      await tick();
      assert.match(shown(els), new RegExp(`<h2 id="m_title">${title.replace('?', '\\?')}</h2>[\\s\\S]*class="danger" id="m_ok">Supprimer</button>`), fn);
      assert.deepEqual(writes(calls), [], fn);                     // nothing happens before the answer
      get('modalDone')(answer);
      await done;
      assert.equal(shown(els), '');
      assert.deepEqual(writes(calls), answer ? [expected] : [], `${fn} ${answer}`);
    }
  }
});

test('the other error messages (deposit, exchange rate) are error windows, not browser alerts', async () => {
  const {ctx, els, mk, get} = load(async (url, init) => ({json: async () => (init?.method === 'POST' ? {error: 'Date invalide'} : {})}));
  for (const [run, message] of [[() => ctx.addDep('Livret A'), 'Date invalide'], [() => ctx.addFx(), 'Date invalide']]) {
    mk('#x_rate').value = '1,2';
    const done = run();
    await tick();
    assert.match(shown(els), new RegExp(`<h2 id="m_title">Erreur</h2><p id="m_msg">${message}</p>`));
    get('modalDone')(true);
    await done;
    assert.equal(shown(els), '');
  }
});

test('the account page asks for all the transactions, not only the latest ones', async () => {
  const calls = [];
  const {ctx, els} = load(async url => {
    calls.push(url);
    return {json: async () => (url.includes('transactions') ? Array.from({length: 1200}, (_, i) => ({...TX, id: i + 1, description: 'n' + i})) : url.endsWith('/meta') ? FX_META : FX_ACCOUNT)};
  });
  await ctx.account('Suisse');
  assert.ok(calls.includes('/api/account/Suisse/transactions'));
  assert.ok(!calls.some(u => u.includes('limit')));
  const html = els['#main'].innerHTML;
  assert.match(html, /1200 écritures<\/span>/);
  assert.equal((html.match(/<tr id="tx-/g) || []).length, 1200);
  assert.doesNotMatch(html, /plus récentes/);
});

const yieldRow = (account, calc_date, status = 'Open', last_date = todayIso()) => ({account, type: 'Livret', status, currency: 'EUR', calc_date, last_date, y1: 0.02, n1: null, y2: null, n2: null, y4: null, n4: null, y3: null, n3: null, y5: null, n5: null, y8: null, n8: null, y_all: null, n_all: null});

test('the yields table has no « Calculé le » column', async () => {
  const {ctx, els} = load(async url => ({json: async () => (url.includes('interests') ? [yieldRow('A', todayIso())] : url.endsWith('/meta') ? {categories: [], master_currency: 'EUR'} : [])}));
  await ctx.interests();
  const html = els['#main'].innerHTML;
  assert.doesNotMatch(html, /Calculé le<|Trier par Calculé le|Filtrer Calculé le/);
  assert.equal((html.match(/<thead><tr>(.*?)<\/tr>/s)[1].match(/<th[ >]/g) || []).length, 9);   // Compte, Type and the seven periods
});

test('an open account with no balance for more than 3 months has an orange bubble, more than 1 year a red one, with the last update in the tooltip', () => {
  const {get} = load(), bubble = get('staleBubble'), today = new Date(2024, 5, 15);   // 2024-06-15
  const dot = (last_date, status = 'Open') => bubble({status, last_date}, today);
  const tip = date => `title="Dernière mise à jour du solde: ${date}" aria-label="Dernière mise à jour du solde: ${date}"`;
  assert.equal(dot('2023-06-14'), `<span class="stale-dot" role="img" ${tip('2023-06-14')}></span>`);          // red: more than 1 year
  assert.match(dot('2020-01-01T10:00:00'), /^<span class="stale-dot" /);
  assert.equal(dot('2023-06-15'), `<span class="stale-dot warn" role="img" ${tip('2023-06-15')}></span>`);    // exactly 1 year: orange, not red
  assert.equal(dot('2024-03-14'), `<span class="stale-dot warn" role="img" ${tip('2024-03-14')}></span>`);    // orange: more than 3 months
  assert.equal(dot('2024-03-15'), '');     // exactly 3 months: not more
  assert.equal(dot('2024-06-01'), '');
  assert.equal(dot('2020-01-01', 'Closed'), '');   // a closed account is not flagged
  assert.match(dot(null), /^<span class="stale-dot" [^>]*title="Dernière mise à jour du solde: –"/);   // never any transaction: red
});

test('the bubble is shown next to the account name in the overview and in the yields page, and does not change the name', async () => {
  const old = '2020-03-04', accounts = [
    {id: 'Vieux', status: 'Open', type: 'Courant', bank: 'B', availability: 0, last_date: old, currency: 'EUR', balance_main: 1, balance_native: 1},
    {id: 'Frais', status: 'Open', type: 'Courant', bank: 'B', availability: 0, last_date: todayIso(), currency: 'EUR', balance_main: 1, balance_native: 1}];
  const {ctx, els} = masterPage('EUR', {accounts});
  await ctx.home();
  assert.match(els['#main'].innerHTML, /Vieux<span class="stale-dot" role="img" title="Dernière mise à jour du solde: 2020-03-04"/);
  assert.doesNotMatch(els['#main'].innerHTML, /Frais<span/);
  const page = load(async url => ({json: async () => (url.includes('interests') ? [yieldRow('Vieux', todayIso() + 'T09:00:00', 'Open', old), yieldRow('Frais', todayIso() + 'T09:00:00')] : url.endsWith('/meta') ? {categories: [], master_currency: 'EUR'} : [])}));
  await page.ctx.interests();
  assert.match(page.els['#main'].innerHTML, /Vieux<span class="stale-dot"[^>]*title="Dernière mise à jour du solde: 2020-03-04"/);
  assert.doesNotMatch(page.els['#main'].innerHTML, /Frais<span/);
});

test('the orange bubble is shown in the overview and in the yields page', async () => {
  const d = new Date(); d.setMonth(d.getMonth() - 5);
  const last = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const {ctx, els} = masterPage('EUR', {accounts: [{id: 'Lent', status: 'Open', type: 'Courant', bank: 'B', availability: 0, last_date: last, currency: 'EUR', balance_main: 1, balance_native: 1}]});
  await ctx.home();
  assert.match(els['#main'].innerHTML, new RegExp(`Lent<span class="stale-dot warn" role="img" title="Dernière mise à jour du solde: ${last}"`));
  const page = load(async url => ({json: async () => (url.includes('interests') ? [yieldRow('Lent', todayIso() + 'T09:00:00', 'Open', last)] : url.endsWith('/meta') ? {categories: [], master_currency: 'EUR'} : [])}));
  await page.ctx.interests();
  assert.match(page.els['#main'].innerHTML, /Lent<span class="stale-dot warn"/);
});

test('the names of the accounts are not coloured any more: only the bubbles flag the accounts, in the overview and in the yields page', async () => {
  const old = todayIso(6), accounts = [
    {id: 'Lent', status: 'Open', type: 'Courant', bank: 'B', availability: 0, last_date: old, currency: 'EUR', balance_main: 1, balance_native: 1},
    {id: 'Recent', status: 'Open', type: 'Courant', bank: 'B', availability: 0, last_date: todayIso(1), currency: 'EUR', balance_main: 1, balance_native: 1}];
  const {ctx, els} = masterPage('EUR', {accounts});
  await ctx.home();
  const names = [...els['#main'].innerHTML.matchAll(/<td([^>]*)>(Lent|Recent)(<span[^>]*><\/span>)?<\/td>/g)];
  assert.deepEqual(names.map(m => [m[2], m[1], Boolean(m[3])]), [['Lent', ' title="Disponibilité: Immédiate"', true], ['Recent', ' title="Disponibilité: Immédiate"', false]]);
  assert.doesNotMatch(els['#main'].innerHTML, /late-[13]/);
  const fresh = todayIso(0) + 'T09:00:00', old1 = yieldRow('Lent', fresh, 'Open', old), page = load(async url => ({json: async () => (url.includes('interests') ? [old1, yieldRow('Recent', fresh)] : url.endsWith('/meta') ? {categories: [], master_currency: 'EUR'} : [])}));
  await page.ctx.interests();
  const html = page.els['#main'].innerHTML;
  assert.match(html, /<td>Lent<span class="stale-dot warn" role="img" title="Dernière mise à jour du solde: [\d-]+"/);
  assert.match(html, /<td>Recent<\/td>/);
  assert.doesNotMatch(html, /late-[13]|Calculé le/);
});

test('yields not recalculated for more than 1 month give a red bubble, more than 15 days an orange one, with the last update in the tooltip', () => {
  const {get} = load(), bubble = get('calcBubble'), today = new Date(2024, 5, 15);   // 2024-06-15
  const dot = (calc_date, status = 'Open') => bubble({status, calc_date}, today);
  const html = (cls, date) => `<span class="${cls}" role="img" title="Dernière mise à jour des rendements: ${date}" aria-label="Dernière mise à jour des rendements: ${date}"></span>`;
  assert.equal(dot('2024-05-14T10:00:00'), html('stale-dot', '2024-05-14'));        // red: more than 1 month
  assert.equal(dot('2024-05-15T10:00:00'), html('stale-dot warn', '2024-05-15'));   // exactly 1 month: orange, not red
  assert.equal(dot('2024-05-30T23:59:00'), html('stale-dot warn', '2024-05-30'));   // orange: more than 15 days
  assert.equal(dot('2024-05-31T00:00:00'), '');                                      // exactly 15 days: not more
  assert.equal(dot('2024-06-14T08:00:00'), '');
  assert.equal(dot('2023-01-01T00:00:00', 'Closed'), '');                            // a closed account is not recalculated
  assert.equal(dot(null), '');
});

test('the yields page shows the bubbles of the yields not recalculated, next to those of the balances', async () => {
  const day = n => { const d = new Date(); d.setDate(d.getDate() - n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const rows = [yieldRow('Rouge', day(40) + 'T09:00:00'), yieldRow('Orange', day(20) + 'T09:00:00'), yieldRow('Frais', day(2) + 'T09:00:00'), yieldRow('Ferme', day(400) + 'T09:00:00', 'Closed')];
  const {ctx, els} = load(async url => ({json: async () => (url.includes('interests') ? rows : url.endsWith('/meta') ? {categories: [], master_currency: 'EUR'} : [])}));
  await ctx.interests();
  const html = els['#main'].innerHTML, cell = name => html.match(new RegExp(`<td>${name}(.*?)</td>`))[1];
  assert.equal(cell('Rouge'), `<span class="stale-dot" role="img" title="Dernière mise à jour des rendements: ${day(40)}" aria-label="Dernière mise à jour des rendements: ${day(40)}"></span>`);
  assert.match(cell('Orange'), new RegExp(`^<span class="stale-dot warn" role="img" title="Dernière mise à jour des rendements: ${day(20)}"`));
  assert.equal(cell('Frais'), '');
  assert.equal(cell('Ferme'), '');
  // both alerts together: balance first, then yields
  const both = load(async url => ({json: async () => (url.includes('interests') ? [yieldRow('Double', day(40) + 'T09:00:00', 'Open', '2020-01-01')] : url.endsWith('/meta') ? {categories: [], master_currency: 'EUR'} : [])}));
  await both.ctx.interests();
  const titles = [...both.els['#main'].innerHTML.match(/<td>Double(.*?)<\/td>/)[1].matchAll(/title="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(titles, ['Dernière mise à jour du solde: 2020-01-01', `Dernière mise à jour des rendements: ${day(40)}`]);
});

test('the overview has no bubble for the yields', async () => {
  const {ctx, els} = masterPage('EUR', {accounts: [{id: 'A', status: 'Open', type: 'Courant', bank: 'B', availability: 0, last_date: todayIso(0), currency: 'EUR', balance_main: 1, balance_native: 1, calc_date: '2020-01-01T00:00:00'}]});
  await ctx.home();
  assert.doesNotMatch(els['#main'].innerHTML, /stale-dot|des rendements/);
});

/* ---------------------------------------------------------------- pages built from rows (refactored templates) */
test('the spending page shows the category x period matrix, escaped, with the amounts rounded to the unit, in the currency, and the missing ones empty', async () => {
  const report = {categories: [{category: 'A<b>', total: 10, pct: 1}], series: [{period: '2024-01', spread: 1, raw: 1, avg12: 1}, {period: '2024-02', spread: 2, raw: 2, avg12: 2}],
    matrix: {'A<b>': {'2024-01': 1234.56, '2024-02': null}}, excluded: [], all_categories: ['A<b>']};
  const {ctx, els} = load(async url => ({json: async () => (url.includes('spending') ? report : url.includes('meta') ? {categories: [], master_currency: 'EUR'} : [])}));
  await settle();
  await ctx.spending();
  const html = plain(els['#main'].innerHTML);
  assert.match(html, /<tr><th>Période<\/th><th class="n total-col"[^>]*>Total<\/th><th class="n d">A&lt;b&gt;<\/th><\/tr>/);                  // categories across
  assert.match(html, /<tr><td class="d">2024-02<\/td><td class="n total-col"><\/td><td class="n"><\/td><\/tr><tr><td class="d">2024-01<\/td><td class="n total-col"><a class="drill"[^>]*>1 235 €<\/a><\/td><td class="n"><a class="drill" href="#\/spending\/month\/2024-01\/A%3Cb%3E" title="Voir les écritures">1 235 €<\/a><\/td><\/tr>/);   // periods down, latest first
  assert.doesNotMatch(html, /A<b>/);
});

test('the total of a period of the matrix adds up the categories, without « Zero », and is the first column after the period', async () => {
  const report = {categories: [], series: [{period: '2024-01', spread: 1, raw: 1, avg12: 1}], excluded: [], all_categories: [],
    matrix: {Divers: {'2024-01': 10.4}, Zero: {'2024-01': -500}, Loisirs: {'2024-01': 20.4}, Etudes: {'2023-12': 7}}};
  const {ctx, els, get} = load(async url => ({json: async () => (url.includes('spending') ? report : url.includes('meta') ? {categories: [], master_currency: 'EUR'} : [])}));
  await settle();
  await ctx.spending();
  assert.match(plain(els['#main'].innerHTML), /<tr><td class="d">2024-01<\/td><td class="n total-col"><a class="drill"[^>]*>31 €<\/a><\/td>/);   // 10.4 + 20.4, then rounded
  assert.equal(get('periodTotal')({Zero: {'2024-01': 5}}, '2024-01'), null);
});

test('the column « Zero » of the matrix has its own toggle: shown last even when left out of the chart, and it can be hidden', async () => {
  const urls = [];
  const matrix = {Zero: {'2024-01': -500}, Divers: {'2024-01': 10}};
  const {ctx, els, get} = load(async url => {
    if (url.includes('spending')) urls.push(url);
    const exclude = new URL(url, 'http://x').searchParams.get('exclude');
    const excluded = exclude === null ? ['Zero'] : exclude.split(',').filter(Boolean);   // the default of the server
    const report = {categories: [{category: 'Divers', total: 10, pct: 1}], series: [{period: '2024-01', spread: 10, raw: 10, avg12: 10}], excluded, all_categories: ['Divers', 'Zero'],
      matrix: Object.fromEntries(Object.entries(matrix).filter(([c]) => !excluded.includes(c)))};
    return {json: async () => (url.includes('spending') ? report : url.includes('meta') ? {categories: [], master_currency: 'EUR'} : [])};
  });
  await settle();
  urls.length = 0;
  await ctx.spending();
  let html = plain(els['#main'].innerHTML);
  assert.deepEqual(urls, ['/api/spending?group=month&months=600', '/api/spending?group=month&months=600&exclude=']);   // the chart without Zero, the matrix with it
  assert.match(html, /<input type="checkbox"  onchange="toggleCat\('Zero',this\.checked\)"/);   // its box in the page is not ticked
  assert.match(html, /<input type="checkbox" id="zeroColumn" checked /);
  assert.match(html, /<th class="n d">Divers<\/th><th class="n d">Zero<\/th><\/tr>/);
  assert.match(html, /<td class="n total-col"><a class="drill"[^>]*>10 €<\/a><\/td>/);
  get('SP').zeroColumn = false;
  urls.length = 0;
  await ctx.spending();
  html = els['#main'].innerHTML;
  assert.equal(urls.length, 1);   // the matrix is then the one of the page
  assert.doesNotMatch(html, /<th class="n d">Zero<\/th>/);
  assert.doesNotMatch(html, /id="zeroColumn" checked/);
});

test('the matrix leaves out what the page leaves out, « Zero » following the toggle of its column', () => {
  const left = load().get('matrixExclude');
  assert.deepEqual([...left(['Salaire', 'Zero'], true)], ['Salaire']);
  assert.deepEqual([...left(['Salaire'], false)], ['Salaire', 'Zero']);
});

test('the import preview lists the new entries (200 at most), escaped', async () => {
  const entries = Array.from({length: 250}, (_, i) => ({date: '2024-01-01', amount: i % 2 ? -5 : 5, description: i === 0 ? '<i>x</i>' : 'd' + i}));
  const {ctx, els, mk} = load(async () => ({json: async () => ({new: entries, duplicates: 3})}));
  mk('#imp_file').files = [{name: 'a.csv', arrayBuffer: async () => new Uint8Array([1, 2, 200, 255]).buffer}];
  mk('#imp_bank').value = 'generic';
  await ctx.importPreview('X');
  const html = plain(els['#imp'].innerHTML);
  assert.match(html, /250 nouvelle\(s\) écriture\(s\), 3 doublon\(s\) ignoré\(s\)/);
  assert.equal((html.match(/<tr><td>2024-01-01<\/td>/g) || []).length, 200);
  assert.match(html, /<td>&lt;i&gt;x&lt;\/i&gt;<\/td>/);
  assert.match(html, /Importer 250 écritures/);
});

test('the list of the exchange rates shows the latest 12, and the amounts of an import go through base 64 unchanged', async () => {
  const rates = Array.from({length: 20}, (_, i) => ({date: '2024-01-' + String(i + 1).padStart(2, '0'), rate: [1.11, 0.93, 1.234567][i] ?? 1}));
  const {ctx, els, mk} = load(async () => ({json: async () => rates}));
  mk('#x_cur').value = 'CHF';
  await ctx.fxList();
  assert.equal((els['#fxl'].innerHTML.match(/<tr>/g) || []).length, 12);
  assert.match(els['#fxl'].innerHTML, /^<table><tr><td>2024-01-01<\/td><td class="n">1,1100<\/td><\/tr>/);                // always 4 decimals
  assert.match(els['#fxl'].innerHTML, /<td class="n">0,9300<\/td>[\s\S]*<td class="n">1,2346<\/td>[\s\S]*<td class="n">1,0000<\/td>/);
});

test('unticking and ticking a category of the spending page keeps at least an empty exclusion', async () => {
  const calls = [];
  const report = {categories: [], series: [], matrix: {}, excluded: [], all_categories: ['A']};
  const {ctx} = load(async url => { calls.push(url); return {json: async () => (url.includes('spending') ? report : url.includes('meta') ? {categories: [], master_currency: 'EUR'} : [])}; });
  await settle();
  calls.length = 0;
  ctx.toggleCat('A', false);
  await settle();
  assert.ok(calls.some(u => u.includes('exclude=A')));
  calls.length = 0;
  ctx.toggleCat('A', true);
  await settle();
  assert.ok(calls.some(u => /exclude=(&|$)/.test(u)));   // nothing excluded: an empty list, not the default exclusion
});

test('a yield that rounds to 0.0 % is shown as 0.0 %, never -0.0 %, and is not red', () => {
  const {get} = load(), pct = get('pct'), rateHtml = get('rateHtml');
  get('setNumberFormat')({decimal: '.', thousands: ' '});
  for (const v of [-0.0000001, -0.0004, -0, 0, 0.0004]) assert.equal(plain(pct(v)), '0.0 %', String(v));
  assert.equal(plain(pct(-0.0006)), '-0.1 %');      // rounds to -0.1: still negative
  assert.equal(plain(pct(0.123)), '12.3 %');
  assert.equal(pct(null), '–');
  assert.doesNotMatch(rateHtml(-0.0001, null, 'EUR'), /neg/);
  assert.match(rateHtml(-0.0006, null, 'EUR'), /<span class="neg">-0\.1 %<\/span>/);
  assert.doesNotMatch(rateHtml(0.05, -0.0001, 'CHF'), /neg/);                    // the yield in the currency of the account too
  assert.match(plain(rateHtml(0.05, -0.0001, 'CHF')), /0\.0 % CHF<\/small>/);
  assert.match(rateHtml(0.05, -0.02, 'CHF'), /native-rate mut neg/);
});

test('the period x category table has its own grouping select (month, quarter, year), asked to the server only when it differs from the page one', async () => {
  const urls = [];
  const report = group => ({categories: [{category: 'A', total: 10, pct: 1}], series: [{period: group === 'year' ? '2024' : '2024-01', spread: 1, raw: 1, avg12: 1}],
    matrix: {A: {[group === 'year' ? '2024' : '2024-01']: 100}}, excluded: [], all_categories: ['A']});
  const {ctx, els, get} = load(async url => {
    urls.push(url);
    return {json: async () => (url.includes('spending') ? report(/group=(\w+)/.exec(url)[1]) : url.includes('meta') ? {categories: [], master_currency: 'EUR'} : [])};
  });
  await settle();
  await ctx.spending();
  assert.equal(urls.filter(u => u.includes('spending')).length, 1);          // same grouping: one request
  assert.match(els['#main'].innerHTML, /<select id="matrixGroup"[^>]*>.*<option value="month" selected>Mois/);
  get('SP').matrixGroup = 'year';
  await ctx.spending();
  const html = plain(els['#main'].innerHTML);
  assert.match(html, /<option value="year" selected>Année/);
  assert.match(html, /<th>Période<\/th><th class="n total-col"[^>]*>Total<\/th><th class="n d">A<\/th><\/tr>\s*<tr><td class="d">2024<\/td><td class="n total-col"><a class="drill"[^>]*>100 €<\/a><\/td><td class="n"><a [^>]*>100 €<\/a><\/td>/);   // the matrix by year
  assert.match(html, /<td>2024-01<\/td>/);                                    // the rest of the page still by month
});

test('the month, quarter or year in progress gets an orange bullet in the spending tables, a past period does not', () => {
  const {get} = load(), flag = get('incompleteBubble'), now = new Date(2026, 10, 14);
  assert.match(flag('2026-T4', 'quarter', now), /stale-dot warn.*Trimestre incomplet/);
  assert.match(flag('2026', 'year', now), /stale-dot warn.*Année incomplète/);
  assert.equal(flag('2026-T3', 'quarter', now), '');
  assert.equal(flag('2025', 'year', now), '');
  assert.match(flag('2026-11', 'month', now), /stale-dot warn.*Mois incomplet/);
  assert.equal(flag('2026-10', 'month', now), '');
});

test('the patrimoine chart has the default height, and a button shows it 50 % taller (420) until the next navigation', async () => {
  const {ctx, els} = load(async url => ({json: async () => (url.includes('networth') ? [{month: '2024-01', total: 1}, {month: '2024-02', total: 2}] : url.includes('meta') ? {categories: [], master_currency: 'EUR'} : [])}));
  await settle();
  await ctx.home();
  assert.match(els['#main'].innerHTML, /<svg viewBox="0 0 1000 280"/);
  assert.match(els['#main'].innerHTML, /onclick="toggleNetworthHeight\(\)">Agrandir le graphique/);
  await ctx.toggleNetworthHeight();
  await settle();
  assert.match(els['#main'].innerHTML, /<svg viewBox="0 0 1000 420"/);
  assert.match(els['#main'].innerHTML, />Réduire le graphique/);
  await ctx.toggleNetworthHeight();
  await settle();
  assert.match(els['#main'].innerHTML, /<svg viewBox="0 0 1000 280"/);
  await ctx.toggleNetworthHeight();
  await settle();
  await ctx.route();                                    // navigating resets it
  assert.match(els['#main'].innerHTML, /<svg viewBox="0 0 1000 280"/);
});

test('duplicateIds finds the transactions with the same date, amount and description', () => {
  const {get} = load(), dup = get('duplicateIds');
  const t = (id, date, amount, description) => ({id, date, native_amount: amount, description});
  const ids = dup([{...t(0, '2024-01-01', -10, 'Café'), not_duplicate: 1}, t(1, '2024-01-01', -10, 'Café'), t(2, '2024-01-01', -10, 'Café'), t(3, '2024-01-02', -10, 'Café'), t(4, '2024-01-01', -11, 'Café'),
    t(5, '2024-01-01', -10, 'Thé'), t(6, '2024-01-05', 5, 'x'), t(7, '2024-01-05', 5, ' x '), t(8, '2024-01-06', null, 'y'), t(9, '2024-01-06', null, 'y'),
    t(10, '2024-02-01', 0.1 + 0.2, 'z'), t(11, '2024-02-01', 0.3, 'z'), t(12, '2024-01-07', 1, 'a'), t(13, '2024-01-07', 1, 'a'), t(14, '2024-01-07', 1, 'a')]);
  assert.deepEqual([...ids].sort((a, b) => a - b), [1, 2, 6, 7, 10, 11, 12, 13, 14]);   // not the ones without amount; 3 of a kind all flagged
});

test('both rows of a potential duplicate get an orange bullet with a tooltip, left of the amount; the others do not', async () => {
  const tx = (id, desc) => ({id, date: '2024-01-01', amount_main: -5, native_amount: -5, balance_main: 0, description: desc, in_budget: null});
  const account = {account: {id: 'X', type: 'Courant', bank: 'B', currency: 'EUR', status: 'Open', mode: 'flow'}, interests: null, deposits: []};
  const {ctx, els} = load(async url => ({json: async () => (url.includes('transactions') ? [tx(1, 'Café'), tx(2, 'Café'), tx(3, 'Thé')] : url.endsWith('/meta') ? {categories: [], currencies: ['EUR']} : account)}));
  await settle();
  await ctx.account('X');
  const html = els['#main'].innerHTML;
  const bullet = /<td class="n neg"><span class="dup" tabindex="0"><span class="stale-dot warn"[^>]*><\/span><span class="dup-pop">Transaction potentiellement doublon<button onclick="notDuplicate\((\d),'X'\)">Pas un doublon<\/button><\/span><\/span>-5,00 €<\/td>/g;
  assert.deepEqual([...html.matchAll(bullet)].map(m => m[1]), ['1', '2']);
  assert.equal((html.match(/stale-dot/g) || []).length, 2);
});

test('a transaction acknowledged as not a duplicate is not flagged, nor is its twin', () => {
  const {get} = load(), dup = get('duplicateIds');
  const t = (id, extra = {}) => ({id, date: '2024-01-01', native_amount: -10, description: 'Café', ...extra});
  assert.deepEqual([...dup([t(1, {not_duplicate: 1}), t(2)])], []);
  assert.deepEqual([...dup([t(1, {not_duplicate: 1}), t(2), t(3)])].sort(), [2, 3]);
});

test('the button "Pas un doublon" records it on the server and reloads the account, without the bullet', async () => {
  const calls = [];
  let acked = false;
  const tx = (id) => ({id, date: '2024-01-01', amount_main: -5, native_amount: -5, balance_main: 0, description: 'Café', in_budget: null, not_duplicate: acked && id === 1 ? 1 : 0});
  const account = {account: {id: 'X', type: 'Courant', bank: 'B', currency: 'EUR', status: 'Open', mode: 'flow'}, interests: null, deposits: []};
  const {ctx, els} = load(async (url, init) => {
    calls.push(init?.method ? init.method + ' ' + url : url);
    if (init?.method === 'POST') { acked = true; return {json: async () => ({ok: true})}; }
    return {json: async () => (url.includes('transactions') ? [tx(1), tx(2)] : url.endsWith('/meta') ? {categories: [], currencies: ['EUR']} : account)};
  });
  await settle();
  await ctx.account('X');
  assert.equal((els['#main'].innerHTML.match(/class="dup"/g) || []).length, 2);
  await ctx.notDuplicate(1, 'X');
  assert.ok(calls.some(c => /^POST .*transaction\/1\/not_duplicate$/.test(c)), calls.join('|'));
  assert.equal((els['#main'].innerHTML.match(/class="dup"/g) || []).length, 0);   // its twin is not flagged either
});

test('the import has no format selector when the bank of the account is known, else a selector with the formats', async () => {
  const FORMATS = ['BoursoBank', 'ING', 'generic'];
  const page = importFormat => load(async url => ({json: async () => (url.includes('transactions') ? [] : url.endsWith('/meta') ? {categories: [], currencies: ['EUR']}
    : {account: {id: 'X', type: 'Courant', bank: 'B', currency: 'EUR', status: 'Open', mode: 'flow'}, interests: null, deposits: [], import_format: importFormat, import_formats: FORMATS})}));
  const known = page('ING');
  await settle();
  await known.ctx.account('X');
  assert.doesNotMatch(known.els['#main'].innerHTML, /imp_bank/);
  assert.match(known.els['#main'].innerHTML, /id="imp_file"/);
  const none = load(async url => ({json: async () => (url.includes('transactions') ? [] : url.endsWith('/meta') ? {categories: [], currencies: ['EUR']}
    : {account: {id: 'X', type: 'Courant', bank: 'B', currency: 'EUR', status: 'Open', mode: 'flow'}, interests: null, deposits: []})}));   // an older server: no format at all
  await settle();
  await none.ctx.account('X');
  assert.doesNotMatch(none.els['#main'].innerHTML, /imp_bank/);                  // never an empty selector
  const unknown = page(null);
  await settle();
  await unknown.ctx.account('X');
  assert.match(unknown.els['#main'].innerHTML, /<select id="imp_bank"[^>]*><option >BoursoBank<\/option><option >ING<\/option><option >generic<\/option><\/select>/);
});

test('the new entry form of an account in the currency of the application has a single amount and no original currency', async () => {
  const account = {account: {id: 'Courant', type: 'Courant', bank: 'B', currency: 'EUR', status: 'Open', mode: 'flow'}, interests: null, deposits: []};
  const {ctx, els} = load(async url => ({json: async () => (url.includes('transactions') ? [] : url.endsWith('/meta') ? FX_META : account)}));
  await settle();
  await ctx.account('Courant');
  const html = els['#main'].innerHTML;
  assert.equal((html.match(/<label>Montant/g) || []).length, 1);
  assert.match(html, /<label>Montant \(€\)<input id="f_amt" size="12"><\/label>/);          // no "auto" placeholder: nothing to convert
  assert.doesNotMatch(html, /f_fxc|f_fxa|Devise d'origine|Montant d'origine/);
});

test('editing a transaction of an account in the application currency keeps its original amount too', async () => {
  const calls = [];
  const account = {account: {id: 'Courant', type: 'Courant', bank: 'B', currency: 'EUR', status: 'Open', mode: 'flow'}, interests: null, deposits: []};
  const {ctx, els, mk} = load(async (url, init) => {
    if (init?.body) calls.push({url, method: init.method, body: JSON.parse(init.body)});
    return {json: async () => (url.includes('transactions') ? [] : url.endsWith('/meta') ? FX_META : account)};
  });
  await settle();
  await ctx.account('Courant');
  mk('#f_date'); mk('#f_amt');
  const t = {id: 9, date: '2024-01-01', description: 'US', native_amount: -10, fx_currency: 'USD', fx_amount: -11, fx_auto: 1};
  ctx.editTx(t);
  assert.equal(els['#f_amt'].value, -10);
  await ctx.saveTx('Courant');
  const put = calls.find(c => c.method === 'PUT');
  assert.equal(put.body.fx_currency, 'USD');
  assert.equal(put.body.fx_amount, -11);
});

/* An account page with one transaction without a category and one with, to type the category in the table */
async function pickerPage(calls = [], fail = false) {
  const txs = [{id: 1, date: '2024-01-02', description: 'Coop', subcategory: null}, {id: 2, date: '2024-01-01', description: 'Gym', subcategory: 'Sport'}];
  const page = load(async (url, init) => {
    const post = init?.method === 'POST';
    if (post) calls.push(`${init.method} ${url} ${init.body}`);
    if (post && fail) return {json: async () => ({error: 'Catégorie inconnue'})};
    const meta = {categories: [{subcategory: 'Santé'}, {subcategory: 'Alimentation'}], currencies: ['EUR'], master_currency: 'EUR'};
    return {json: async () => (url.endsWith('transactions') ? txs : url.endsWith('/meta') ? meta
      : {account: {id: 'X', type: 'Courant', bank: 'B', currency: 'EUR', status: 'Open', mode: 'flow'}, interests: null, deposits: []})};
  });
  await page.ctx.account('X');
  const input = {value: '', dataset: {tid: '1'}, invalid: false, classList: {toggle(name, on) { input.invalid = on; }}};
  const key = name => ({key: name, shiftKey: false, prevented: false, preventDefault() { this.prevented = true; }});
  return {...page, txs, input, key};
}

test('only a transaction without a category has a field to type it in the table', async () => {
  const {els} = await pickerPage();
  const html = els['#main'].innerHTML;
  assert.equal((html.match(/class="cat-inline"/g) || []).length, 1);
  assert.match(html, /<td><input class="cat-inline" data-tid="1"/);
  assert.match(html, /<td>Sport<\/td>/);
});

test('the list of the categories narrows as it is typed, whatever the case and the accents', async () => {
  const {ctx, els, input} = await pickerPage();
  ctx.pickerOpen(input);
  assert.deepEqual([...els['#cat-pop'].innerHTML.matchAll(/class="cat-opt[^>]*>([^<]*)</g)].map(x => x[1]), ['Alimentation', 'Santé', 'Sport']);
  input.value = 'sante';
  ctx.pickerOpen(input);
  assert.match(els['#cat-pop'].innerHTML, /class="cat-opt on"[^>]*>Santé<\/button>$/);
  input.value = 'zzz';
  ctx.pickerOpen(input);
  assert.match(els['#cat-pop'].innerHTML, /Aucune catégorie/);
});

test('a typed text means a category when it writes it or matches only one', () => {
  const resolve = load().get('resolveCategory'), names = ['Alimentation', 'Sport', 'Sports d’hiver'];
  assert.equal(resolve('alim', names), 'Alimentation');
  assert.equal(resolve(' SPORT ', names), 'Sport');
  assert.equal(resolve('spo', names), null);
  assert.equal(resolve('zzz', names), null);
  assert.equal(resolve('  ', names), null);
});

test('Enter saves the highlighted category and redraws the line', async () => {
  const calls = [];
  const {ctx, els, txs, input, key} = await pickerPage(calls);
  input.value = 'sp';
  ctx.pickerOpen(input);
  const enter = key('Enter');
  ctx.pickerKey(enter, input);
  await tick();
  assert.ok(enter.prevented);
  assert.deepEqual(calls, ['POST /api/transaction/1/category {"subcategory":"Sport"}']);
  assert.equal(txs[0].subcategory, 'Sport');
  assert.match(els['#tx-1'].outerHTML, /<td>Sport<\/td>/);
  assert.equal(els['#cat-pop'].hidden, true);
  ctx.pickerLeave(input);                       // the field losing the focus does not save twice
  await tick();
  assert.equal(calls.length, 1);
});

test('after Enter, the next transaction without a category is typed, and after the last one the first one left', async () => {
  const {ctx, key} = await pickerPage();
  const focused = [];
  const field = name => ({name, value: 'Sport', dataset: {tid: '1'}, classList: {toggle() {}}, focus() { focused.push(name); }});
  const fields = [field('first'), field('second'), field('third')];
  ctx.document.querySelectorAll = () => fields;
  for (const current of [fields[1], fields[2]]) {
    ctx.pickerOpen(current);
    ctx.pickerKey(key('Enter'), current);
    await tick();
  }
  assert.deepEqual(focused, ['third', 'first']);
});

test('the arrows move in the list, Escape empties the field', async () => {
  const calls = [];
  const {ctx, input, key} = await pickerPage(calls);
  ctx.pickerOpen(input);
  ctx.pickerKey(key('Enter'), input);           // nothing highlighted, nothing typed
  ctx.pickerKey(key('ArrowUp'), input);         // from nothing: the last one
  ctx.pickerKey(key('ArrowDown'), input);       // back to the first one
  ctx.pickerKey(key('ArrowDown'), input);
  ctx.pickerKey(key('Tab'), input);             // an empty field: Tab moves on as usual
  assert.equal(calls.length, 0);
  ctx.pickerKey(key('Enter'), input);
  await tick();
  assert.match(calls[0], /"Santé"/);
  const other = {value: 'abc', dataset: {}, classList: {toggle() {}}};
  ctx.pickerKey(key('Escape'), other);
  assert.equal(other.value, '');
});

test('leaving the field saves a text that means one category, and flags another one', async () => {
  const calls = [];
  const {ctx, input} = await pickerPage(calls);
  input.value = 's';
  ctx.pickerLeave(input);
  await tick();
  assert.equal(calls.length, 0);
  assert.equal(input.invalid, true);
  input.value = 'alim';
  ctx.pickerLeave(input);
  await tick();
  assert.deepEqual(calls, ['POST /api/transaction/1/category {"subcategory":"Alimentation"}']);
});

test('a category the server refuses is told, and the transaction keeps none', async () => {
  const {ctx, els, get, txs, input} = await pickerPage([], true);
  input.value = 'Sport';
  ctx.pickerLeave(input);
  await tick();
  assert.match(shown(els), /Catégorie inconnue/);
  get('modalDone')(true);
  assert.equal(txs[0].subcategory, null);
  assert.equal(input.dataset.saving, undefined);
});


/* ---------------------------------------------------------------- transactions behind an amount of the spending matrix */
async function detailPage(calls = []) {
  const txs = [
    {id: 1, date: '2024-01-20', account: 'Courant', description: 'Coop<b>', subcategory: 'Courses', in_budget: null, amount_main: -100, counted: 100, fixed_category: null},
    {id: 2, date: '2024-01-10', account: 'Carte', description: 'Migros', subcategory: 'Courses', in_budget: 2, amount_main: -80, counted: 40, fixed_category: null},
    {id: 3, date: '2024-01-05', account: 'Cantine', description: 'Repas', subcategory: null, in_budget: null, amount_main: -10, counted: 10, fixed_category: 'Courses'}];
  const categories = [{subcategory: 'Courses', category: 'Alimentation'}, {subcategory: 'Resto', category: 'Alimentation'}, {subcategory: 'Sport', category: 'Loisirs'}];
  const urls = [];
  const page = load(async (url, init) => {
    if (init?.method === 'POST') calls.push(`${init.method} ${url} ${init.body}`);
    else urls.push(url);
    return {json: async () => (url.includes('spending/transactions') ? {transactions: txs, total: 150} : url.endsWith('/meta') ? {categories, master_currency: 'EUR'} : {ok: true})};
  });
  await settle();
  await page.ctx.spendingDetail('month', '2024-01', 'Alimentation');
  const input = (id, value, saved) => ({value, dataset: {tid: String(id), saved}, classList: {toggle() {}}, select() { this.selected = true; }});
  const key = name => ({key: name, shiftKey: false, prevented: false, preventDefault() { this.prevented = true; }});
  return {...page, txs, urls, input, key};
}

test('an amount of the matrix leads to the page of its transactions', async () => {
  const {ctx, els, urls} = await detailPage();
  assert.ok(urls.includes('/api/spending/transactions?group=month&period=2024-01&months=600&category=Alimentation'));
  const html = plain(els['#main'].innerHTML);
  assert.match(html, /Dépenses : <span class="d">Alimentation<\/span> · <span class="d">2024-01<\/span>/);
  assert.match(plain(html), /Total : <b class="d">150,00 €<\/b><\/div>/);
  assert.match(html, /href="#\/account\/Courant\/tx\/1"/);
  assert.match(html, /Coop&lt;b&gt;/);
  assert.equal((html.match(/class="cat-inline"/g) || []).length, 2);   // not for the account that imposes its category
  assert.match(html, /<input class="cat-inline" data-tid="1" value="Courses" data-saved="Courses"/);
  assert.match(html, /title="Catégorie par défaut du compte">Courses/);
  ctx.location.hash = '#/spending/month/2024-01/' + encodeURIComponent('(sans catégorie)');
  urls.length = 0;
  await ctx.route();
  assert.ok(urls.some(u => u.endsWith('category=' + encodeURIComponent('(sans catégorie)'))));
});

test('a field that has a category lists them all until something is typed, and Enter on it saves nothing', async () => {
  const calls = [];
  const {ctx, els, input, key} = await detailPage(calls);
  const field = input(1, 'Courses', 'Courses');
  ctx.pickerOpen(field);
  assert.equal(field.selected, true);
  assert.deepEqual([...els['#cat-pop'].innerHTML.matchAll(/class="cat-opt[^>]*>([^<]*)</g)].map(x => x[1]), ['Courses', 'Resto', 'Sport']);
  const tab = key('Tab');
  ctx.pickerKey(tab, field);
  assert.equal(tab.prevented, false);
  ctx.pickerKey(key('Enter'), field);
  ctx.pickerLeave(field);
  field.value = '';
  ctx.pickerLeave(field);
  assert.equal(field.value, 'Courses');   // emptied: the category stays
  await tick();
  assert.deepEqual(calls, []);
});

test('changing a category updates the total when the transaction leaves the general category', async () => {
  const calls = [];
  const {ctx, els, txs, input, key} = await detailPage(calls);
  const field = input(1, 'spo', 'Courses');
  ctx.pickerOpen(field);
  ctx.pickerKey(key('Enter'), field);
  await tick();
  assert.deepEqual(calls, ['POST /api/transaction/1/category {"subcategory":"Sport"}']);
  assert.equal(txs[0].subcategory, 'Sport');
  assert.match(plain(els['#drill-total'].innerHTML), /Total : <b class="d">50,00 €<\/b> · 1 écriture déplacée/);
  assert.match(els['#tx-1'].outerHTML, /<tr id="tx-1" class="moved">[\s\S]*value="Sport"[\s\S]*→ Loisirs/);
  const other = input(2, 'resto', 'Courses');   // same general category: still counted
  ctx.pickerOpen(other);
  ctx.pickerKey(key('Enter'), other);
  await tick();
  assert.match(plain(els['#drill-total'].innerHTML), /50,00 €<\/b> · 1 écriture déplacée/);
  assert.doesNotMatch(els['#tx-2'].outerHTML, /moved/);
});

/* ---------------------------------------------------------------- the whole history of the spending, a window of it shown */
const spendingMonths = (n, today = new Date()) => Array.from({length: n}, (_, k) => {
  const d = new Date(today.getFullYear(), today.getMonth() - (n - 1 - k), 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
});
async function historyPage() {
  const months = spendingMonths(60), urls = [];
  const matrix = {Courses: Object.fromEntries(months.map(m => [m, 10])), Ancien: {[months[0]]: 500}};
  const report = {categories: [], excluded: [], all_categories: ['Ancien', 'Courses'], matrix,
    series: months.map(m => ({period: m, spread: 10, raw: 10, avg12: 10}))};
  const page = load(async url => { if (url.includes('spending')) urls.push(url); return {json: async () => (url.includes('spending') ? report : url.includes('meta') ? {categories: [], master_currency: 'EUR'} : [])}; });
  await settle();
  urls.length = 0;
  await page.ctx.spending();
  return {...page, months, urls};
}

test('the spending page asks the whole history and shows the last 3 years, the older ones being reached by the sliders', async () => {
  const {els, months, urls} = await historyPage();
  assert.equal(urls[0], '/api/spending?group=month&months=600');
  const html = plain(els['#main'].innerHTML);
  assert.match(html, /<input type="range" id="chart-from-\d+" min="0" max="59" step="1" value="24"/);
  assert.ok(html.includes(`${months[24]} → ${months[59]}`));
  assert.ok(html.includes(`<td class="d">${months[24]}</td>`));
  assert.ok(!html.includes(`<td class="d">${months[23]}</td>`));
  assert.doesNotMatch(html, /Ancien<\/th>/);                                        // nothing in the window: no column
  assert.match(html, /<td>Courses<\/td><td class="n [a-z]*"><a class="drill"[^>]*>360,00 €<\/a><\/td>/);                 // 36 months
  assert.match(html, /<option value="36" selected>3 ans<\/option>/);
});

test('moving the sliders of the spending chart changes the period of the tables, and it is kept', async () => {
  const {ctx, els, months, get} = await historyPage();
  ctx.spendingRange(0, 1);
  assert.equal(els['#sp-months'].value, 'custom');
  assert.match(plain(els['#sp-matrix'].innerHTML), /Ancien<\/th>/);
  assert.equal((els['#sp-matrix'].innerHTML.match(/<td class="d">/g) || []).length, 2);
  assert.match(plain(els['#sp-category'].innerHTML), /<td>Ancien<\/td><td class="n [a-z]*"><a class="drill"[^>]*>500,00 €<\/a><\/td>/);
  assert.ok(els['#sp-period'].innerHTML.includes(months[1]) && !els['#sp-period'].innerHTML.includes(months[2]));
  await ctx.spending();                                                             // drawn again: same period
  assert.ok(els['#main'].innerHTML.includes(`${months[0]} → ${months[1]}`));
  assert.match(els['#main'].innerHTML, /<option value="custom" hidden selected>/);
  ctx.setSpendingMonths('12');
  await settle();
  assert.equal(get('SP').window, null);
  assert.ok(els['#main'].innerHTML.includes(`${months[48]} → ${months[59]}`));
});

test('a window of months is found in the periods of any grouping', () => {
  const {ctx, get} = load();
  assert.deepEqual([...get('periodMonths')('2024-T2')], ['2024-04', '2024-06']);
  assert.deepEqual([...get('periodMonths')('2024')], ['2024-01', '2024-12']);
  const indices = (periods, from, to) => [...ctx.windowIndices(periods, {from, to})];
  assert.deepEqual(indices(['2021', '2022', '2023', '2024'], '2022-06', '2023-02'), [1, 2]);
  assert.deepEqual(indices(['2021', '2022', '2023'], '2023-05', '9999-12'), [1, 2]);   // two periods at least
  assert.deepEqual(indices(['2023', '2024'], '2024-01', '9999-12'), [0, 1]);           // too few for sliders: all
});

/* ---------------------------------------------------------------- multi-currency accounts */
async function multiPage(currency = 'CHF', calls = []) {
  const txs = [{id: 2, date: '2024-01-02', description: 'Taxi', subcategory: 'Sport', currency: 'EUR<', native_amount: -5, native_balance: 20, amount_main: -5, balance_main: 120, account_balance: 114},
    {id: 1, date: '2024-01-01', description: 'Start', subcategory: 'Sport', currency: 'CHF', native_amount: 95, native_balance: 95, amount_main: 100, balance_main: 100, account_balance: 95}];
  const info = {account: {id: 'Multi', type: 'Courant', bank: 'Revolut', currency, status: 'Open', mode: 'multi'}, interests: null, deposits: [],
    balances: [{currency: 'CHF', balance: 95, converted: 95}, {currency: 'EUR<', balance: 20, converted: 19}], import_format: 'Revolut'};
  const page = load(async (url, init) => {
    if (init?.method === 'POST') calls.push(JSON.parse(init.body));
    return {json: async () => (url.endsWith('transactions') ? txs : url.endsWith('/meta') ? {categories: [], currencies: ['USD', 'EUR'], master_currency: 'EUR'} : info)};
  });
  await settle();
  await page.ctx.account('Multi');
  return {...page, txs};
}

test('a multi-currency account shows its total in its currency, a balance per currency, and the currency of each transaction', async () => {
  const {els} = await multiPage();
  const html = plain(els['#main'].innerHTML);
  assert.match(html, /<div class="mut">Solde<\/div><div class="big">114,00 CHF<\/div><div class="mut d">120,00 €<\/div>/);
  assert.match(html, /<table class="balances">[\s\S]*<td>CHF<\/td><td class="n ">95,00 CHF<\/td><td class="n mut"><\/td>[\s\S]*<td>EUR&lt;<\/td><td class="n ">20,00 EUR&lt;<\/td><td class="n mut">19,00 CHF<\/td>/);
  assert.match(html, /<td class="n neg">-5,00 <\/td><td>EUR&lt;<\/td><td class="n">20,00 <\/td><td class="n mut">-5,00 €<\/td><td class="n">120,00 €<\/td><td class="n">114,00 CHF<\/td><td>Taxi<\/td>/);
  assert.match(html, /<input id="f_cur" list="f_curs" size="5" maxlength="3" value="CHF" data-own="CHF">/);
  assert.match(html, /<option>CHF<\/option><option>EUR&lt;<\/option><option>USD<\/option>/);
  assert.match(html, /id="imp_file"/);
});

test('a multi-currency account in the currency of the application has a single total', async () => {
  const {els} = await multiPage('EUR');
  const html = plain(els['#main'].innerHTML);
  assert.match(html, /<div class="big">114,00 €<\/div><\/div>/);
  assert.equal((html.match(/Solde total/g) || []).length, 2);   // one column: its title and the label of its sort
});

test('the currency of an entry is sent with it, and taken back when it is edited', async () => {
  const calls = [];
  const {ctx, mk, txs} = await multiPage('CHF', calls);
  ctx.editTx(txs[0]);
  assert.equal(mk('#f_cur').value, 'EUR<');
  mk('#f_cur').dataset.own = 'CHF';
  ctx.resetForm();
  assert.equal(mk('#f_cur').value, 'CHF');
  mk('#f_cur').value = 'USD';
  mk('#f_date').value = '2024-01-03';
  await ctx.saveTx('Multi');
  assert.equal(calls[0].currency, 'USD');
});

test('two transactions of the same amount in two currencies are not duplicates', () => {
  const t = (id, currency) => ({id, date: '2024-01-01', native_amount: -5, description: 'x', currency});
  const ids = load().ctx.duplicateIds([t(1, 'CHF'), t(2, 'EUR'), t(3, 'EUR')]);
  assert.deepEqual([...ids], [2, 3]);
});

const YIELDS = {currency: 'USD', master: 'EUR', foreign: true, tax: 0.25,
  years: [{key: 'last365', label: '365 jours'}, {key: 'c0', label: '2026 (en cours)'}],
  averages: [{key: 'y1', label: '1 an'}, {key: 'y2', label: '2 ans'}],
  values: {master: {gross: {last365: 0.08, c0: 0.06, y1: 0.08, y2: 0.07}, net: {last365: 0.06, c0: 0.045, y1: 0.06, y2: 0.0525}},
           native: {gross: {last365: 0.1, c0: 0.09, y1: 0.1, y2: 0.09}, net: {last365: 0.075, c0: 0.0675, y1: 0.075, y2: 0.0675}}}};

test('the yields of an account: one chart and one table, with toggles net / gross, average / by year and currency', async () => {
  const {ctx, els} = load(async url => ({json: async () => (url.includes('transactions') ? [TX] : url.endsWith('/meta') ? {categories: [], currencies: ['EUR', 'USD'], master_currency: 'EUR'}
    : {account: {id: 'Livret', type: 'Livret A', bank: 'B', currency: 'USD', status: 'Open', mode: 'flow'}, interests: null, yields: YIELDS, deposits: []})}));
  await ctx.account('Livret');
  const panel = () => plain(els['#main'].innerHTML.slice(els['#main'].innerHTML.indexOf('g-yields')));
  assert.ok(panel().indexOf('yield-bars') < panel().indexOf('<table>'));   // the chart is above the table
  assert.match(panel(), /<h3>Rendements<\/h3>/);
  assert.match(panel(), /<tr><td class="s">1 an<\/td><td class="n ">6,0 %<\/td>/);   // net, average, in the currency of the application
  els['#yields'] = els['#yields'] || {};
  ctx.setYield('tax', 'gross');
  assert.match(plain(els['#yields'].innerHTML), /<td class="s">1 an<\/td><td class="n ">8,0 %/);
  ctx.setYield('mode', 'years');
  assert.match(plain(els['#yields'].innerHTML), /<td class="s">2026 \(en cours\)<\/td><td class="n ">6,0 %/);
  ctx.setYield('cur', 'native');
  assert.match(plain(els['#yields'].innerHTML), /<td class="s">2026 \(en cours\)<\/td><td class="n ">9,0 %/);
  const sw = plain(els['#yields'].innerHTML);
  assert.match(sw, /<label class="sw-row" title="Par année \/ Cumul"><span class="sw-title">.*?role="switch"[^>]*onchange="setYield\('mode', this.checked \? 'averages' : 'years'\)"/);
  assert.match(sw, /<span class="on">\$<\/span>.*?role="switch"[^>]* checked /);   // the second choice (on): the currency of the account
  assert.match(sw, /<span class="on">Par année<\/span> \/ <span class="">Cumul<\/span>/);   // the first one (off): by year
});

test('the currency toggle only exists for an account in another currency', async () => {
  const {ctx, els} = load(async url => ({json: async () => (url.includes('transactions') ? [TX] : url.endsWith('/meta') ? {categories: [], currencies: ['EUR'], master_currency: 'EUR'}
    : {account: {id: 'Livret', type: 'Livret A', bank: 'B', currency: 'EUR', status: 'Open', mode: 'flow'}, interests: null, yields: {...YIELDS, foreign: false, currency: 'EUR', values: {...YIELDS.values, native: null}}, deposits: []})}));
  await ctx.account('Livret');
  assert.doesNotMatch(els['#main'].innerHTML, /setYield\('cur'/);
  assert.match(els['#main'].innerHTML, /setYield\('tax', this\.checked \? 'gross' : 'net'\)/);
});

test('every amount of the tables of the spending page leads to its transactions', async () => {
  const report = {categories: [{category: 'Courses', total: 30, pct: 1}], series: [{period: '2024-01', spread: 10, raw: 12, avg12: 1}, {period: '2024-02', spread: 20, raw: 18, avg12: 2}],
    matrix: {Courses: {'2024-01': 10, '2024-02': 20}}, excluded: ['Salaire', 'Zero'], all_categories: ['Courses']};
  const {ctx, els} = load(async url => ({json: async () => (url.includes('spending') ? report : url.includes('meta') ? {categories: [], master_currency: 'EUR'} : [])}));
  await settle();
  await ctx.spending();
  const html = plain(els['#main'].innerHTML);
  const href = h => `<a class="drill" href="${h}" title="Voir les écritures">`;
  assert.ok(html.includes(href('#/spending/month/2024-01..2024-02/Courses')));                      // the total of a category: the periods shown
  assert.ok(html.includes(href('#/spending/month/2024-02/*?exclude=Salaire%2CZero') + '20,00 €'));   // spread amount of a period: all the categories but the left out ones
  assert.ok(html.includes(href('#/spending/month/2024-02/*?exclude=Salaire%2CZero&amp;raw=1') + '18,00 €'));   // raw amount
  assert.ok(html.includes(href('#/spending/month/2024-01/*?exclude=Salaire%2CZero') + '10 €'));   // total of the matrix: the left out categories, « Zero » always
});

test('the page of the transactions of a whole period (all the categories, raw amounts, a range of periods) asks for them and says what they are', async () => {
  const urls = [];
  const {ctx, els} = load(async url => {
    urls.push(url);
    return {json: async () => (url.includes('spending/transactions') ? {transactions: [{id: 1, date: '2024-01-05', account: 'C', description: 'x', subcategory: 'Courses', in_budget: null, amount_main: -5, counted: 5}], total: 5}
      : url.endsWith('/meta') ? {categories: [{subcategory: 'Courses', category: 'Alimentation'}, {subcategory: 'Paie', category: 'Salaire'}], master_currency: 'EUR'} : {})};
  });
  await settle();
  await ctx.spendingDetail('month', '2024-01..2024-03', '*', new URLSearchParams('exclude=Salaire,Zero&raw=1'));
  assert.ok(urls.some(u => u.includes('period=2024-01..2024-03') && u.includes('category=*') && u.includes('exclude=Salaire%2CZero') && u.includes('raw=1')), urls.join('\n'));
  assert.match(plain(els['#main'].innerHTML), /<h2>Dépenses : <span class="d">toutes les catégories<\/span> · <span class="d">2024-01 → 2024-03<\/span> · montants bruts<\/h2>/);
  assert.match(plain(els['#main'].innerHTML), /<tr id="tx-1">/);   // Alimentation is not excluded: the line is in the amount
});
