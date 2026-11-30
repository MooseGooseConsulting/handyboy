// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALIEXPRESS_CAPTURE_CODE } from './aliexpress-capture';
import { EBAY_CAPTURE_CODE } from './ebay-capture';

const fixture = (name: string) => readFileSync(path.join(__dirname, '../../tests/fixtures', name), 'utf8');
const EBAY_CURRENT = fixture('ebay-ddr5-current.html');
const EBAY_SOLD = fixture('ebay-ddr5-sold.html');
const ALIEXPRESS = fixture('aliexpress-search.html');
const EBAY_CODE = EBAY_CAPTURE_CODE;
const ALIEXPRESS_CODE = ALIEXPRESS_CAPTURE_CODE;

type Row = Record<string, unknown>;
interface Result {
  summary: Array<Record<string, unknown>>;
  meta: Record<string, unknown>;
  log: Array<Record<string, unknown>>;
  rows: Row[];
}

// The runner binds `args` and `nb` and runs the code as an async function body;
// this does the same without the chrome.userScripts seam.
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...params: string[]
) => (...args: unknown[]) => Promise<unknown>;

async function run(code: string, args: unknown, nb: { stopped: boolean; partial?: unknown } = { stopped: false }) {
  return (await new AsyncFunction('args', 'nb', code)(args, nb)) as Result;
}

function page(html: string, init: { url?: string; redirected?: boolean; status?: number } = {}) {
  return { text: async () => html, status: init.status ?? 200, redirected: init.redirected ?? false, url: init.url ?? '' };
}

/** Fixture mode over the current-offerings page. */
const runCurrent = () => run(EBAY_CODE, { html: EBAY_CURRENT });

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.pushState({}, '', '/');
});

