/**
 * Lucida source service for freyr.
 *
 * Downloads high-quality audio via lucida.to using Patchright (patched Playwright)
 * to drive a real browser session that passes Cloudflare challenges.
 *
 * API flow discovered via jelni/lucida-downloader (https://github.com/jelni/lucida-downloader)
 * by jelni — MIT-licensed. Search and download flow verified against the live site.
 */

import {join} from 'path';
import {tmpdir} from 'os';
import {randomBytes} from 'crypto';
import {chromium} from 'patchright';
import TimeFormat from 'hh-mm-ss';

import symbols from '../symbols.js';
import textUtils from '../text_utils.js';

class LucidaError extends Error {
  constructor(message, statusCode) {
    super(message);
    if (statusCode) this.statusCode = statusCode;
  }
}

let _shared = null;
let _cleanupRegistered = false;

async function minimizeBrowserWindow(context) {
  try {
    const pages = context.pages();
    const page = pages.length ? pages[0] : await context.newPage();
    const cdp = await context.newCDPSession(page);
    const {windowId} = await cdp.send('Browser.getWindowForTarget');
    await cdp.send('Browser.setWindowBounds', {windowId, bounds: {windowState: 'minimized'}});
    await cdp.detach();
    if (!pages.length) await page.close();
  } catch {}
}

