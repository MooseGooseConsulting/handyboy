/**
 * Bundled AliExpress raw capture. The body of an async function: `args` and `nb`
 * come from the runner wrapper.
 *
 * AliExpress renders search results from JSON it embeds in the page
 * (`window._dida_config_._init_data_`), 60 items a page, so one same-origin GET per
 * page returns every listing without scrolling. Checked live 2026-11-30: the items
 * sit at `data.root.fields.mods.itemList.content`. Each row keeps that item object
 * verbatim as `raw`; the named fields are a first read of it. There is no store or
 * seller name in the search data.
 *
 * With no `args.queries` it captures the search already open in the tab.
 *
 * `String.raw` so the regexes inside read as written instead of double-escaped.
 */
export const ALIEXPRESS_CAPTURE_CODE = String.raw`
const opts = args || {};
const PER_PAGE = 60;
const pages = opts.preview ? 1 : (typeof opts.pages === 'number' ? opts.pages : 4);
const delayMs = typeof opts.delayMs === 'number' ? opts.delayMs : 800;
const capturedAt = new Date().toISOString();
const CHALLENGE = /punish|x5sec|_____tmd_____|slide to verify|captcha/i;

function get(o, path) {
  let cur = o;
  for (const k of path) {
    if (cur == null || typeof cur !== 'object') return null;
    cur = cur[k];
  }
  return cur == null ? null : cur;
}

// Index of the brace closing the one at start, skipping braces inside strings.
function closingBrace(text, start) {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

// The page assigns a JS object, { data: {...} }, whose inner value is JSON.
// The name also appears in the page's own code, so anchor on the assignment.
function initData(html) {
  const m = html.match(/_init_data_\s*=\s*\{\s*data\s*:\s*\{/);
  if (!m) return null;
  const start = m.index + m[0].length - 1;
  const end = closingBrace(html, start);
  if (end < 0) return null;
  try { return JSON.parse(html.slice(start, end + 1)); } catch (e) { return null; }
}

// Known path first; if AliExpress moves it, the first array of objects with a
// productId anywhere in the data.
function itemsOf(data) {
  const known = get(data, ['data', 'root', 'fields', 'mods', 'itemList', 'content']);
  if (Array.isArray(known)) return known;
  let found = null;
  (function walk(o) {
    if (found || !o || typeof o !== 'object') return;
    if (Array.isArray(o)) {
      if (o.length && o[0] && typeof o[0] === 'object' && 'productId' in o[0]) { found = o; return; }
      for (const v of o) walk(v);
      return;
    }
    for (const k of Object.keys(o)) walk(o[k]);
  })(data);
  return found || [];
}

function shipFrom(item) {
  const cdi = get(item, ['trace', 'pdpParams', 'pdp_cdi']);
  if (typeof cdi !== 'string') return null;
  try { return JSON.parse(decodeURIComponent(cdi)).shipFrom || null; } catch (e) { return null; }
}

function rowOf(item, ctx, position) {
  const id = item.productId != null ? String(item.productId) : null;
  const img = get(item, ['image', 'imgUrl']);
  return {
    site: 'aliexpress',
    query: ctx.query,
    search_url: ctx.url,
    page: ctx.page,
    position: position,
    captured_at: capturedAt,
    item_id: id,
    url: id ? 'https://www.aliexpress.com/item/' + id + '.html' : null,
    title: get(item, ['title', 'displayTitle']) || get(item, ['title', 'seoTitle']),
    price_text: get(item, ['prices', 'salePrice', 'formattedPrice']),
    original_price_text: get(item, ['prices', 'originalPrice', 'formattedPrice']),
    currency: get(item, ['prices', 'salePrice', 'currencyCode']),
    tax_rate_text: get(item, ['prices', 'taxRate']),
    sold_text: get(item, ['trade', 'tradeDesc']),
    rating: get(item, ['evaluation', 'starRating']),
    ship_from: shipFrom(item),
    selling_points: (Array.isArray(item.sellingPoints) ? item.sellingPoints : [])
      .map(function (sp) { return get(sp, ['tagContent', 'tagText']); })
      .filter(Boolean),
    listed_at: item.lunchTime || null,
    image_url: typeof img === 'string' ? (img.indexOf('//') === 0 ? 'https:' + img : img) : null,
    raw: item,
  };
}

function parsePage(html, ctx) {
  const data = initData(html);
  if (!data) return { rows: [], parsed: false };
  const items = itemsOf(data);
  return { rows: items.map(function (it, i) { return rowOf(it, ctx, i + 1); }), parsed: true };
}

if (typeof opts.html === 'string') {
  const got = parsePage(opts.html, { query: null, url: null, page: 1 });
  return { summary: [], meta: { script: 'aliexpress-capture', mode: 'html', parsed: got.parsed, row_count: got.rows.length }, log: [], rows: got.rows };
}

function searches() {
  const extra = opts.urlParams && typeof opts.urlParams === 'object' ? opts.urlParams : {};
  const list = [];
  if (Array.isArray(opts.queries) && opts.queries.length) {
    for (const q of opts.queries) {
      const slug = String(q).trim().split(/\s+/).map(encodeURIComponent).join('-');
      list.push({ query: String(q), path: '/w/wholesale-' + slug + '.html', params: new URLSearchParams() });
    }
  } else if (/^\/w\/wholesale-/.test(location.pathname)) {
    const params = new URLSearchParams(location.search);
    const q = decodeURIComponent(location.pathname.replace(/^\/w\/wholesale-/, '').replace(/\.html$/, '')).replace(/-/g, ' ');
    list.push({ query: params.get('SearchText') || q, path: location.pathname, params: params });
  }
  for (const s of list) {
    s.params.delete('page');
    for (const k of Object.keys(extra)) {
      if (extra[k] === null) s.params.delete(k); else s.params.set(k, String(extra[k]));
    }
  }
  return list;
}

const rows = [];
const log = [];
const summary = [];
let stoppedEarly = false;
let reason = null;
// A page that failed to load ends its query like a short page would, so it is counted
// here and named in meta rather than left for the caller to find in the log.
let fetchErrors = 0;

function result() {
  return {
    summary: summary,
    meta: {
      script: 'aliexpress-capture', version: 1, site: 'aliexpress', origin: location.origin, captured_at: capturedAt,
      pages_requested: pages, preview: !!opts.preview,
      stopped_early: stoppedEarly, reason: reason, fetch_errors: fetchErrors, row_count: rows.length,
    },
    log: log,
    rows: rows,
  };
}

const list = searches();
if (!list.length) {
  reason = 'no search: pass args.queries or open an AliExpress search page';
  return result();
}

for (const s of list) {
  if (stoppedEarly) break;
  const entry = { query: s.query, pages: 0, rows: 0, sample_titles: [] };
  summary.push(entry);
  for (let pg = 1; pg <= pages; pg++) {
    if (nb.stopped) { stoppedEarly = true; reason = 'stopped'; break; }
    const p = new URLSearchParams(s.params);
    p.set('page', String(pg));
    const url = s.path + '?' + p.toString();
    let n = 0;
    let blocked = null;
    try {
      const res = await fetch(url, { credentials: 'include' });
      const html = await res.text();
      const got = parsePage(html, { query: s.query, url: url, page: pg });
      if (CHALLENGE.test(html) && !got.parsed) blocked = 'challenge';
      else if (res.status >= 400) {
        fetchErrors++;
        if (!reason) reason = 'fetch_error';
      } else if (!got.parsed) blocked = 'no embedded data';
      for (const r of got.rows) {
        rows.push(r);
        if (entry.sample_titles.length < 10) entry.sample_titles.push(r.title);
      }
      n = got.rows.length;
      log.push({ query: s.query, page: pg, status: res.status, rows: n, blocked: blocked });
    } catch (e) {
      fetchErrors++;
      if (!reason) reason = 'fetch_error';
      log.push({ query: s.query, page: pg, error: String(e) });
    }
    entry.pages = pg;
    entry.rows += n;
    console.log(s.query + ' | p' + pg + ': ' + n + (blocked ? ' (' + blocked + ')' : ''));
    if (blocked) { stoppedEarly = true; reason = blocked; }
    nb.partial = result();
    if (blocked) break;
    if (n < PER_PAGE - 20) break;
    await new Promise(function (r) { setTimeout(r, delayMs); });
  }
}
return result();
`;
