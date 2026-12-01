/**
 * Bundled eBay raw capture. The body of an async function: `args` and `nb` come
 * from the runner wrapper.
 *
 * It lands search results, it does not interpret them. Every field is the text eBay
 * printed on the card, and every row carries the card's full text as `raw_text`, so
 * downstream parsing can re-read anything these fields miss. No spec parsing, no
 * medians, no dedup, no location filter: those belong downstream. There is no
 * sponsored flag: eBay prints its reversed sponsored marker on cards that are not
 * sponsored too (seen live 2026-11-30), so the card text cannot tell; the marker
 * stays in raw_text for whoever works out the CSS rule that hides it.
 *
 * With no `args.queries` it captures the search already open in the tab, so the
 * panel's plain Run works: set up the search, look at it, run.
 *
 * Same-origin GETs of eBay search pages with the user's session, like
 * `ebay-ram-comps`, whose fetch loop this follows.
 *
 * `String.raw` so the regexes inside read as written instead of double-escaped.
 */
export const EBAY_CAPTURE_CODE = String.raw`
const opts = args || {};
const PER_PAGE = 240;
const pages = opts.preview ? 1 : (typeof opts.pages === 'number' ? opts.pages : 4);
const modes = Array.isArray(opts.modes) && opts.modes.length ? opts.modes : ['sold', 'bin'];
const delayMs = typeof opts.delayMs === 'number' ? opts.delayMs : 800;
const includeHtml = opts.includeHtml === true;
const MODE_PARAMS = {
  sold: { LH_Sold: '1', LH_Complete: '1' },
  bin: { LH_BIN: '1' },
  auction: { LH_Auction: '1' },
  all: {},
};
// Paging and listing-format params belong to the loop, not to the search.
const STRIP = ['_pgn', '_ipg', 'LH_Sold', 'LH_Complete', 'LH_BIN', 'LH_Auction', '_skc', 'rt', '_trksid', '_from'];
const capturedAt = new Date().toISOString();

const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();

// Every text node in document order, one segment each. Joined, this is the row's
// raw record; the named fields below are only a first read of it. skip leaves out
// the text under some elements: the named fields search without the title, which
// sellers fill with "FREE SHIPPING" and "Best Offer" ahead of the card's real lines.
function segmentsOf(el, skip) {
  const out = [];
  const walker = el.ownerDocument.createTreeWalker(el, 4 /* NodeFilter.SHOW_TEXT */);
  let node;
  while ((node = walker.nextNode())) {
    const parent = node.parentNode;
    if (parent && /^(SCRIPT|STYLE)$/i.test(parent.nodeName)) continue;
    if (skip && skip.some(function (s) { return s.contains(node); })) continue;
    const t = clean(node.nodeValue);
    if (t) out.push(t);
  }
  return out;
}

function textOf(card, selector) {
  const found = [];
  for (const el of card.querySelectorAll(selector)) {
    const t = clean(el.textContent);
    if (t && found.indexOf(t) < 0) found.push(t);
  }
  return found.length ? found.join(' | ') : null;
}

function firstMatch(segs, re) {
  for (const s of segs) if (re.test(s)) return s;
  return null;
}

function allMatches(segs, re) {
  const hits = segs.filter((s) => re.test(s));
  return hits.length ? hits.join(' | ') : null;
}

function sellerOf(segs) {
  for (let i = 0; i < segs.length; i++) {
    if (!/%\s*positive/i.test(segs[i])) continue;
    const inline = segs[i].match(/^(.*?)\s+([\d.]+%\s*positive.*)$/i);
    if (inline && inline[1]) return { seller: inline[1], feedback: inline[2] };
    return { seller: i > 0 ? segs[i - 1] : null, feedback: segs[i] };
  }
  return { seller: null, feedback: null };
}

function extractCard(card, ctx, position) {
  const link = card.querySelector('a[href*="/itm/"]');
  const href = link ? link.getAttribute('href') || '' : '';
  const itemId = (href.match(/\/itm\/(\d+)/) || [])[1] || null;
  const title = (textOf(card, '.s-card__title, .s-item__title') || '')
    .replace(/Opens in a new window or tab/gi, '')
    .replace(/^New Listing\s*/i, '')
    .trim();
  if (!itemId || !title || /^Shop on eBay$/i.test(title)) return null;
  const segs = segmentsOf(card);
  const fields = segmentsOf(card, Array.from(card.querySelectorAll('.s-card__title, .s-item__title')));
  const seller = sellerOf(fields);
  const img = card.querySelector('img');
  const row = {
    site: 'ebay',
    mode: ctx.mode,
    query: ctx.query,
    search_url: ctx.url,
    page: ctx.page,
    position: position,
    captured_at: capturedAt,
    item_id: itemId,
    url: 'https://www.ebay.com/itm/' + itemId,
    title: title,
    condition_text: textOf(card, '.s-card__subtitle, .s-item__subtitle'),
    price_text: textOf(card, '.s-card__price, .s-item__price'),
    original_price_text: textOf(card, '.STRIKETHROUGH, .s-card__price--strikethrough, s, del, strike'),
    shipping_text: firstMatch(fields, /delivery|shipping/i),
    best_offer_text: firstMatch(fields, /best offer/i),
    buying_format_text: allMatches(fields, /^(Buy It Now|Auction|or Best Offer|Best offer accepted)$/i),
    bids_text: firstMatch(fields, /^\d[\d,]*\s+bids?$/i),
    time_left_text: firstMatch(fields, /\bleft\b/i),
    sold_date_text: firstMatch(fields, /^Sold\s+[A-Z][a-z]{2}\s+\d/),
    quantity_sold_text: firstMatch(fields, /^[\d,.]+\+?\s*k?\s+sold$/i),
    location_text: firstMatch(fields, /^(Located in|from)\s/i),
    seller: seller.seller,
    seller_feedback_text: seller.feedback,
    listed_text: firstMatch(fields, /^Listed\s/i),
    image_url: img ? img.getAttribute('src') || img.getAttribute('data-src') || null : null,
    raw_text: segs.join(' | '),
  };
  if (includeHtml) row.raw_html = card.outerHTML;
  return row;
}

function parseCards(html, ctx) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const rows = [];
  let position = 0;
  for (const card of doc.querySelectorAll('li.s-card, li.s-item')) {
    const row = extractCard(card, ctx, position + 1);
    if (row) { position++; rows.push(row); }
  }
  return rows;
}

if (typeof opts.html === 'string') {
  const rows = parseCards(opts.html, { mode: opts.mode || 'fixture', query: null, url: null, page: 1 });
  return { summary: [], meta: { script: 'ebay-capture', mode: 'html', row_count: rows.length }, log: [], rows: rows };
}

function searches() {
  const extra = opts.urlParams && typeof opts.urlParams === 'object' ? opts.urlParams : {};
  const list = [];
  if (Array.isArray(opts.queries) && opts.queries.length) {
    for (const q of opts.queries) {
      const p = new URLSearchParams();
      p.set('_nkw', String(q));
      list.push({ path: '/sch/i.html', params: p });
    }
  } else if (/^\/sch\//.test(location.pathname)) {
    // The path is kept: a category-scoped search puts its category there
    // (/sch/175669/i.html), and dropping it would widen the search silently.
    list.push({ path: location.pathname, params: new URLSearchParams(location.search) });
  }
  return list.map(function (s) {
    for (const k of STRIP) s.params.delete(k);
    for (const k of Object.keys(extra)) {
      if (extra[k] === null) s.params.delete(k); else s.params.set(k, String(extra[k]));
    }
    return s;
  });
}

function pageUrl(base, mode, pg) {
  const p = new URLSearchParams(base.params);
  const mp = MODE_PARAMS[mode] || {};
  for (const k of Object.keys(mp)) p.set(k, mp[k]);
  p.set('_ipg', String(PER_PAGE));
  p.set('_pgn', String(pg));
  return base.path + '?' + p.toString();
}

const rows = [];
const log = [];
const summary = [];
let stoppedEarly = false;
let reason = null;
// A page that failed to load ends its mode like a short page would, so it is counted
// here and named in meta rather than left for the caller to find in the log.
let fetchErrors = 0;

function result() {
  return {
    summary: summary,
    meta: {
      script: 'ebay-capture', version: 1, site: 'ebay', origin: location.origin, captured_at: capturedAt,
      modes: modes, pages_requested: pages, preview: !!opts.preview,
      stopped_early: stoppedEarly, reason: reason, fetch_errors: fetchErrors, row_count: rows.length,
    },
    log: log,
    rows: rows,
  };
}

const bases = searches();
if (!bases.length) {
  reason = 'no search: pass args.queries or open an eBay search page';
  return result();
}

for (const base of bases) {
  if (stoppedEarly) break;
  const query = base.params.get('_nkw') || '';
  for (const mode of modes) {
    if (stoppedEarly) break;
    if (!MODE_PARAMS[mode]) { log.push({ query: query, mode: mode, error: 'unknown mode' }); continue; }
    const entry = { query: query, mode: mode, pages: 0, rows: 0, sample_titles: [] };
    summary.push(entry);
    for (let pg = 1; pg <= pages; pg++) {
      if (nb.stopped) { stoppedEarly = true; reason = 'stopped'; break; }
      const url = pageUrl(base, mode, pg);
      let n = 0;
      let blocked = null;
      try {
        const res = await fetch(url, { credentials: 'include' });
        const html = await res.text();
        if (/splashui\/challenge|Pardon Our Interruption/i.test(html)) blocked = 'challenge';
        else if (res.redirected && /signin/i.test(res.url)) blocked = 'signin';
        else if (res.status >= 400) {
          fetchErrors++;
          if (!reason) reason = 'fetch_error';
        }
        if (!blocked && res.status < 400) {
          const got = parseCards(html, { mode: mode, query: query, url: url, page: pg });
          for (const r of got) {
            rows.push(r);
            if (entry.sample_titles.length < 10) entry.sample_titles.push(r.title);
          }
          n = got.length;
        }
        log.push({ query: query, mode: mode, page: pg, status: res.status, rows: n, blocked: blocked });
      } catch (e) {
        fetchErrors++;
        if (!reason) reason = 'fetch_error';
        log.push({ query: query, mode: mode, page: pg, error: String(e) });
      }
      entry.pages = pg;
      entry.rows += n;
      console.log(query + ' | ' + mode + ' | p' + pg + ': ' + n + (blocked ? ' (' + blocked + ')' : ''));
      if (blocked) { stoppedEarly = true; reason = blocked; }
      nb.partial = result();
      if (blocked) break;
      if (n < PER_PAGE - 40) break;
      await new Promise(function (r) { setTimeout(r, delayMs); });
    }
  }
}
return result();
`;