async function getSharedBrowser() {
  if (!_cleanupRegistered) {
    _cleanupRegistered = true;
    const cleanup = () => {
      if (_shared && _shared.browser.isConnected()) _shared.browser.close().catch(() => {});
      _shared = null;
    };
    process.on('exit', cleanup);
    process.on('SIGINT', () => { cleanup(); process.exit(130); });
    process.on('SIGTERM', () => { cleanup(); process.exit(143); });
  }
  if (_shared && _shared.browser.isConnected()) return _shared;
  const browser = await chromium.launch({
    channel: 'chrome',
    headless: false,
    args: [
      '--window-position=-32000,-32000',
      '--window-size=1,1',
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });
  const context = await browser.newContext({viewport: null});
  await minimizeBrowserWindow(context);
  _shared = {browser, context, cfPassed: false};
  return _shared;
}

async function ensureCfPassed(shared) {
  if (shared.cfPassed) return;
  const page = await shared.context.newPage();
  try {
    await page.goto('https://lucida.to/', {waitUntil: 'load', timeout: 60000});
    await page.waitForFunction(() => !document.title.includes('Just a moment'), {timeout: 45000});
    await page.waitForTimeout(2000);
    shared.cfPassed = true;
  } finally {
    await page.close();
  }
}

const FALLBACK_SERVICES = ['amazon', 'deezer', 'tidal', 'qobuz'];
const ERROR_PATTERNS = /uh-oh!|could not get non-sample file|purchase-only|an error occurred/i;
const DOWNLOAD_TIMEOUT_MS = 300000;

export default class Lucida {
  static [symbols.meta] = {
    ID: 'lucida',
    DESC: 'Lucida',
    PROPS: {
      isQueryable: false,
      isSearchable: true,
      isSourceable: true,
    },
    BITRATES: [128, 320, 441, 1411],
    PROP_SCHEMA: {
      country: {type: 'string', default: 'US'},
      service: {type: 'string', default: 'amazon'},
    },
  };

  [symbols.meta] = Lucida[symbols.meta];

  #store = {
    country: 'US',
    service: 'amazon',
  };

  constructor(config) {
    config = config || {};
    this.#store.country = config.country || 'US';
    this.#store.service = config.service || 'amazon';
  }

  #getServiceOrder() {
    return [this.#store.service, ...FALLBACK_SERVICES.filter(s => s !== this.#store.service)];
  }

  async #searchOnService(shared, service, artists, track) {
    const query = [track, ...artists].join(' ');
    const searchUrl = `https://lucida.to/search?service=${service}&country=${this.#store.country}&query=${encodeURIComponent(query)}`;

    const page = await shared.context.newPage();

    try {
      await page.goto(searchUrl, {waitUntil: 'load', timeout: 60000});
      await page.waitForFunction(() => !document.title.includes('Just a moment'), {timeout: 45000});
      await page.waitForTimeout(3000);

      const trackLinks = await page.evaluate(() => {
        const results = Array.from(document.querySelectorAll('.search-result-track'));
        return results
          .map(r => {
            const link = r.querySelector('a[href*="track"]');
            const titleEl = r.querySelector('a');
            const text = r.innerText || '';
            return {
              href: link?.href || null,
              title: titleEl?.innerText || '',
              fullText: text,
            };
          })
          .filter(r => r.href);
      });

      if (!trackLinks.length) throw new LucidaError(`No results found on Lucida (${service}) for: ${query}`);

      const strippedMeta = textUtils.stripText([...track.split(' '), ...artists]);
      let bestMatch = trackLinks[0];
      let bestWeight = 0;
      for (const result of trackLinks) {
        const weight = textUtils.getWeight(strippedMeta, textUtils.stripText(result.fullText.split(/\s+/)));
        if (weight > bestWeight) {
          bestWeight = weight;
          bestMatch = result;
        }
      }

      return {
        service,
        href: bestMatch.href,
        title: bestMatch.title,
      };
    } finally {
      await page.close().catch(() => {});
    }
  }

  async search(artists, track, album, duration) {
    const shared = await getSharedBrowser();
    await ensureCfPassed(shared);

    const services = this.#getServiceOrder();
    const errors = [];

    for (let i = 0; i < services.length; i++) {
      const service = services[i];
      try {
        const match = await this.#searchOnService(shared, service, artists, track);
        const remainingServices = services.slice(i + 1);

        return [
          {
            title: match.title || track,
            type: 'song',
            author: artists.map(a => ({name: a})),
            duration: duration ? TimeFormat.fromMs(duration, 'mm:ss') : '00:00',
            duration_ms: duration || 0,
            videoId: match.href,
            accuracy: 100,
            getFeeds: () => this.#downloadWithFallback(shared, match, remainingServices, artists, track),
          },
        ];
      } catch (err) {
        errors.push(`${service}: ${err.message}`);
      }
    }

    throw new LucidaError(`No results found on Lucida (${errors.join('; ')})`);
  }

  async #downloadWithFallback(shared, initialMatch, remainingServices, artists, track) {
    const errors = [];

    try {
      return await this.#downloadTrack(shared, initialMatch.href);
    } catch (err) {
      errors.push(`${initialMatch.service}: ${err.message}`);
    }

    for (const service of remainingServices) {
      try {
        const match = await this.#searchOnService(shared, service, artists, track);
        return await this.#downloadTrack(shared, match.href);
      } catch (err) {
        errors.push(`${service}: ${err.message}`);
      }
    }

    throw new LucidaError(`All Lucida backends failed (${errors.join('; ')})`);
  }

  async #downloadTrack(shared, trackPageUrl) {
    const page = await shared.context.newPage();

    try {
      await page.goto(trackPageUrl, {waitUntil: 'load', timeout: 60000});
      await page.waitForFunction(() => !document.title.includes('Just a moment'), {timeout: 45000});

      const dlBtn = await page
        .locator('button.download-button, button:has-text("download"), a[download]')
        .first()
        .waitFor({state: 'visible', timeout: 30000})
        .then(() => page.locator('button.download-button, button:has-text("download"), a[download]').first())
        .catch(() => null);

      if (!dlBtn) {
        const bodyText = await page.textContent('body').catch(() => '');
        throw new LucidaError(
          ERROR_PATTERNS.test(bodyText) || bodyText.toLowerCase().includes('not available')
            ? 'Track not available on this service'
            : 'No download button found on track page',
        );
      }

      await page.waitForTimeout(1000);

      const downloadPromise = page.waitForEvent('download', {timeout: DOWNLOAD_TIMEOUT_MS});
      const errorPromise = page
        .waitForFunction(
          () => /uh-oh!|could not get non-sample file|purchase-only|an error occurred/i.test(document.body?.innerText || ''),
          {timeout: DOWNLOAD_TIMEOUT_MS},
        )
        .then(async () => {
          const text = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
          const line = text.split('\n').find(l => /could not get non-sample|an error occurred|uh-oh/i.test(l));
          throw new LucidaError(line?.trim() || 'Lucida returned an error for this backend');
        });
      downloadPromise.catch(() => {});
      errorPromise.catch(() => {});

      await dlBtn.click();

      const download = await Promise.race([downloadPromise, errorPromise]);
      const suggestedName = download.suggestedFilename();
      const ext = suggestedName.match(/\.(\w+)$/)?.[1] || 'flac';
      const localPath = join(tmpdir(), `freyr-lucida-${randomBytes(8).toString('hex')}.${ext}`);
      await download.saveAs(localPath);

      return {
        formats: [
          {
            format_id: 'lucida_original',
            abr: 1411,
            localPath,
            protocol: 'local_file',
            ext,
            acodec: ext === 'flac' ? 'flac' : ext,
          },
        ],
      };
    } catch (err) {
      const msg = err instanceof LucidaError ? err.message : `Failed to download track: ${err.message}`;
      throw new LucidaError(msg);
    } finally {
      await page.close().catch(() => {});
    }
  }
}