describe('ebay-capture', () => {
  it('reads every real listing card and skips the "Shop on eBay" filler', async () => {
    const result = await runCurrent();
    expect(result.rows).toHaveLength(60);
    expect(result.rows.every((r) => /^\d+$/.test(String(r.item_id)))).toBe(true);
    expect(result.rows.some((r) => r.title === 'Shop on eBay')).toBe(false);
  });

  it('keeps each card\'s full text as raw_text next to the named fields', async () => {
    const { rows } = await runCurrent();
    for (const r of rows) {
      expect(String(r.raw_text)).toContain(String(r.title).slice(0, 20));
      expect(String(r.raw_text)).toContain(String(r.price_text).split(' | ')[0]);
    }
  });

  it('captures seller, seller feedback and location as eBay printed them', async () => {
    const { rows } = await runCurrent();
    const withFeedback = rows.filter((r) => /% positive/.test(String(r.seller_feedback_text)));
    expect(withFeedback.length).toBeGreaterThan(40);
    expect(withFeedback.every((r) => typeof r.seller === 'string' && (r.seller as string).length > 0)).toBe(true);
    const locations = new Set(rows.map((r) => r.location_text));
    expect(locations).toContain('Located in United Kingdom');
    expect(locations).toContain('Located in Canada');
  });

  it('reads sold dates from sold cards in both the new and the legacy markup', async () => {
    const { rows } = await run(EBAY_CODE, { html: EBAY_SOLD, mode: 'sold' });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => /^Sold\s+[A-Z][a-z]{2} \d{1,2}, \d{4}$/.test(String(r.sold_date_text)))).toBe(true);
  });

  it('leaves a price range exactly as printed instead of picking one end', async () => {
    const html = `<ul><li class="s-card"><a class="s-card__link" href="https://www.ebay.com/itm/123456789012">
      <div class="s-card__title"><span>Samsung PM9A3 1.92 TB / 3.84 TB</span></div></a>
      <span class="s-card__price">$881.07 to $3,490.97</span></li></ul>`;
    const { rows } = await run(EBAY_CODE, { html });
    expect(rows[0]!.price_text).toBe('$881.07 to $3,490.97');
  });

  it('fetches sold and buy-it-now pages for each query, 240 a page, with no location filter', async () => {
    const fetchMock = vi.fn(async () => page(EBAY_CURRENT));
    vi.stubGlobal('fetch', fetchMock);
    const result = await run(EBAY_CODE, { queries: ['u.2 nvme'], delayMs: 0 });
    const urls = fetchMock.mock.calls.map((call) => String((call as unknown[])[0]));
    expect(urls).toHaveLength(2);
    expect(urls[0]).toMatch(/LH_Sold=1/);
    expect(urls[0]).toMatch(/LH_Complete=1/);
    expect(urls[1]).toMatch(/LH_BIN=1/);
    for (const u of urls) {
      expect(u).toMatch(/_nkw=u\.2\+nvme/);
      expect(u).toMatch(/_ipg=240/);
      expect(u).toMatch(/_pgn=1/);
      expect(u).not.toMatch(/LH_PrefLoc/);
    }
    expect(result.rows.filter((r) => r.mode === 'sold')).toHaveLength(60);
    expect(result.rows.filter((r) => r.mode === 'bin')).toHaveLength(60);
    expect(result.summary.map((s) => s.mode)).toEqual(['sold', 'bin']);
  });

  it('with no queries captures the search already open in the tab, keeping its filters', async () => {
    window.history.pushState({}, '', '/sch/i.html?_nkw=u.2+ssd&_sacat=175669&LH_BIN=1&_pgn=3&_ipg=60');
    const fetchMock = vi.fn(async () => page(EBAY_CURRENT));
    vi.stubGlobal('fetch', fetchMock);
    await run(EBAY_CODE, { modes: ['sold'], delayMs: 0 });
    const url = String((fetchMock.mock.calls[0] as unknown[])[0]);
    expect(url).toMatch(/_nkw=u\.2\+ssd/);
    expect(url).toMatch(/_sacat=175669/);
    expect(url).toMatch(/LH_Sold=1/);
    expect(url).not.toMatch(/LH_BIN/);
    expect(url).toMatch(/_pgn=1/);
    expect(url).toMatch(/_ipg=240/);
  });

  it('keeps the category of a category-scoped search open in the tab', async () => {
    window.history.pushState({}, '', '/sch/175669/i.html?_nkw=u.2&_from=R40');
    const fetchMock = vi.fn(async () => page(EBAY_CURRENT));
    vi.stubGlobal('fetch', fetchMock);
    await run(EBAY_CODE, { modes: ['sold'], delayMs: 0 });
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toMatch(/^\/sch\/175669\/i\.html\?_nkw=u\.2&/);
  });

  it('reads shipping, offer and time-left lines from the card, not from a title that mentions them', async () => {
    const card = (rows: string[]) =>
      '<ul><li class="s-card"><div class="s-card__title"><a href="https://www.ebay.com/itm/111"><span>' +
      'FREE SHIPPING Best Offer Samsung PM9A3 3.84TB U.2 only 2 left</span></a></div>' +
      rows.map((r) => '<div class="s-card__attribute-row"><span>' + r + '</span></div>').join('') +
      '</li></ul>';
    const withLines = await run(EBAY_CODE, { html: card(['$189.00', '+$12.50 delivery', 'or Best Offer', '3d 4h left', 'Located in China']) });
    expect(withLines.rows[0]).toMatchObject({
      shipping_text: '+$12.50 delivery',
      best_offer_text: 'or Best Offer',
      time_left_text: '3d 4h left',
      location_text: 'Located in China',
    });
    expect(String(withLines.rows[0]!.raw_text)).toMatch(/^FREE SHIPPING Best Offer/);
    const without = await run(EBAY_CODE, { html: card(['$189.00']) });
    expect(without.rows[0]).toMatchObject({ shipping_text: null, best_offer_text: null, time_left_text: null });
  });

  it('names a page that failed to load in meta instead of passing it off as a short page', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(page('<html>Service Unavailable</html>', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await run(EBAY_CODE, { queries: ['ddr5'], delayMs: 0 });
    expect(result.meta).toMatchObject({ reason: 'fetch_error', fetch_errors: 2, row_count: 0 });
    expect(result.log.map((l) => l.error ?? l.status)).toEqual(['TypeError: Failed to fetch', 503]);
  });

  it('stops on a challenge page and keeps the rows it already had', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(page(EBAY_CURRENT))
      .mockResolvedValueOnce(page('<title>Pardon Our Interruption...</title>'));
    vi.stubGlobal('fetch', fetchMock);
    const result = await run(EBAY_CODE, { queries: ['ddr5'], delayMs: 0 });
    expect(result.meta.stopped_early).toBe(true);
    expect(result.meta.reason).toBe('challenge');
    expect(result.rows).toHaveLength(60);
  });

  it('stops before fetching when the stop flag is already set', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const result = await run(EBAY_CODE, { queries: ['ddr5'] }, { stopped: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.meta.reason).toBe('stopped');
  });

  it('says so instead of fetching when there is neither a query nor an open search', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const result = await run(EBAY_CODE, {});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(String(result.meta.reason)).toMatch(/no search/);
  });
});

