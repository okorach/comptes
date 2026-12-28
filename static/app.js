const $ = s => document.querySelector(s);
/* HTML escaping of a text (for the content of an element or of a double-quoted attribute). A text with nothing to escape is returned
   as it is (checked by the anchored pattern); otherwise the browser escapes it: set as the text of a node, read back as HTML. */
const ESC_NODE = document.createElement('span');
const esc = s => {
  const text = String(s ?? '');
  const plain = text.match(/^[^&<>"]*$/g);
  if (plain) return plain[0];
  ESC_NODE.textContent = text;
  return ESC_NODE.innerHTML.replaceAll('"', '&quot;');
};
let MASTER = 'EUR';  // master currency of the application: totals, balances and yields of all the accounts are in it
/* An amount that rounds to 0 is shown as 0, never as -0 (and not as negative: see cls) */
const cents = v => Math.round(v * 100) / 100 === 0 ? 0 : v;
const roundTo = (v, digits) => digits === 2 ? cents(v) : (Math.round(v) || 0);   // digits: 2 (cents) or 0 (rounded to the unit, never -0)
const num = (v, cur = sym(MASTER), digits = 2) => {
  if (v == null) return '';
  return formatNumber(roundTo(v, digits), digits) + ' ' + esc(cur);
};
/* A ratio that rounds to 0.0 % is 0.0 %: never -0.0 %, and not negative (so, not red) */
const pctValue = v => Math.round(v * 1000) === 0 ? 0 : v * 100;
const pct = v => v == null ? '–' : formatNumber(pctValue(v), 1) + ' %';
const negPct = v => pctValue(v) < 0;
const cls = v => cents(v) < 0 ? 'neg' : '';
const sym = c => ({EUR: '€', CHF: 'CHF', USD: '$', GBP: '£'}[c] || c);
async function api(path, method, body){
  const r = await fetch('/api/' + path, {method: method ?? 'GET', headers: {'Content-Type': 'application/json'}, body: body ? JSON.stringify(body) : undefined});
  const j = await r.json();
  if (j?.error === 'db-missing') globalThis.Android?.databaseMissing();   // the Android app asks where the database is
  if (j?.error) throw new Error(j.error);
  return j;
}
let META = null;
const meta = async () => {
  META = META || await api('meta');
  if (META.number_format) setNumberFormat(META.number_format);   // the separators chosen in the administration page
  MASTER = String(META.master_currency).match(/^[A-Z]{3}$/g)?.[0] ?? 'EUR';  // a currency code, nothing else
  return META;
};
const enc = encodeURIComponent;
// Escapes a value for use as a single-quoted JS string inside a double-quoted HTML attribute (onclick="f('...')")
const jsq = s => esc(String(s).replaceAll('\\', String.raw`\\`).replaceAll("'", String.raw`\'`).replaceAll('\n', String.raw`\n`).replaceAll('\r', String.raw`\r`));

/* ------------------------------------------------------------------ router */
async function route(){
  const [h, query] = location.hash.replace(/^#\/?/, '').split('?'), [name, ...rest] = h.split('/');
  document.querySelectorAll('#nav a').forEach(a => a.classList.toggle('on', a.dataset.r === (name === 'account' ? '' : name)));
  $('#main').innerHTML = 'Chargement…';
  NETWORTH_TALL = false;
  try {
    await meta();
    if (name === 'spending') await (rest.length ? spendingDetail(...rest.map(decodeURIComponent), new URLSearchParams(query)) : spending());   // #/spending/<group>/<period>/<category>[?exclude=..&raw=1]: the transactions
    else if (name === 'interests') await interests();
    else if (name === 'admin') await admin();
    else if (name === 'search') await searchPage();
    else if (name === 'account') await account(decodeURIComponent(rest[0] ?? ''), '', rest[1] === 'tx' ? Number(rest[2]) || null : null);  // #/account/<id>/tx/<n> shows transaction n
    else await home();
  } catch (e) { const err = document.createElement('div'); err.className = 'err'; err.textContent = 'Erreur : ' + e.message; $('#main').replaceChildren(err); }
}
window.addEventListener('hashchange', route);

/* Average monthly growth of the net worth over the previous `months` months, rounded to the hundred and floored at 0 (column "Epargne Mensuelle" of the "Solde" tab of Comptes.xlsm) */
const SAVINGS_MONTHS = 24;
function monthlySavings(totals, months = SAVINGS_MONTHS){
  return totals.map((v, i) => {
    const before = totals[i - months];
    return v == null || before == null ? null : Math.max(0, Math.round((v - before) / months / 100) * 100);
  });
}

/* Collapsible blocks (<details>), collapsed by default; the ones the user opened stay open when the page is redrawn */
const OPEN_PANES = new Set();
const paneStart = (id, title) => `<details class="pane" ${OPEN_PANES.has(id) ? 'open' : ''} ontoggle="paneToggle('${id}', this.open)"><summary><h3>${title}</h3></summary>`;
function paneToggle(id, open){ if (open) OPEN_PANES.add(id); else OPEN_PANES.delete(id); }

/* ------------------------------------------------------------------ home */
async function home(){
  const open = !$('#showClosed')?.checked;  // closed accounts are hidden unless « Montrer les comptes fermés » is ticked
  const [acc, nw] = await Promise.all([api('accounts'), api('networth?open=' + (open ? 1 : 0)), meta()]);
  const shown = acc.filter(a => !open || a.status === 'Open');
  const total = shown.reduce((s, a) => s + a.balance_main, 0);
  const sumBy = f => { const o = {}; shown.forEach(a => { const k = f(a) || '–'; o[k] = (o[k] || 0) + a.balance_main; }); return Object.entries(o).sort((a, b) => b[1] - a[1]); };
  const kvRow = ([k, v]) => `<tr><td>${esc(k)}</td><td class="n ${cls(v)}">${num(v)}</td></tr>`;
  const tbl = rows => '<table>' + rows.map(kvRow).join('') + '</table>';
  const byYear = {}; shown.forEach(a => { const k = a.availability || 0; byYear[k] = (byYear[k] || 0) + a.balance_main; });
  $('#main').innerHTML = `<div class="title-row"><div><div class="mut">Patrimoine</div><div class="big">${num(total)}</div></div><button onclick="toggleNetworthHeight()">${NETWORTH_TALL ? 'Réduire le graphique' : 'Agrandir le graphique'}</button></div>
  ${drawChart(nw.map(p => p.month), [
    {name: `Épargne mensuelle (moy. ${SAVINGS_MONTHS} mois)`, color: 'var(--pos-light)', type: 'bar', axis: 'right', unit: sym(MASTER) + '/mois', values: monthlySavings(nw.map(p => p.total))},
    {name: 'Patrimoine', color: 'var(--acc)', type: 'line', values: nw.map(p => p.total)}], {xticks: 12, unit: sym(MASTER), height: NETWORTH_TALL ? 420 : 280})}
  <div class="title-row"><h3>Comptes</h3><label><input type="checkbox" id="showClosed" ${open ? '' : 'checked'} onchange="home()"> Montrer les comptes fermés</label></div>${dataTable(homeColumns(), shown.sort((a, b) => b.balance_main - a.balance_main), homeRow, {noun: 'comptes', footer: homeTotal, sort: HOME_SORT, onSort: s => { HOME_SORT = s; }})}
  <div class="row" style="align-items:start">${paneStart('bank', 'Par banque')}${tbl(sumBy(a => a.bank))}</details>
  ${paneStart('year', 'Par année de disponibilité')}${tbl(Object.entries(byYear).sort((a, b) => a[0] - b[0]).map(([k, v]) => [k === '0' ? 'Immédiate' : k, v]))}</details>
  ${paneStart('type', 'Par type')}${tbl(sumBy(a => a.type))}</details></div>`;
}
/* The sort of the accounts table: by name at first, then what the user chose (also none), kept when leaving the page and coming back */
let HOME_SORT = {col: 0, dir: 'asc'};
/* The patrimoine chart has the default height; a button shows it 50 % taller (420 instead of 280) until the next navigation */
let NETWORTH_TALL = false;
function toggleNetworthHeight(){ NETWORTH_TALL = !NETWORTH_TALL; return home(); }
const homeColumns = () => [
  {label: 'Compte', filter: false, value: a => a.id}, {label: 'Solde ' + sym(MASTER), num: true, filter: false, value: a => a.balance_main},
  {label: 'Dernière MAJ', fit: true, filter: 'range', input: 'date', value: a => a.last_date ? a.last_date.slice(0, 10) : null},   // the date of the last transaction, or of the last balance for the accounts kept by their balance
  {label: 'Solde (devise)', num: true, filter: false, value: a => a.currency === MASTER ? null : a.balance_native}, {label: 'Type', value: a => a.type}, {label: 'Banque', value: a => a.bank},
];
const isoDay = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/* Bubbles right of the name of an account, flagging what needs attention; red is the worse, orange the lesser. The tooltip gives the last update. */
const bubble = (warn, text) => `<span class="stale-dot${warn ? ' warn' : ''}" role="img" title="${esc(text)}" aria-label="${esc(text)}"></span>`;
const daysAgo = (today, shift) => { const d = new Date(today); shift(d); return isoDay(d); };
/* Open account with no transaction (no balance) for more than 3 months (orange) or more than 1 year (red) */
function staleBubble(a, today = new Date()){
  if (a.status !== 'Open') return '';
  const last = a.last_date ? a.last_date.slice(0, 10) : null;   // no last date: never any transaction, the worst case
  if (last && last >= daysAgo(today, d => d.setMonth(d.getMonth() - 3))) return '';
  return bubble(last !== null && last >= daysAgo(today, d => d.setFullYear(d.getFullYear() - 1)), 'Dernière mise à jour du solde: ' + (last ?? '–'));
}
/* Open account whose yields were not recalculated for more than 1 month (red) or more than 15 days (orange) */
function calcBubble(r, today = new Date()){
  if (r.status !== 'Open' || !r.calc_date) return '';
  const last = r.calc_date.slice(0, 10);
  if (last >= daysAgo(today, d => d.setDate(d.getDate() - 15))) return '';
  return bubble(last >= daysAgo(today, d => d.setMonth(d.getMonth() - 1)), 'Dernière mise à jour des rendements: ' + last);
}
/* Shown when hovering on the name of the account (replaces the old column) */
const availabilityText = a => 'Disponibilité: ' + (a.availability || 'Immédiate');
/* Last line: total of the balances in the master currency of the accounts shown (so, of the filtered ones) */
function homeTotal(rows){
  const total = rows.reduce((t, a) => t + a.balance_main, 0);
  return `<tr class="total"><td class="s">Total</td><td class="n ${cls(total)}">${num(total)}</td><td></td><td></td><td></td><td></td></tr>`;
}
const homeRow = a => `<tr class="click${a.status === 'Closed' ? ' closed' : ''}" onclick="location.hash='#/account/${enc(a.id)}'"><td title="${esc(availabilityText(a))}">${esc(a.id)}${staleBubble(a)}</td><td class="n ${a.status === 'Closed' ? '' : cls(a.balance_main)}">${num(a.balance_main)}</td><td class="fit">${esc(a.last_date ? a.last_date.slice(0, 10) : '–')}</td><td class="n mut">${a.currency === MASTER ? '' : num(a.balance_native, sym(a.currency))}</td><td>${esc(a.type)}</td><td>${esc(a.bank)}</td></tr>`;

/* ------------------------------------------------------------------ spending */
let SP = {group: 'month', matrixGroup: 'month', months: 36, window: null, exclude: null, zeroColumn: true};   // window: set by the sliders, instead of `months`
/* The quarter or the year in progress is incomplete: an orange bullet is shown next to it (the month too) */
function incompleteBubble(period, group, today = new Date()){
  const year = today.getFullYear();
  const current = {year: String(year), quarter: `${year}-T${Math.floor(today.getMonth() / 3) + 1}`, month: `${year}-${String(today.getMonth() + 1).padStart(2, '0')}`}[group];
  return period === current ? bubble(true, {year: 'Année incomplète', quarter: 'Trimestre incomplet', month: 'Mois incomplet'}[group]) : '';
}
/* The general category of what should cancel itself out (transfers): never in the total of a period of the matrix; its column is shown
   or hidden by its own toggle, whether it is included in the chart or not */
const NOT_IN_TOTAL = 'Zero';
/* The general categories left out of the matrix: those left out of the page, except « Zero » which follows the toggle of its column */
const matrixExclude = (excluded, zeroColumn) => [...excluded.filter(c => c !== NOT_IN_TOTAL), ...(zeroColumn ? [] : [NOT_IN_TOTAL])];
/* Total of a period over the general categories of the matrix; null when none has an amount */
function periodTotal(matrix, period){
  const amounts = Object.entries(matrix).filter(([c, row]) => c !== NOT_IN_TOTAL && row[period] != null).map(([, row]) => row[period]);
  return amounts.length ? amounts.reduce((s, v) => s + v, 0) : null;
}
const GROUPINGS = [['month', 'Mois'], ['quarter', 'Trimestre'], ['year', 'Année']];
const groupOptions = selected => GROUPINGS.map(([v, l]) => `<option value="${v}" ${selected === v ? 'selected' : ''}>${l}</option>`).join('');
/* The whole history is asked (50 years): what the page shows of it is a time window, moved by the sliders of the chart */
const HISTORY = 600;
const LATEST = '9999-12';   // the end of a window that follows the current month
/* First and last month ("YYYY-MM") of a period: a month, a quarter ("YYYY-Tn") or a year */
function periodMonths(period){
  if (period.length === 4) return [period + '-01', period + '-12'];
  const [year, quarter] = period.split('-T');
  if (!quarter) return [period, period];
  const month = n => year + '-' + String(n).padStart(2, '0');
  return [month(3 * quarter - 2), month(3 * quarter)];
}
const inWindow = (period, w) => { const [first, last] = periodMonths(period); return last >= w.from && first <= w.to; };
/* The window asked: the one of the sliders, else the last SP.months months */
const spendingWindow = (today = new Date()) => SP.window ?? {from: isoDay(new Date(today.getFullYear(), today.getMonth() - SP.months + 1, 1)).slice(0, 7), to: LATEST};
/* First and last of the periods of the chart in a window: two of them at least (the sliders need it); all when there are too few for sliders */
function windowIndices(periods, w){
  const n = periods.length;
  if (n < 3) return [0, n - 1];
  const found = periods.findIndex(p => inWindow(p, w));
  const from = Math.max(0, Math.min(found < 0 ? n - 2 : found, n - 2));
  return [from, Math.max(from + 1, periods.findLastIndex(p => inWindow(p, w)))];
}
/* Total and share of each general category over some periods, the largest first */
function categoryTotals(matrix, periods){
  const rows = Object.entries(matrix).filter(([, row]) => periods.some(p => row[p] != null))
    .map(([category, row]) => ({category, total: periods.reduce((s, p) => s + (row[p] ?? 0), 0)}));
  const total = rows.reduce((s, c) => s + c.total, 0) || 1;
  return rows.map(c => ({...c, pct: c.total / total})).sort((a, b) => b.total - a.total);
}
let SPENDING = null;   // {r, mr, left}: the reports of the page (whole history), for its chart and, with the grouping of the matrix, for its matrix (left: the categories it leaves out)
/* The transactions behind an amount of a table: all the categories ('*') but the excluded ones, and the amounts of the dates (raw) rather than the spread ones */
const ALL_CATEGORIES = '*';
function detailHref(group, period, category, {exclude = [], raw = false} = {}){
  const query = [exclude.length ? 'exclude=' + enc(exclude.join(',')) : '', raw ? 'raw=1' : ''].filter(Boolean).join('&');
  return '#/spending/' + [group, period, category].map(enc).join('/') + (query ? '?' + query : '');
}
const drillLink = (href, text) => '<a class="drill" href="' + esc(href) + '" title="Voir les écritures">' + text + '</a>';
function categoryTable(categories, range = ''){
  const link = c => drillLink(detailHref(SP.group, range, c.category), num(c.total));   // the total of the periods shown
  const row = c => `<tr><td>${esc(c.category)}</td><td class="n ${cls(-c.total)}">${range ? link(c) : num(c.total)}</td><td class="n">${pct(c.pct)}</td></tr>`;
  return '<tr><th>Catégorie générale</th><th class="n">Total</th><th class="n">%</th></tr>' + categories.map(row).join('');
}
function periodTable(series){
  const monthly = SP.group === 'month';   // 12-month average: monthly view only
  const avgCell = x => monthly ? `<td class="n">${num(x.avg12)}</td>` : '';
  const excluded = SPENDING.r.excluded, link = (x, raw) => drillLink(detailHref(SP.group, x.period, ALL_CATEGORIES, {exclude: excluded, raw}), num(raw ? x.raw : x.spread));
  const row = x => `<tr><td>${x.period}${incompleteBubble(x.period, SP.group)}</td><td class="n">${link(x, false)}</td><td class="n">${link(x, true)}</td>${avgCell(x)}</tr>`;
  const head = '<tr><th>Période</th><th class="n">Lissées</th><th class="n">Brutes</th>' + (monthly ? '<th class="n">Moy. 12 mois</th>' : '') + '</tr>';
  return head + series.toReversed().map(row).join('');
}
/* One row per period (the latest first), one column per general category */
function matrixTable(matrix, periods, categories){
  // an amount leads to its transactions
  const detailLink = (p, c) => '#/spending/' + [SP.matrixGroup, p, c].map(enc).join('/');
  const matrixCell = (p, c) => {
    const v = matrix[c][p];
    return '<td class="n">' + (v == null ? '' : drillLink(detailLink(p, c), num(v, sym(MASTER), 0))) + '</td>';
  };
  // the columns that have an amount in these periods, in the order of the totals of the page, « Zero » last
  const rank = c => c === NOT_IN_TOTAL ? Infinity : categories.findIndex(x => x.category === c);
  const cats = Object.keys(matrix).filter(c => periods.some(p => matrix[c][p] != null)).sort((a, b) => rank(a) - rank(b));
  const totalLeft = [...new Set([...SPENDING.left, NOT_IN_TOTAL])];   // the total is the one of the categories shown, « Zero » excepted
  const totalCell = p => '<td class="n total-col">' + (periodTotal(matrix, p) == null ? '' : drillLink(detailHref(SP.matrixGroup, p, ALL_CATEGORIES, {exclude: totalLeft}), num(periodTotal(matrix, p), sym(MASTER), 0))) + '</td>';
  const matrixRow = p => '<tr><td class="d">' + p + incompleteBubble(p, SP.matrixGroup) + '</td>' + totalCell(p) + cats.map(c => matrixCell(p, c)).join('') + '</tr>';
  const columns = cats.map(c => `<th class="n d">${esc(c)}</th>`).join('');
  const head = `<tr><th>Période</th><th class="n total-col" title="Somme des catégories générales affichées, sauf « ${NOT_IN_TOTAL} »">Total</th>${columns}</tr>`;
  return head + periods.toReversed().map(matrixRow).join('');
}
/* The three tables of the page, for the periods of the chart from `from` to `to` */
function spendingTables(from, to){
  const {r, mr} = SPENDING, series = r.series.slice(from, to + 1);
  if (!series.length) return {category: categoryTable([]), period: periodTable([]), matrix: matrixTable({}, [], [])};
  const w = {from: periodMonths(series[0].period)[0], to: periodMonths(series.at(-1).period)[1]};
  const categories = categoryTotals(r.matrix, series.map(x => x.period));
  const periods = mr.series.map(x => x.period).filter(p => inWindow(p, w));
  return {category: categoryTable(categories, series[0].period + '..' + series.at(-1).period), period: periodTable(series), matrix: matrixTable(mr.matrix, periods, categories)};
}
/* The sliders of the chart moved: the tables follow, the chart redraws itself */
function spendingRange(from, to){
  const {series} = SPENDING.r;
  SP.window = {from: periodMonths(series[from].period)[0], to: to === series.length - 1 ? LATEST : periodMonths(series[to].period)[1]};
  $('#sp-months').value = 'custom';
  for (const [name, html] of Object.entries(spendingTables(from, to))) $('#sp-' + name).innerHTML = html;
}
function setSpendingMonths(months){
  SP.months = Number(months);
  SP.window = null;
  void spending();
}
async function spending(){
  await meta();
  const q = `spending?group=${SP.group}&months=${HISTORY}` + (SP.exclude ? `&exclude=${enc(SP.exclude.join(','))}` : '');
  const r = await api(q);
  SP.exclude = r.excluded;
  const s = r.series;
  // the matrix has its own grouping and column « Zero »: asked again only when it differs from the page
  const left = matrixExclude(r.excluded, SP.zeroColumn);
  const same = SP.matrixGroup === SP.group && left.length === r.excluded.length && left.every(c => r.excluded.includes(c));
  const mr = same ? r : await api(`spending?group=${SP.matrixGroup}&months=${HISTORY}&exclude=${enc(left.join(','))}`);
  SPENDING = {r, mr, left};
  const periods = s.map(x => x.period);
  const [from, to] = windowIndices(periods, spendingWindow());
  const tables = spendingTables(from, to);
  const chips = r.all_categories.concat(r.all_categories.includes('(sans catégorie)') ? [] : ['(sans catégorie)']).map(c =>
    `<label><input type="checkbox" ${r.excluded.includes(c) ? '' : 'checked'} onchange="toggleCat('${jsq(c)}',this.checked)"> <span class="d">${esc(c)}</span></label>`).join('');
  const spans = [[12, '12 mois'], [24, '24 mois'], [36, '3 ans'], [60, '5 ans'], [120, '10 ans'], [HISTORY, 'Tout']];
  const spanOptions = spans.map(([v, l]) => `<option value="${v}" ${!SP.window && SP.months === v ? 'selected' : ''}>${l}</option>`).join('');
  const series = [{name: 'Dépenses lissées', color: 'var(--acc)', type: 'bar', values: s.map(x => x.spread)}]
    .concat(SP.group === 'month' ? [{name: 'Moyenne 12 mois', color: 'var(--neg)', type: 'line', values: s.map(x => x.avg12)}] : []);
  $('#main').innerHTML = `<h2>Dépenses</h2>
  <div class="row"><label>Regroupement<select onchange="SP.group=this.value;spending()">${groupOptions(SP.group)}</select></label>
  <label>Période<select id="sp-months" onchange="setSpendingMonths(this.value)">${spanOptions}<option value="custom" hidden ${SP.window ? 'selected' : ''}>Personnalisée</option></select></label></div>
  <div class="chips"><span class="mut">Catégories générales incluses :</span> ${chips}</div>
  <div class="mut" style="font-size:12px;margin:4px 0">Dépenses = −montant sur les comptes « en budget ». Les écritures avec un nombre N (&gt;1) dans « In Budget » sont lissées sur N mois. Les curseurs du graphique choisissent la période affichée.</div>
  ${drawChart(periods, series, {xticks: 12, unit: sym(MASTER), from, to, onRange: spendingRange})}
  <div class="row" style="align-items:start">${paneStart('category', 'Par catégorie générale')}<table id="sp-category">${tables.category}</table></details>
  ${paneStart('period', 'Par période')}<div class="scroll" style="max-height:420px;overflow-y:auto"><table id="sp-period">${tables.period}</table></div></details></div>
  <div class="title-row"><h3>Période × catégorie générale</h3><label>Regroupement<select id="matrixGroup" onchange="SP.matrixGroup=this.value;spending()">${groupOptions(SP.matrixGroup)}</select></label><label class="inline"><input type="checkbox" id="zeroColumn" ${SP.zeroColumn ? 'checked' : ''} onchange="SP.zeroColumn=this.checked;spending()"> Colonne « ${NOT_IN_TOTAL} »</label></div><div class="scroll"><table id="sp-matrix">${tables.matrix}</table></div>`;
}
function toggleCat(c, included){
  const set = new Set(SP.exclude || []); included ? set.delete(c) : set.add(c);
  SP.exclude = [...set];
  if (!SP.exclude.length) SP.exclude = [''];
  void spending();
}

/* The transactions behind an amount of the matrix; their category can be changed in the table.
   A line whose new category is in another general category stays shown, marked as moved, until the page is left */
const detailTitle = (category, period, raw) => 'Dépenses : <span class="d">' + (category === ALL_CATEGORIES ? 'toutes les catégories' : esc(category)) + '</span> · <span class="d">'
  + esc(period.replace('..', ' → ')) + '</span>' + (raw ? ' · montants bruts' : '');
async function spendingDetail(group, period, category, opts = new URLSearchParams()){
  const exclude = (opts.get('exclude') ?? '').split(',').filter(Boolean), raw = opts.get('raw') === '1';
  const q = 'spending/transactions?group=' + enc(group) + '&period=' + enc(period) + '&months=' + HISTORY + '&category=' + enc(category)
    + (exclude.length ? '&exclude=' + enc(exclude.join(',')) : '') + (raw ? '&raw=1' : '');
  const [r, m] = await Promise.all([api(q), meta()]);
  const rows = r.transactions, general = new Map(m.categories.map(c => [c.subcategory, c.category]));
  const names = [...new Set([...general.keys(), ...rows.map(t => t.subcategory)].filter(Boolean))].toSorted(tableCompare);
  const generalOf = t => general.get(t.fixed_category || t.subcategory) || '(sans catégorie)';
  const leaves = t => category === ALL_CATEGORIES ? exclude.includes(generalOf(t)) : generalOf(t) !== category;   // a line that is not in this amount any more
  const drawRow = t => detailRow(t, generalOf(t), leaves(t));
  const summary = () => detailSummary(r.total, rows.filter(leaves));
  PICK = {rows, row: drawRow, names, changed: () => { $('#drill-total').innerHTML = summary(); }};
  pickerClose();
  $('#main').innerHTML = `<h2>${detailTitle(category, period, raw)}</h2>
  <div class="row"><button onclick="location.hash='#/spending'">← Retour aux dépenses</button></div>
  <div id="drill-total">${summary()}</div>
  <div class="mut" style="font-size:12px;margin:4px 0">« Compté » est la part de l'écriture dans la période (différente du montant quand elle est lissée sur plusieurs mois). Pour changer une catégorie, taper la nouvelle dans sa case puis Entrée.</div>
  ${dataTable(DETAIL_COLUMNS, rows, drawRow, {noun: 'écritures', footer: detailFooter})}`;
}
/* What is left of the amount of the matrix, once the lines moved to another general category are taken out */
function detailSummary(total, moved){
  const left = total - moved.reduce((s, t) => s + t.counted, 0);
  const text = 'Total : <b class="d">' + num(left) + '</b>';
  if (!moved.length) return text;
  const lines = moved.length > 1 ? ' écritures déplacées' : ' écriture déplacée';
  return text + ' · ' + moved.length + lines + ' vers une autre catégorie générale';
}
const DETAIL_COLUMNS = [
  {label: 'Date', filter: 'range', input: 'date', value: t => t.date}, {label: 'Compte', filter: 'checks', value: t => t.account},
  {label: 'Description', filter: 'text', value: t => t.description}, {label: 'Montant', num: true, filter: 'range', value: t => t.amount_main},
  {label: 'Compté', num: true, filter: false, value: t => t.counted}, {label: 'Catégorie', filter: 'checks', value: t => t.fixed_category || t.subcategory},
];
function detailRow(t, general, moved){
  // the default category of an account replaces the one of its transactions: nothing to change here
  const field = t.fixed_category
    ? '<span title="Catégorie par défaut du compte">' + esc(t.fixed_category) + ' <span class="mut">(compte)</span></span>'
    : categoryInput(t);
  const note = moved ? ' <small class="mut">→ ' + esc(general) + '</small>' : '';
  const budget = t.in_budget ? ' <span class="mut">(' + esc(t.in_budget) + ')</span>' : '';
  const link = '#/account/' + enc(t.account) + '/tx/' + Number(t.id);
  return `<tr id="tx-${Number(t.id)}"${moved ? ' class="moved"' : ''}><td class="nw">${esc(t.date)}</td><td><a class="tx-link" href="${esc(link)}" title="Voir dans le compte">${esc(t.account)}</a></td><td>${esc(t.description)}${budget}</td>
  <td class="n ${cls(t.amount_main)}">${num(t.amount_main)}</td><td class="n">${num(t.counted)}</td><td class="nw cat">${field}${note}</td></tr>`;
}
/* Total of what is counted for the lines shown (so, of the filtered ones) */
const detailFooter = rows => '<tr class="total"><td class="s">Total</td><td></td><td></td><td></td><td class="n">' + num(rows.reduce((s, t) => s + t.counted, 0)) + '</td><td></td></tr>';

/* ------------------------------------------------------------------ interests */
async function interests(msg = ''){
  const rows = await api('interests');
  $('#main').innerHTML = `<h2>Rendements annualisés (nets d'impôt)</h2>
  <div class="row"><button class="primary" onclick="recalc()">Recalculer</button><span class="ok">${msg}</span></div>
  <div class="mut" style="font-size:12px">Taux actuariel équivalent à l'ancien « Valeur cible » d'Excel : solde initial + versements capitalisés = solde final. Net = brut × (1 − fiscalité du compte).</div>
  ${dataTable(INTEREST_COLUMNS, rows, interestRow, {noun: 'comptes'})}`;
}
async function recalc(){
  const r = await api('interests/recalc', 'POST', {force: true});
  await interests(`${r.n} comptes recalculés`);
}

/* ------------------------------------------------------------------ account */
/* Small line icons (24x24, drawn with the colour of the text) for the buttons of the rows */
const ICONS = {
  pen: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  filterOff: '<path d="M3 4h16l-6 7.5V18l-4 2v-8.5Z"/><path d="M16.5 14.5l5 5"/><path d="M21.5 14.5l-5 5"/>',
  trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>',
};
const iconButton = (icon, label, onclick, attrs = '') => `<button class="icon"${attrs ? ' ' + attrs : ''} title="${label}" aria-label="${label}" onclick="${onclick}"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[icon]}</svg></button>`;
let FOCUS = null;  // transaction to show (highlighted) in the account page: the one found by the search
/* Accounts whose transactions are shown without the « Montant » columns (the balance is what matters, the amounts are the movements of the market) */
const NO_AMOUNT_TYPES = new Set(['Assurance Vie', 'PER', 'PERCO', 'PEA', 'Actions', 'PEE', 'Investment']);
const showsAmount = a => !NO_AMOUNT_TYPES.has(a.type);
/* Ids of the transactions that have the same date, the same amount and the same description as another one of the list
   (the ones the user acknowledged as "not a duplicate" are left out) */
function duplicateIds(transactions){
  const groups = new Map();
  for (const t of transactions) {
    if (t.native_amount === null || t.native_amount === undefined || t.not_duplicate) continue;
    const key = JSON.stringify([t.date, Math.round(t.native_amount * 100), (t.description ?? '').trim(), t.currency ?? null]);
    groups.set(key, [...(groups.get(key) ?? []), t.id]);
  }
  return new Set([...groups.values()].filter(ids => ids.length > 1).flat());
}
const DUPLICATE_TEXT = 'Transaction potentiellement doublon';
/* Orange bullet; hovering (or focusing) it shows the text and a button to say that it is not a duplicate */
const duplicateBubble = (t, aid) => `<span class="dup" tabindex="0"><span class="stale-dot warn" role="img" aria-label="${DUPLICATE_TEXT}"></span><span class="dup-pop">${DUPLICATE_TEXT}<button onclick="notDuplicate(${Number(t.id)},'${jsq(aid)}')">Pas un doublon</button></span></span>`;
async function notDuplicate(tid, aid){
  const y = window.scrollY;
  await api('transaction/' + tid + '/not_duplicate', 'POST', {});
  await account(aid);
  window.scrollTo?.(0, y);   // stay where we were in the list
}
/* The end of the line of a transaction: description, category (typed in the cell when there is none) and buttons */
function txEnd(t, aid, category){
  const edit = `editTx(${esc(JSON.stringify(t))})`, del = `delTx(${Number(t.id)},'${jsq(aid)}')`;
  const budget = t.in_budget ? ` <span class="mut">(${esc(t.in_budget)})</span>` : '';
  const categoryText = t.subcategory ? esc(t.subcategory) : categoryInput(t);   // no category yet: it is typed in the cell
  const categoryCell = category ? '<td>' + categoryText + budget + '</td>' : '';
  return `<td>${esc(t.description)}</td>${categoryCell}
  <td class="s actions">${iconButton('pen', 'Modifier', edit)}${iconButton('trash', 'Supprimer', del)}</td></tr>`;
}
const txStart = t => `<tr id="tx-${Number(t.id)}"${t.id === FOCUS ? ' class="hl"' : ''}><td class="nw">${esc(t.date)}</td>`;
function txRow(t, foreign, aid, hasFx = false, amounts = true, duplicates = new Set(), category = true){
  const nativeAmount = foreign && amounts ? `<td class="n mut">${num(t.native_amount, '')}</td>` : '';
  const native = foreign ? nativeAmount + `<td class="n mut">${num(t.native_balance, '')}</td>` : '';
  const flag = duplicates.has(t.id) ? duplicateBubble(t, aid) : '';   // orange bullet left of the amount
  const amount = amounts ? `<td class="n ${cls(t.amount_main)}">${flag}${num(t.amount_main)}</td>` : '';
  const origin = hasFx ? `<td class="n mut">${num(t.fx_amount, '')}</td><td>${esc(t.fx_currency)}</td>` : '';
  return `${txStart(t)}${amount}<td class="n">${num(t.balance_main)}</td>${native}${origin}${txEnd(t, aid, category)}`;
}
const NATIVE_KEY = {y1: 'n1', y2: 'n2', y3: 'n3', y4: 'n4', y5: 'n5', y8: 'n8', y_all: 'n_all'};
const INTEREST_PERIODS = [['1 an', 'y1'], ['2 ans', 'y2'], ['3 ans', 'y3'], ['4 ans', 'y4'], ['5 ans', 'y5'], ['8 ans', 'y8'], ['Depuis le début', 'y_all']];
/* Yield in the master currency, with below it (in small) the yield in the currency of the account, without the exchange rate effect */
const nativeRateHtml = (native, currency) => {
  if (native == null || !currency || currency === MASTER) return '';
  const neg = negPct(native) ? ' neg' : '';
  return `<small class="native-rate mut${neg}" title="Rendement en ${esc(currency)}, hors effet de change">${pct(native)} ${esc(currency)}</small>`;
};
const rateHtml = (v, native, currency) => {
  if (v == null) return '<span class="mut">–</span>';
  return `<span class="${negPct(v) ? 'neg' : ''}">${pct(v)}</span>${nativeRateHtml(native, currency)}`;
};
const interestRow = r => `<tr class="click" onclick="location.hash='#/account/${enc(r.account)}'"><td>${esc(r.account)}${staleBubble(r)}${calcBubble(r)}</td><td>${esc(r.type)}</td>${rateCells(r)}</tr>`;
const rateCells = r => Object.entries(NATIVE_KEY).map(([y, n]) => `<td class="n">${rateHtml(r[y], r[n], r.currency)}</td>`).join('');
const INTEREST_COLUMNS = [
  {label: 'Compte', value: r => r.account}, {label: 'Type', value: r => r.type},
  ...INTEREST_PERIODS.map(([label, key]) => ({label, num: true, filter: false, value: r => r[key]})),
];

function depositRow(d, aid){
  const del = `delDep(${Number(d.id)},'${jsq(aid)}')`;
  return `<tr><td>${esc(d.date)}</td><td class="n">${num(d.amount_main)}</td><td class="s actions">${iconButton('trash', 'Supprimer', del)}</td></tr>`;
}
/* Layout of an account page (CSS grid): wide screen = transactions on the left, yields then deposits on the right;
   stacked = yields, transactions, then deposits at the bottom of the page */
/* One chart and one table of the yields of the account, with one set of toggles: net or gross, by year or average up to today and,
   for an account in another currency than the one of the application, in the one or in the other */
let YV = {tax: 'net', mode: 'averages', cur: 'master'}, YDATA = null;
const YIELD_TOGGLES = {tax: [['net', 'Net'], ['gross', 'Brut']], mode: [['years', 'Par année'], ['averages', 'Cumul']]};   // [off, on] of a switch
function yieldItems(d, v){
  const values = d.values[v.cur === 'native' && d.values.native ? 'native' : 'master'][v.tax];
  return d[v.mode].map(p => ({label: p.label, value: values[p.key]}));
}
/* A rounded switch: the first choice when off, the second when on; the title tells the two, the chosen one in bold */
function yieldToggle(name, [[off, offLabel], [on, onLabel]]){
  const mark = (key, label) => `<span class="${key === YV[name] ? 'on' : ''}">${esc(label)}</span>`;
  return `<label class="sw-row" title="${esc(offLabel)} / ${esc(onLabel)}"><span class="sw-title">${mark(off, offLabel)} / ${mark(on, onLabel)}</span>`
    + `<span class="sw"><input type="checkbox" role="switch" aria-label="${esc(offLabel)} / ${esc(onLabel)}" ${YV[name] === on ? 'checked' : ''} onchange="setYield('${name}', this.checked ? '${on}' : '${off}')"><i></i></span></label>`;
}
function yieldsHtml(d){
  if (!d) return '<div class="mut">Pas encore calculé</div>';
  const items = yieldItems(d, YV), currencies = [['master', sym(d.master)], ['native', sym(d.currency)]];
  const rows = items.map(i => `<tr><td class="s">${esc(i.label)}</td><td class="n ${negPct(i.value) ? 'neg' : ''}">${pct(i.value)}</td></tr>`).join('');
  return `<div class="row yield-toggles">${yieldToggle('tax', YIELD_TOGGLES.tax)}${yieldToggle('mode', YIELD_TOGGLES.mode)}${d.foreign ? yieldToggle('cur', currencies) : ''}</div>`
    + `${yieldBars(items)}<table>${rows}</table>`;
}
function setYield(name, value){ YV = {...YV, [name]: value}; $('#yields').innerHTML = yieldsHtml(YDATA); }
function yieldsPanel(info){
  YDATA = info.yields;
  return `<div class="g-yields"><h3>Rendements</h3><div id="yields">${yieldsHtml(YDATA)}</div></div>`;
}
function depositsPanel(info, a, cur){
  return `<div class="g-deposits"><h3>Versements</h3><div class="row"><label>Date<input type="date" id="d_date" value="${new Date().toISOString().slice(0, 10)}"></label><label>Montant (${cur})<input id="d_amt" size="10"></label><button onclick="addDep('${jsq(a.id)}')">Ajouter</button></div>
  <div class="scroll" style="max-height:340px;max-width:460px;overflow-y:auto"><table>${info.deposits.map(d => depositRow(d, a.id)).join('')}</table></div></div>`;
}
const txColumns = (foreign, cur, hasFx, amounts = true, category = true) => [
  {label: 'Date', filter: 'range', input: 'date', value: t => t.date}, ...(amounts ? [{label: 'Montant ' + sym(MASTER), num: true, filter: 'range', value: t => t.amount_main}] : []),
  {label: 'Solde ' + sym(MASTER), num: true, filter: false, value: t => t.balance_main},
  ...(foreign && amounts ? [{label: `Montant ${cur}`, num: true, filter: 'range', value: t => t.native_amount}] : []), ...(foreign ? [{label: `Solde ${cur}`, num: true, filter: false, value: t => t.native_balance}] : []),
  ...(hasFx ? [{label: "Montant d'origine", num: true, value: t => t.fx_amount}, {label: "Devise d'origine", value: t => t.fx_currency}] : []),
  {label: 'Description', filter: 'text', value: t => t.description}, ...(category ? [{label: 'Catégorie', filter: 'checks', value: t => t.subcategory}] : []), {label: '', sort: false, filter: false, clearButton: true, value: () => null},
];
/* ------------------------------------------------------------ multi-currency accounts */
/* Each transaction is in its currency, with the balance of that currency; the total of all of them is given in the currency of the
   application and, when it is another one, in the currency of the account */
function multiRow(t, a, duplicates = new Set(), category = true){
  const flag = duplicates.has(t.id) ? duplicateBubble(t, a.id) : '';
  const own = a.currency === MASTER ? '' : `<td class="n">${num(t.account_balance, sym(a.currency))}</td>`;
  return `${txStart(t)}<td class="n ${cls(t.native_amount)}">${flag}${num(t.native_amount, '')}</td><td>${esc(t.currency)}</td><td class="n">${num(t.native_balance, '')}</td>`
    + `<td class="n mut">${num(t.amount_main)}</td><td class="n">${num(t.balance_main)}</td>${own}${txEnd(t, a.id, category)}`;
}
const multiColumns = (currency, category = true) => [
  {label: 'Date', filter: 'range', input: 'date', value: t => t.date}, {label: 'Montant', num: true, filter: 'range', value: t => t.native_amount},
  {label: 'Devise', filter: 'checks', value: t => t.currency}, {label: 'Solde devise', num: true, filter: false, value: t => t.native_balance},
  {label: 'Montant ' + sym(MASTER), num: true, filter: 'range', value: t => t.amount_main}, {label: 'Solde total ' + sym(MASTER), num: true, filter: false, value: t => t.balance_main},
  ...(currency === MASTER ? [] : [{label: 'Solde total ' + sym(currency), num: true, filter: false, value: t => t.account_balance}]),
  {label: 'Description', filter: 'text', value: t => t.description}, ...(category ? [{label: 'Catégorie', filter: 'checks', value: t => t.subcategory}] : []),
  {label: '', sort: false, filter: false, clearButton: true, value: () => null},
];
/* Balance of each currency, with its value in the currency of the account */
function balancesPanel(balances, currency){
  if (!balances?.length) return '';
  const row = b => `<tr><td>${esc(b.currency)}</td><td class="n ${cls(b.balance)}">${num(b.balance, sym(b.currency))}</td><td class="n mut">${b.currency === currency ? '' : num(b.converted, sym(currency))}</td></tr>`;
  return `<table class="balances"><tr><th>Devise</th><th class="n">Solde</th><th class="n">En ${esc(sym(currency))}</th></tr>${balances.map(row).join('')}</table>`;
}
/* The balance of today in the head of the page: a multi-currency account shows it in its currency first, the others in the currency of the application */
function headBalance(a, last){
  const small = text => `<div class="mut d">${text}</div>`;
  if (a.mode === 'multi') {
    const main = a.currency === MASTER ? '' : small(num(last?.balance_main ?? 0));
    return `<div class="big">${num(last?.account_balance ?? 0, sym(a.currency))}</div>${main}`;
  }
  const native = a.currency === MASTER ? '' : small(num(last?.native_balance ?? 0, sym(a.currency)));
  return `<div class="big">${num(last?.balance_main ?? 0)}</div>${native}`;
}
/* The table of the transactions of an account: its columns, and how a line is drawn */
function txTable(a, tr, fixed){
  const duplicates = duplicateIds(tr);
  if (a.mode === 'multi') return {columns: multiColumns(a.currency, !fixed), row: t => multiRow(t, a, duplicates, !fixed)};
  const foreign = a.currency !== MASTER, hasFx = tr.some(t => t.fx_currency);
  return {columns: txColumns(foreign, sym(a.currency), hasFx, showsAmount(a), !fixed), row: t => txRow(t, foreign, a.id, hasFx, showsAmount(a), duplicates, !fixed)};
}
/* ------------------------------------------------------------ category typed in the table */
/* The category typed in the cell of a table (a transaction without one, or one to change): a list of the categories narrows as the text is typed */
let PICK = null;     // {rows, row, names}: the transactions shown, how one is drawn, and the categories
let PICKER = null;   // {input, matches, on}: the list being shown, and the position of the highlighted category (-1: none)
const categoryInput = t => '<input class="cat-inline" data-tid="' + Number(t.id) + '" value="' + esc(t.subcategory) + '" data-saved="' + esc(t.subcategory) + '" size="14" placeholder="catégorie…" aria-label="Catégorie" autocomplete="off" spellcheck="false"'
  + ' onfocus="pickerOpen(this)" onclick="pickerOpen(this)" oninput="pickerOpen(this)" onkeydown="pickerKey(event, this)" onblur="pickerLeave(this)">';
/* The categories a text may mean (whatever the case and the accents): those that start with it, then those that contain it */
function categoryMatches(text, names){
  const typed = tableFold(text.trim());
  const starts = names.filter(n => tableFold(n).startsWith(typed));
  return [...starts, ...names.filter(n => !starts.includes(n) && tableFold(n).includes(typed))];
}
/* The category meant by a text: the one it writes, else the only one it matches; null when there is none or several */
function resolveCategory(text, names){
  const typed = tableFold(text.trim());
  if (!typed) return null;
  const exact = names.find(n => n === text.trim()) ?? names.find(n => tableFold(n) === typed);
  if (exact) return exact;
  const matches = categoryMatches(text, names);
  return matches.length === 1 ? matches[0] : null;
}
const pickerOption = (name, k, on) => '<button type="button" tabindex="-1" class="cat-opt' + (on ? ' on' : '') + '" aria-current="' + on + '" onclick="pickerChoose(' + k + ')">' + esc(name) + '</button>';
/* The field still has the category of the transaction: nothing typed */
const pickerUnchanged = input => !!input.dataset.saved && input.value === input.dataset.saved;
function pickerOpen(input){
  // as long as nothing is typed over the current category, all of them are listed and it is selected, to be replaced
  const unchanged = pickerUnchanged(input);
  const matches = unchanged ? PICK.names : categoryMatches(input.value, PICK.names);
  const first = input.value.trim() && matches.length ? 0 : -1;
  PICKER = {input, matches, on: unchanged ? matches.indexOf(input.value) : first};
  if (unchanged) input.select?.();
  input.classList.toggle('invalid', false);
  pickerDraw();
}
function pickerDraw(){
  const pop = $('#cat-pop'), {matches, on} = PICKER;
  pop.innerHTML = matches.length ? matches.map((n, k) => pickerOption(n, k, k === on)).join('') : '<div class="mut">Aucune catégorie</div>';
  pop.hidden = false;
  pickerPlace();
  pop.querySelector?.('.on')?.scrollIntoView?.({block: 'nearest'});
}
/* Under the field, or above it when there is no room below */
function pickerPlace(){
  const box = PICKER?.input.getBoundingClientRect?.();
  if (!box) return;
  const pop = $('#cat-pop'), above = window.innerHeight - box.bottom < 270 && box.top > window.innerHeight - box.bottom;
  pop.style.left = Math.max(8, Math.min(box.left, window.innerWidth - 260)) + 'px';
  pop.style.top = above ? 'auto' : box.bottom + 2 + 'px';
  pop.style.bottom = above ? window.innerHeight - box.top + 2 + 'px' : 'auto';
}
function pickerClose(){
  PICKER = null;
  $('#cat-pop').hidden = true;
}
/* Moves the highlight in the list (opened again if it was closed), around its ends */
function pickerMove(input, step){
  if (!PICKER) pickerOpen(input);
  const n = PICKER.matches.length;
  if (n) PICKER.on = PICKER.on < 0 && step < 0 ? n - 1 : (PICKER.on + step + n) % n;
  pickerDraw();
}
/* Gives up what was typed */
function pickerReset(input){
  input.value = input.dataset.saved || '';
  input.classList.toggle('invalid', false);
  pickerClose();
}
/* Text typed in the field and not saved yet */
const pickerTyped = input => !!input.value.trim() && !pickerUnchanged(input);
/* Enter takes the highlighted category; so does Tab, which keeps its usual role while nothing is typed */
const pickerAccepts = (event, input) => event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey && pickerTyped(input));
function pickerKey(event, input){
  const step = {ArrowDown: 1, ArrowUp: -1}[event.key];
  if (step) {
    event.preventDefault();
    pickerMove(input, step);
  } else if (event.key === 'Escape') {
    pickerReset(input);
  } else if (pickerAccepts(event, input)) {
    event.preventDefault();
    const name = PICKER?.matches[PICKER.on];
    if (name) void saveCategory(input, name, true);
    else if (pickerTyped(input)) input.classList.toggle('invalid', true);
  }
}
/* Leaving the field: the category is saved when the text means one without doubt */
function pickerLeave(input){
  pickerClose();
  if (pickerUnchanged(input)) return;
  const name = resolveCategory(input.value, PICK.names);
  if (name) void saveCategory(input, name, false);
  else if (input.value.trim()) input.classList.toggle('invalid', true);
  else input.value = input.dataset.saved || '';   // emptied: a category is not removed here
}
const pickerChoose = k => saveCategory(PICKER.input, PICKER.matches[k], true);
/* Saves the category of the transaction of a field and redraws its line only (filters, sort and scroll stay);
   goOn: then go to the next transaction without a category (after the last one, back to the first that is left) */
async function saveCategory(input, name, goOn){
  if (input.dataset.saving) return;
  input.value = name;
  pickerClose();
  if (name === input.dataset.saved) {   // the category it already has: nothing to save
    if (goOn) focusNextCategory(input);
    return;
  }
  input.dataset.saving = '1';
  const pick = PICK, tid = Number(input.dataset.tid);
  try {
    await api('transaction/' + tid + '/category', 'POST', {subcategory: name});
  } catch (e) {
    delete input.dataset.saving;
    await errorDialog(e.message);
    return;
  }
  input.dataset.saved = name;
  const t = pick.rows.find(r => r.id === tid);
  t.subcategory = name;
  if (EDIT === tid) { EDIT_SUB = name; if ($('#f_sub')) $('#f_sub').value = name; }   // the transaction is also in the form
  tableAddValue(pick.rows, 'Catégorie', name);
  if (goOn) focusNextCategory(input);
  const line = $('#tx-' + tid);
  if (line) line.outerHTML = pick.row(t);
  pick.changed?.();
}
/* The field of the next line (after the last one, back to the first) */
function focusNextCategory(input){
  const fields = [...document.querySelectorAll('input.cat-inline')], at = fields.indexOf(input);
  [...fields.slice(at + 1), ...fields.slice(0, Math.max(at, 0))][0]?.focus();
}
window.addEventListener('scroll', pickerPlace, true);
window.addEventListener('hashchange', () => { if (PICKER) pickerClose(); });
/* Input fields of an entry, depending on the way the balance of the account is kept */
function modeFields(a, cur, lastQty = '', currencies = []){
  if (a.mode === 'multi') {
    const options = currencies.map(c => `<option>${esc(c)}</option>`).join('');
    return `<label>Montant<input id="f_amt" size="12"></label><label>Devise<input id="f_cur" list="f_curs" size="5" maxlength="3" value="${esc(a.currency)}" data-own="${esc(a.currency)}"><datalist id="f_curs">${options}</datalist></label>`;
  }
  if (a.mode === 'snapshot') return `<label>Solde (${cur})<input id="f_bal" size="12"></label>`;
  // shares: only the price is needed; the number of shares is the one of the previous entry, unless changed
  if (a.mode === 'shares') return `<label>Nb de titres<input id="f_qty" size="10" value="${esc(lastQty)}" title="Par défaut : le nombre de titres de l'écriture précédente"></label><label>Prix unitaire *<input id="f_px" size="10" required></label>`;
  // one amount, in the currency of the account (its conversion to the currency of the application is computed by the server)
  return `<label>Montant (${cur})<input id="f_amt" size="12"></label>`;
}
let EDIT = null, EDIT_FX = {}, EDIT_SUB = null, LAST_QTY = '', ENTRY_MODE = null, TX_COUNT = 0;   // EDIT_FX: the original amount of the transaction being edited (entered before, or by an import), kept as it is
async function account(id, msg = '', focus = null){
  FOCUS = focus;
  const [info, tr, m] = await Promise.all([api('account/' + enc(id)), api('account/' + enc(id) + '/transactions'), meta()]);
  if (focus && !tr.some(t => t.id === focus)) msg = 'Écriture introuvable (supprimée ?)';
  const a = info.account, cur = esc(sym(a.currency));
  const hasDep = !['Courant', 'Autres', null].includes(a.type);
  const bank = a.bank || '';
  const categoryOptions = chosen => '<option value=""></option>' + m.categories.toSorted((a, b) => tableCompare(a.subcategory, b.subcategory)).map(c => `<option${c.subcategory === chosen ? ' selected' : ''}>${esc(c.subcategory)}</option>`).join('');
  const fixed = a.default_category || '';   // a default category: all the transactions are in it, the column and the field of the form are not needed
  const categoryField = fixed ? '' : `<label>Catégorie<select id="f_sub">${categoryOptions('')}</select></label>`;
  ENTRY_MODE = a.mode;
  TX_COUNT = tr.length;
  LAST_QTY = tr.find(t => t.qty != null)?.qty ?? '';   // the transactions are the latest first
  const currencies = [...new Set([a.currency, ...tr.map(t => t.currency), ...(m.currencies ?? [])].filter(Boolean))];
  const fields = modeFields(a, cur, LAST_QTY, currencies);
  const autoText = isAutoEntry(a) ? ' placeholder="automatique" title="Vide : \u00ab Solde au \u2026 \u00bb (ou \u00ab Delta \u2026 \u00bb pour des titres) est écrit automatiquement ; la catégorie vide devient Epargne"' : '';
  const bankOptions = (info.import_formats ?? []).map(b => `<option ${b === bank ? 'selected' : ''}>${b}</option>`).join('');
  // the format of the file follows the bank of the account; the selector is only for a bank whose export we cannot read
  const formatSelect = info.import_format || !bankOptions ? '' : `<select id="imp_bank" title="Format du fichier">${bankOptions}</select>`;
  const latestButton = info.latest_export ? `<button title="Importe le dernier fichier exporté du site de la banque, trouvé dans le dossier Téléchargements" onclick="importLatest('${jsq(a.id)}')">Importer le dernier export</button>` : '';
  const importer = ['flow', 'multi', 'static'].includes(a.mode)  // only the accounts that take amounts can import them
    ? `<label class="inline">Importer ${formatSelect}<input type="file" id="imp_file" accept=".csv,.xlsx,.txt" onchange="importPreview('${jsq(a.id)}')"></label>${latestButton}` : '';
  const last = tr.find(t => t.date <= new Date().toISOString().slice(0, 10));   // the transactions are the latest first: the balance of today is the one of the first that is not in the future
  const {columns, row: drawRow} = txTable(a, tr, fixed);
  const names = [...new Set([...m.categories.map(c => c.subcategory), ...tr.map(t => t.subcategory)].filter(Boolean))].toSorted(tableCompare);
  PICK = {rows: tr, row: drawRow, names};
  pickerClose();
  $('#main').innerHTML = `<div class="account-head"><h2><span class="d">${esc(a.id)}</span> <span class="mut d" style="font-size:13px">${esc(a.type)} · ${esc(bank)} · ${esc(a.currency)} · ${esc(a.status)}${a.availability ? " · dispo " + esc(a.availability) : ""}</span></h2>
  <div class="account-balance"><div class="mut">Solde</div>${headBalance(a, last)}</div></div>
  ${a.mode === 'multi' ? balancesPanel(info.balances, a.currency) : ''}
  <div class="row">${focus ? '<button onclick="location.hash=\'#/search\'">← Retour à la recherche</button>' : '<button onclick="location.hash=\'#/\'">← Retour</button>'}
  <label>Catégorie par défaut<select id="a_defcat" onchange="setDefaultCategory('${jsq(a.id)}')">${categoryOptions(fixed)}</select></label>
  ${tickerControls(a)}
  <button onclick="${a.status === 'Open' ? 'askCloseAccount' : 'reopenAccount'}('${jsq(a.id)}')">${a.status === 'Open' ? 'Clôturer' : 'Rouvrir'} le compte</button>
  <a href="/api/account/${enc(a.id)}/export.csv"><button>Exporter CSV</button></a>
  <button class="danger" onclick="askDeleteAccount('${jsq(a.id)}')">Supprimer le compte</button>
  ${importer}</div>
  <div id="imp"></div><div class="ok">${esc(msg)}</div>
  <div class="card"><b id="form_title">Nouvelle écriture</b><div class="row"><label>Date<input type="date" id="f_date" value="${new Date().toISOString().slice(0, 10)}"></label>${fields}
  <label>Description<input id="f_desc" size="34"${autoText}></label>${categoryField}
  ${a.in_budget ? '<label>Lissage (mois)<input id="f_bud" size="4" placeholder="vide"></label>' : ''}
  <button class="primary" onclick="saveTx('${jsq(a.id)}')">Enregistrer</button><button onclick="resetForm()">Annuler</button></div><div id="form_err" class="err"></div></div>
  <div class="account-grid ${hasDep ? '' : 'solo'}"><div class="g-tx">${dataTable(columns, tr, drawRow, {noun: 'écritures'})}</div>
  ${hasDep ? yieldsPanel(info) + depositsPanel(info, a, cur) : ''}</div>`;
  EDIT = null;
  $('#f_px')?.focus?.();   // shares: the price is what is typed
  $('#tx-' + focus)?.scrollIntoView?.({block: 'center'});
}
/* The life insurances (a balance) and the share accounts (a price): the category and the description of an entry are completed by the server */
const isAutoEntry = a => (['Assurance Vie', 'PER', 'PEE', 'PEA'].includes(a.type) && a.mode === 'snapshot') || (a.type === 'Actions' && a.mode === 'shares');
function resetForm(){
  EDIT = null; $('#form_title').textContent = 'Nouvelle écriture';
  ['f_amt', 'f_bal', 'f_px', 'f_desc', 'f_bud'].forEach(i => { if ($('#' + i)) $('#' + i).value = ''; });
  if ($('#f_qty')) $('#f_qty').value = LAST_QTY;
  if ($('#f_cur')) $('#f_cur').value = $('#f_cur').dataset.own;
}
function editTx(t){
  EDIT = t.id; EDIT_FX = {fx_currency: t.fx_currency, fx_amount: t.fx_amount}; EDIT_SUB = t.subcategory; $('#form_title').textContent = 'Modifier l\'écriture #' + t.id;
  $('#f_date').value = t.date; $('#f_desc').value = t.description || '';
  if ($('#f_sub')) $('#f_sub').value = t.subcategory || '';
  if ($('#f_amt')) $('#f_amt').value = t.native_amount ?? '';  // a converted amount is recomputed, not entered
  if ($('#f_bal')) $('#f_bal').value = t.native_balance ?? '';
  if ($('#f_qty')) { $('#f_qty').value = t.qty ?? ''; $('#f_px').value = t.price ?? ''; }
  if ($('#f_bud')) $('#f_bud').value = t.in_budget ?? '';
  if ($('#f_cur')) $('#f_cur').value = t.currency ?? '';
  window.scrollTo({top: 0, behavior: 'smooth'});
}
async function saveTx(id){
  const g = i => $('#' + i) ? $('#' + i).value : null;
  const kept = EDIT ? EDIT_SUB : null;   // without the field (default category of the account), the own category of the transaction is kept
  const subcategory = $('#f_sub') ? g('f_sub') : kept;
  const body = {date: g('f_date'), description: g('f_desc'), subcategory, native_amount: g('f_amt'), native_balance: g('f_bal'), qty: g('f_qty'), price: g('f_px'), in_budget: g('f_bud'), fx_currency: EDIT ? EDIT_FX.fx_currency : null, fx_amount: EDIT ? EDIT_FX.fx_amount : null, currency: g('f_cur')};   // the original amount of an existing transaction is kept
  try {
    if (!body.date) throw new Error('Date requise');
    if (ENTRY_MODE === 'shares' && !(body.price ?? '').trim()) throw new Error('Prix unitaire requis');   // a share account: the price is the only thing needed
    if (EDIT) await api('transaction/' + EDIT, 'PUT', body); else await api('account/' + enc(id) + '/transactions', 'POST', body);
    await account(id, 'Écriture enregistrée');
  } catch (e) { $('#form_err').textContent = e.message; }
}
async function delTx(tid, id){
  const ok = await confirmDialog({title: "Supprimer l'écriture ?", message: 'Cette écriture sera définitivement supprimée et les soldes du compte seront recalculés.', confirmLabel: 'Supprimer'});
  if (ok) { await api('transaction/' + tid, 'DELETE'); await account(id, 'Écriture supprimée'); }
}
/* Share accounts: the ticker the prices are retrieved with (every week, automatically), and a button to do it now */
function tickerControls(a){
  if (a.mode !== 'shares') return '';
  const field = `<label title="Les cours sont récupérés sur Internet chaque samedi, sans intervention">Symbole boursier<input id="a_ticker" size="8" value="${esc(a.ticker || '')}" placeholder="ex. HPE" onchange="setTicker('${jsq(a.id)}')"></label>`;
  const refresh = `<button title="Récupère maintenant les cours qui manquent" onclick="refreshPrices('${jsq(a.id)}')">Actualiser les cours</button>`;
  return a.ticker ? field + refresh : field;
}
async function setTicker(id){ await api('account/' + enc(id), 'PUT', {ticker: $('#a_ticker').value}); await account(id); }
async function refreshPrices(id){
  try { const r = await api('account/' + enc(id) + '/prices', 'POST', {}); await account(id, r.added ? `${r.added} cours ajoutés` : 'Cours à jour'); }
  catch (e) { await account(id, ''); $('#form_err').textContent = e.message; }
}
async function setDefaultCategory(id){ await api('account/' + enc(id), 'PUT', {default_category: $('#a_defcat').value}); await account(id); }
async function setStatus(id, status){ await api('account/' + enc(id), 'PUT', {status}); await account(id); }
const reopenAccount = id => setStatus(id, 'Open');
/* Closing an account: only when its balance is zero, and after typing its name */
const CLOSE_REFUSED = 'Clôture impossible';
const CLOSE_MESSAGE = "Le compte ne sera plus affiché dans la vue d'ensemble (sauf si « Montrer les comptes fermés » est coché). Pour confirmer, saisissez son nom :";
async function askCloseAccount(id){
  const a = (await api('accounts')).find(x => x.id === id);   // fresh balance
  if (a && (cents(a.balance_main) !== 0 || cents(a.balance_native) !== 0)) {
    const balance = num(a.currency === MASTER ? a.balance_main : a.balance_native, sym(a.currency));
    return errorDialog("Ce compte ne peut pas être clôturé : son solde n'est pas nul (" + balance + ').', CLOSE_REFUSED);
  }
  const ok = await confirmDialog({title: 'Clôturer le compte ?', message: CLOSE_MESSAGE, strong: id, require: id, inputLabel: 'Nom du compte', confirmLabel: 'Clôturer le compte'});
  if (!ok) return;
  try { await setStatus(id, 'Closed'); } catch (e) { await errorDialog(e.message, CLOSE_REFUSED); }   // the server checks the balance too
}
/* Deleting an account: two confirmations, and the CSV export of its transactions in between, which the server requires and which can restore it.
   The second confirmation asks for the name of the account. */
async function askDeleteAccount(id){
  const first = await confirmDialog({title: 'Supprimer le compte ?', strong: id, confirmLabel: 'Exporter et continuer',
    message: `Le compte, ses ${TX_COUNT} écritures, ses versements et ses rendements seront définitivement supprimés. Pour pouvoir le restaurer, ses écritures vont d'abord être exportées en CSV (téléchargement).`});
  if (!first) return;
  location.assign('/api/account/' + enc(id) + '/export.csv');   // the server notes the export: without it, the deletion is refused
  const second = await confirmDialog({title: 'Dernière confirmation', strong: id, require: id, inputLabel: 'Nom du compte', confirmLabel: 'Supprimer définitivement',
    message: "Le fichier CSV du compte vient d'être téléchargé : conservez-le, c'est le seul moyen de restaurer le compte. Pour supprimer définitivement le compte, saisissez son nom :"});
  if (!second) return;
  try {
    await api('account/' + enc(id), 'DELETE');
    META = null;
    location.hash = '#/';
  } catch (e) { await errorDialog(e.message, 'Suppression impossible'); }
}
async function addDep(id){ try { await api('account/' + enc(id) + '/deposits', 'POST', {date: $('#d_date').value, amount: $('#d_amt').value}); await account(id, 'Versement ajouté'); } catch (e) { await errorDialog(e.message); } }
async function delDep(did, id){
  const ok = await confirmDialog({title: 'Supprimer le versement ?', message: 'Ce versement sera définitivement supprimé.', confirmLabel: 'Supprimer'});
  if (ok) { await api('deposit/' + did, 'DELETE'); await account(id); }
}

/* ------------------------------------------------------------------ search */
const SEARCH_CRITERIA = ['text', 'account', 'category', 'subcategory', 'date_from', 'date_to', 'amount_min', 'amount_max'];
let SEARCH = {};  // criteria of the last search: kept to find them again when coming back from an account
const searchColumns = (foreign, hasFx) => [
  {label: 'Date', value: t => t.date}, {label: 'Compte', value: t => t.account}, {label: 'Montant ' + sym(MASTER), num: true, value: t => t.amount_main},
  ...(foreign ? [{label: 'Montant du compte', num: true, value: t => t.currency === MASTER ? null : t.native_amount}] : []),
  ...(hasFx ? [{label: "Montant d'origine", num: true, value: t => t.fx_amount}, {label: "Devise d'origine", value: t => t.fx_currency}] : []),
  {label: 'Description', value: t => t.description}, {label: 'Catégorie générale', value: t => t.category}, {label: 'Catégorie', value: t => t.subcategory},
  {label: '', sort: false, filter: false, value: () => null},
];
const searchLink = t => `#/account/${enc(t.account)}/tx/${Number(t.id)}`;  // the transaction in the list of its account
function searchRow(foreign, hasFx){
  return t => {
    const inAccount = t.currency === MASTER ? '' : num(t.native_amount, sym(t.currency));
    const own = foreign ? `<td class="n mut">${inAccount}</td>` : '';
    const origin = hasFx ? `<td class="n mut">${num(t.fx_amount, '')}</td><td>${esc(t.fx_currency)}</td>` : '';
    return `<tr class="click" onclick="location.hash='${searchLink(t)}'"><td class="nw">${esc(t.date)}</td><td>${esc(t.account)}</td><td class="n ${cls(t.amount_main)}">${num(t.amount_main)}</td>${own}${origin}`
      + `<td>${esc(t.description)}</td><td>${esc(t.category)}</td><td>${esc(t.subcategory)}</td><td><a href="${searchLink(t)}">voir</a></td></tr>`;
  };
}
const searchOptions = (values, current) => '<option value="">(tous)</option>' + values.map(v => `<option${v === current ? ' selected' : ''}>${esc(v)}</option>`).join('');
async function searchPage(){
  const [m, accounts] = await Promise.all([meta(), api('accounts')]);
  const categories = [...new Set(m.categories.map(c => c.category).filter(Boolean))].toSorted(tableCompare), c = SEARCH;
  const field = (id, label, extra = '') => `<label>${label}<input id="s_${id}" value="${esc(c[id] ?? '')}" ${extra}></label>`;
  const select = (id, label, values) => `<label>${label}<select id="s_${id}">${searchOptions(values, c[id])}</select></label>`;
  $('#main').innerHTML = `<h2>Recherche d'écritures</h2>
  <form class="card" onsubmit="searchRun(); return false"><div class="row">${field('text', 'Texte', 'size="26" placeholder="description ou catégorie"')}
  ${select('account', 'Compte', accounts.map(a => a.id))}${select('category', 'Catégorie générale', categories)}${select('subcategory', 'Catégorie', m.categories.map(x => x.subcategory).toSorted(tableCompare))}</div>
  <div class="row">${field('date_from', 'Date du', 'type="date"')}${field('date_to', 'au', 'type="date"')}${field('amount_min', 'Montant de', 'size="9" inputmode="decimal"')}${field('amount_max', 'à', 'size="9" inputmode="decimal"')}
  <button class="primary" type="submit">Rechercher</button><button type="button" onclick="searchClear()">Effacer</button></div>
  <div class="mut" style="font-size:12px">Tous les critères renseignés doivent être satisfaits. Le texte cherche chaque mot (sans tenir compte des accents ni des majuscules). Le montant est en valeur absolue : en ${esc(MASTER)}, dans la devise du compte ou dans la devise d'origine.</div>
  <div id="s_err" class="err"></div></form><div id="s_res"></div>`;
  if (SEARCH_CRITERIA.some(k => c[k])) await searchRun();
}
function searchClear(){ SEARCH = {}; void searchPage(); }
async function searchRun(){
  SEARCH = Object.fromEntries(SEARCH_CRITERIA.map(k => [k, $('#s_' + k).value.trim()]));
  $('#s_err').textContent = '';
  try {
    const query = SEARCH_CRITERIA.filter(k => SEARCH[k]).map(k => k + '=' + enc(SEARCH[k])).join('&');
    const r = await api('search?' + query);
    const foreign = r.rows.some(t => t.currency !== MASTER), hasFx = r.rows.some(t => t.fx_currency);
    const more = r.truncated ? `<div class="mut">${Number(r.total)} écritures correspondent : les ${Number(r.rows.length)} plus récentes sont affichées, affinez la recherche.</div>` : '';
    $('#s_res').innerHTML = r.rows.length ? more + dataTable(searchColumns(foreign, hasFx), r.rows, searchRow(foreign, hasFx), {noun: 'écritures'}) : '<div class="mut">Aucune écriture trouvée</div>';
  } catch (e) { $('#s_err').textContent = e.message; }
}

/* import */
let IMPORT = null;
function b64(buf){
  let s = '';
  const b = new Uint8Array(buf);
  for (let i = 0; i < b.length; i += 0x8000) {
    s += String.fromCodePoint.apply(null, b.subarray(i, i + 0x8000));   // by chunks: too many arguments otherwise
  }
  return btoa(s);
}
async function importPreview(id){
  const f = $('#imp_file').files[0]; if (!f) return;
  await importShow(id, {filename: f.name, data: b64(await f.arrayBuffer()), bank: $('#imp_bank')?.value});   // no selector: the server uses the format of the bank of the account
}
/* The file exported from the web site of the bank: the server finds the newest one in the downloads folder */
function importLatest(id){ return importShow(id, {latest: true}); }
async function importShow(id, request){
  IMPORT = request;
  try {
    const r = await api('account/' + enc(id) + '/import', 'POST', IMPORT);
    if (IMPORT.latest) IMPORT = {latest: true, name: r.filename};   // what is imported is the file that was shown
    const previewAmount = p => num(p.amount, p.currency ? sym(p.currency) : sym(MASTER));   // multi-currency accounts: each line has its currency
    const previewRow = p => `<tr><td>${p.date}</td><td class="n ${cls(p.amount)}">${previewAmount(p)}</td><td>${esc(p.description)}</td></tr>`;
    const preview = r.new.slice(0, 200).map(previewRow).join('');
    const list = r.new.length ? `<div class="scroll" style="max-height:240px;overflow-y:auto"><table>${preview}</table></div>
    <button class="primary" onclick="importCommit('${jsq(id)}')">Importer ${r.new.length} écritures</button>` : '';
    $('#imp').innerHTML = `<div class="card"><b>Import de ${esc(r.filename)}</b> : ${r.new.length} nouvelle(s) écriture(s), ${r.duplicates} doublon(s) ignoré(s).
    ${list}<button onclick="$('#imp').innerHTML=''">Fermer</button></div>`;
  } catch (e) { $('#imp').innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}
async function importCommit(id){ const r = await api('account/' + enc(id) + '/import', 'POST', {...IMPORT, commit: true}); await account(id, `${r.new.length} écritures importées`); }

/* ------------------------------------------------------------------ admin */
const FX_REFRESH_HELP = "Un taux par semaine (taux de référence de la BCE, via frankfurter.dev), depuis la plus ancienne donnée de chaque devise. Les semaines qui ont déjà un taux ne sont pas modifiées. Mise à jour automatique au démarrage de l'application si Internet est disponible ; les soldes sont alors recalculés.";
async function admin(msg = ''){
  const m = await meta(), f = m.number_format ?? NUMBER_FORMAT;
  $('#main').innerHTML = `<h2>Administration</h2><div class="ok">${esc(msg)}</div>
  <div class="card"><b>Nouveau compte</b><div class="row">
  <label>Nom<input id="n_id" size="22"></label><label>N° de compte<input id="n_nbr" size="16"></label>
  <label>Banque<input id="n_bank" list="banks" size="14"><datalist id="banks">${m.banks.map(b => `<option>${esc(b)}</option>`).join('')}</datalist></label>
  <label>Type<select id="n_type">${m.types.map(t => `<option>${esc(t.name)}</option>`).join('')}</select></label>
  <label>Devise<select id="n_cur">${m.currencies.map(c => `<option>${c}</option>`).join('')}</select></label>
  <label>Dispo (année)<input id="n_av" size="5" value="0"></label><label>Fiscalité<input id="n_tax" size="5" value="0"></label>
  <label style="flex-direction:row;align-items:center"><input type="checkbox" id="n_bud"> en budget</label>
  <label class="inline" title="Les écritures peuvent être dans plusieurs devises, avec un solde par devise ; la devise choisie est celle du solde total"><input type="checkbox" id="n_multi"> multi-devises</label>
  <button class="primary" onclick="createAcc()">Créer</button></div><div id="n_err" class="err"></div>
  <div class="mut" style="font-size:12px">Compte de type « Courant » : saisie des montants (solde cumulé). Autres types : saisie du solde (le montant est la différence). Pour des titres cotés, créez le compte puis choisissez le mode « shares » dans la base si besoin. Compte « multi-devises » : saisie des montants, chacun dans sa devise ; la devise du compte est celle de son solde total.</div></div>
  <div class="admin-pair">
  <div class="card"><b>Devise principale</b> <span class="mut">(totaux, soldes et rendements de tous les comptes)</span><div class="row">
  <label>Devise<select id="m_cur">${[...new Set(m.currencies)].map(c => `<option ${c === m.master_currency ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></label>
  <button onclick="setMaster()">Appliquer</button></div><div id="m_err" class="err"></div></div>
  <div class="card"><b>Taux de change</b> <span class="mut">(unités de devise pour 1 € ; l'euro sert de pivot)</span><div class="row">
  <label>Devise<select id="x_cur" onchange="fxList()">${m.currencies.filter(c => c !== 'EUR').map(c => `<option>${c}</option>`).join('')}</select></label>
  <label>Date<input type="date" id="x_date" value="${new Date().toISOString().slice(0, 10)}"></label><label>Taux<input id="x_rate" size="8"></label><button onclick="addFx()">Ajouter</button>
  <span class="vsep"></span><button onclick="refreshRates()" title="${esc(FX_REFRESH_HELP)}">Mettre à jour depuis Internet</button><span id="fx_status" class="mut"></span></div>
  <details class="fx-details"><summary>Taux enregistrés</summary><div id="fxl"></div></details></div>
  </div>
  <div class="card"><b>Format des nombres</b> <span class="mut">(tous les montants et pourcentages de l'application)</span><div class="row">
  <label>Séparateur décimal<select id="nf_dec" onchange="numberFormatPreview()"><option value="."${f.decimal === '.' ? ' selected' : ''}>point ( . )</option><option value=","${f.decimal === ',' ? ' selected' : ''}>virgule ( , )</option></select></label>
  <label>Séparateur des milliers<input id="nf_th" size="3" value="${esc(f.thousands)}" placeholder="aucun" autocomplete="off" oninput="numberFormatPreview()"></label>
  <span class="mut">Aperçu : <b class="d" id="nf_preview"></b></span><button onclick="setNumberFormatting()">Appliquer</button></div><div id="nf_err" class="err"></div>
  <div class="mut" style="font-size:12px">Séparateur des milliers : laisser vide pour aucun, ou saisir un seul caractère (espace, apostrophe, point, virgule…), différent du séparateur décimal.</div></div>
  <div class="card"><b>Catégories</b> <span class="mut">(catégorie générale de chaque catégorie)</span> <button onclick="addCategory()">Ajouter une catégorie</button><div id="cat_err" class="err"></div><div id="catmap"></div>
  <div class="mut" style="font-size:12px">Une catégorie générale vide : la catégorie n'a pas de catégorie générale (« (sans catégorie) » dans les dépenses). La modification est enregistrée en quittant le champ.</div></div>`;
  numberFormatPreview();
  await Promise.all([fxList(), categoryMapping()]);
}
/* the table of the general category of every category */
let CATEGORIES = [];   // the categories of the administration table: {subcategory, category, used}
async function categoryMapping(){
  const rows = CATEGORIES = (await api('categories')).toSorted((a, b) => tableCompare(a.subcategory, b.subcategory)), generals = [...new Set(rows.map(r => r.category).filter(Boolean))].toSorted(tableCompare);
  const remove = r => iconButton('trash', 'Supprimer la catégorie', 'removeCategory(this.dataset.sub)', 'data-sub="' + esc(r.subcategory) + '"');
  const line = r => `<tr><td>${esc(r.subcategory)}</td><td><input class="cat-general" list="generals" size="24" value="${esc(r.category ?? '')}" data-sub="${esc(r.subcategory)}" aria-label="Catégorie générale de ${esc(r.subcategory)}" onchange="saveGeneralCategory(this)"></td><td class="s actions">${remove(r)}</td></tr>`;
  const options = generals.map(g => '<option>' + esc(g) + '</option>').join('');
  $('#catmap').innerHTML = `<datalist id="generals">${options}</datalist>
    <table><tr><th>Catégorie</th><th>Catégorie générale</th><th></th></tr>${rows.map(line).join('')}</table>`;
}
const NO_CATEGORY = '(sans catégorie)';
/* Removes a category; the transactions in it (and the accounts that have it as default category) go to a replacement category asked to the user */
async function removeCategory(name){
  const row = CATEGORIES.find(c => c.subcategory === name), body = {subcategory: name};
  if (row?.used) {
    const others = CATEGORIES.map(c => c.subcategory).filter(c => c !== name).toSorted(tableCompare);
    const options = [...others.map(c => ({value: c, label: c})), {value: '', label: NO_CATEGORY}];
    const answer = await formDialog({title: 'Supprimer la catégorie ?', tone: 'danger', confirmLabel: 'Supprimer',
      message: `« ${name} » est utilisée (${row.used}). Choisissez la catégorie qui la remplace :`, fields: [{name: 'replacement', label: 'Catégorie de remplacement', options}]});
    if (!answer) return;
    body.replacement = answer.replacement;
  }
  try {
    await api('categories/delete', 'POST', body);
    META = null;
    $('#cat_err').textContent = '';
    await categoryMapping();
  } catch (e) { $('#cat_err').textContent = e.message; }
}
/* Adds a category, with the general category it belongs to (asked at the same time) */
async function addCategory(){
  const generals = [...new Set(CATEGORIES.map(r => r.category).filter(Boolean))].toSorted(tableCompare);
  const answer = await formDialog({title: 'Nouvelle catégorie', message: 'Saisissez la catégorie et la catégorie générale à laquelle elle appartient.', confirmLabel: 'Ajouter',
    fields: [{name: 'name', label: 'Catégorie', required: true}, {name: 'general', label: 'Catégorie générale', list: generals, required: true}]});
  if (!answer) return;
  if (CATEGORIES.some(c => c.subcategory.toLowerCase() === answer.name.toLowerCase())) return errorDialog('La catégorie « ' + answer.name + ' » existe déjà.');
  try {
    await api('categories', 'POST', {subcategory: answer.name, category: answer.general});
    META = null;
    $('#cat_err').textContent = '';
    await categoryMapping();
  } catch (e) { $('#cat_err').textContent = e.message; }
}
async function saveGeneralCategory(input){
  try {
    await api('categories', 'POST', {subcategory: input.dataset.sub, category: input.value});
    META = null;
    $('#cat_err').textContent = '';
    await categoryMapping();
  } catch (e) { $('#cat_err').textContent = e.message; }
}
async function setMaster(){
  try {
    await api('master_currency', 'POST', {currency: $('#m_cur').value});
    META = null;
    await admin('Devise principale modifiée : tous les montants ont été recalculés');
  } catch (e) { $('#m_err').textContent = e.message; }
}
const NUMBER_SAMPLE = -1234567.891;   // shown with the chosen separators, to see the result before applying them
function numberFormatPreview(){
  const format = {decimal: $('#nf_dec').value, thousands: $('#nf_th').value};
  $('#nf_preview').textContent = formatNumber(NUMBER_SAMPLE, 2, 2, format) + ' ' + sym(MASTER);
}
async function setNumberFormatting(){
  try {
    await api('number_format', 'POST', {decimal: $('#nf_dec').value, thousands: $('#nf_th').value});
    META = null;
    await admin('Format des nombres modifié');
  } catch (e) { $('#nf_err').textContent = e.message; }
}
async function refreshRates(){
  $('#fx_status').textContent = 'Mise à jour en cours…';
  try {
    const r = await api('fx/refresh', 'POST', {});
    META = null;
    await admin(r.message);
  } catch (e) { $('#fx_status').textContent = e.message; }
}
async function fxList(){
  const cur = $('#x_cur').value, rows = await api('fx?currency=' + cur);
  const fxRow = r => `<tr><td>${r.date}</td><td class="n">${formatNumber(r.rate, 4)}</td></tr>`;
  $('#fxl').innerHTML = '<table>' + rows.slice(0, 12).map(fxRow).join('') + '</table>';
}
async function addFx(){ try { await api('fx', 'POST', {currency: $('#x_cur').value, date: $('#x_date').value, rate: $('#x_rate').value.replace(',', '.')}); await fxList(); } catch (e) { await errorDialog(e.message); } }
async function createAcc(){
  const v = i => $('#' + i).value;
  try {
    if (!v('n_id').trim()) throw new Error('Nom requis');
    await api('accounts', 'POST', {id: v('n_id').trim(), number: v('n_nbr'), bank: v('n_bank'), type: v('n_type'), currency: v('n_cur'), availability: v('n_av'), tax: v('n_tax'), in_budget: $('#n_bud').checked, multi: $('#n_multi').checked});
    location.hash = '#/account/' + enc(v('n_id').trim());
  } catch (e) { $('#n_err').textContent = e.message.includes('UNIQUE') ? 'Ce compte existe déjà' : e.message; }
}
window.addEventListener('DOMContentLoaded', route);   // first page, once the document is there