describe('aliexpress-capture', () => {
  it('reads every listing from the data embedded in the search page, not from the code that names it', async () => {
    const { rows, meta } = await run(ALIEXPRESS_CODE, { html: ALIEXPRESS });
    expect(meta.parsed).toBe(true);
    expect(rows.map((r) => r.item_id)).toEqual(['3256813449800736', '3256800000000002']);
  });

  it('keeps each listing object verbatim as raw and reads prices, tax and ship-from from it', async () => {
    const { rows } = await run(ALIEXPRESS_CODE, { html: ALIEXPRESS });
    const first = rows[0]!;
    expect(first.title).toMatch(/^1PC Brand New P4800x 375GB/);
    expect(first.price_text).toBe('US $281.99');
    expect(first.original_price_text).toBe('US $313.32');
    expect(first.tax_rate_text).toBe('0.5');
    expect(first.ship_from).toBe('CN');
    expect(first.selling_points).toEqual(['Free shipping', '4 × $70.5 with no interest']);
    expect(first.url).toBe('https://www.aliexpress.com/item/3256813449800736.html');
    expect((first.raw as { productId: string }).productId).toBe('3256813449800736');
  });

  it('keeps sold counts and ratings when a listing has them and null when it does not', async () => {
    const { rows } = await run(ALIEXPRESS_CODE, { html: ALIEXPRESS });
    expect(rows[0]!.sold_text).toBeNull();
    expect(rows[0]!.rating).toBeNull();
    expect(rows[1]!.sold_text).toBe('23 sold');
    expect(rows[1]!.rating).toBe(5);
  });

  it('with no queries fetches the search open in the tab from page 1, keeping its other params', async () => {
    window.history.pushState({}, '', '/w/wholesale-u.2-nvme-ssd.html?page=3&g=y');
    const fetchMock = vi.fn(async () => page(ALIEXPRESS));
    vi.stubGlobal('fetch', fetchMock);
    const result = await run(ALIEXPRESS_CODE, { delayMs: 0 });
    const url = String((fetchMock.mock.calls[0] as unknown[])[0]);
    expect(url).toBe('/w/wholesale-u.2-nvme-ssd.html?g=y&page=1');
    expect(result.summary[0]!.query).toBe('u.2 nvme ssd');
    expect(result.rows).toHaveLength(2);
  });

  it('builds the search path from a query', async () => {
    const fetchMock = vi.fn(async () => page(ALIEXPRESS));
    vi.stubGlobal('fetch', fetchMock);
    await run(ALIEXPRESS_CODE, { queries: ['optane p4800x 375gb'], delayMs: 0 });
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe('/w/wholesale-optane-p4800x-375gb.html?page=1');
  });

  it('names a page that failed to load in meta instead of passing it off as a short page', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(page('<html>Bad Gateway</html>', { status: 502 }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await run(ALIEXPRESS_CODE, { queries: ['a', 'b'], delayMs: 0 });
    expect(result.meta).toMatchObject({ reason: 'fetch_error', fetch_errors: 2, stopped_early: false, row_count: 0 });
  });

  it('stops on a verification page and keeps the rows it already had', async () => {
    const full = ALIEXPRESS;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(page(full))
      .mockResolvedValueOnce(page('<html><body>Please slide to verify</body></html>'));
    vi.stubGlobal('fetch', fetchMock);
    const result = await run(ALIEXPRESS_CODE, { queries: ['a', 'b'], delayMs: 0 });
    expect(result.rows).toHaveLength(2);
    expect(result.meta.stopped_early).toBe(true);
    expect(result.meta.reason).toBe('challenge');
  });
});
