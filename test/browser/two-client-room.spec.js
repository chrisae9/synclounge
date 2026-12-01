import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
// eslint-disable-next-line import-x/no-relative-packages -- Exercise the workspace server before its dist build.
import socketServer from '../../packages/syncloungeserver/src/socketserver';

test('a guest retries an unshared movie using an alternate copy while the host keeps playing', async ({
  browser, baseURL,
}, testInfo) => {
  const server = socketServer({
    base_url: '/', listen_host: '127.0.0.1', port: 0, ping_interval: 3000,
  });
  const options = { baseURL, viewport: testInfo.project.use.viewport };
  const host = await browser.newContext(options);
  const guest = await browser.newContext(options);
  let shared = false;
  let guestLookups = 0;
  const manifest = await readFile('test/fixtures/recovery-scenes.mpd', 'utf8');
  const plex = (role) => async (route) => {
    const { hostname, pathname } = new URL(route.request().url());
    if (hostname !== '127.0.0.1') return route.abort();
    const prefix = `/${role}-plex`;
    if (!pathname.startsWith(prefix)) return route.continue();
    const ratingKey = role === 'host' ? '101' : '202';
    const media = {
      title: 'Synthetic movie',
      type: 'movie',
      year: 2026,
      ratingKey,
      key: `/library/metadata/${ratingKey}`,
      Media: [{ Part: [{ id: 1, container: 'webm', Stream: [{ streamType: 1, codec: 'vp9' }] }] }],
    };
    const endpoint = pathname.slice(prefix.length);
    if (endpoint.endsWith('/start.mpd')) {
      return route.fulfill({
        contentType: 'application/dash+xml',
        body: manifest.replace('>recovery-scenes.webm<', '>/test/fixtures/recovery-scenes.webm<'),
      });
    }
    let data = {};
    if (endpoint === '/search') {
      if (role === 'guest') guestLookups += 1;
      data = { Metadata: shared ? [media] : [] };
    }
    if (endpoint === '/library/sections/1/all') data = { Metadata: [media] };
    if (endpoint === media.key) data = { Metadata: [media] };
    if (endpoint === '/playQueues') {
      data = {
        playQueueID: 1, playQueueSelectedItemOffset: 0, size: 1, Metadata: [{ ...media, playQueueItemID: 1 }],
      };
    }
    if (endpoint.endsWith('/decision')) data = { Metadata: [{ Media: [{ Part: [{ decision: 'transcode' }] }] }] };
    return route.fulfill({ json: { MediaContainer: data } });
  };
  try {
    const { address, port } = await server.ready;
    expect(address).toBe('127.0.0.1');
    await Promise.all([host.route('**/*', plex('host')), guest.route('**/*', plex('guest'))]);
    const [a, b] = await Promise.all([host.newPage(), guest.newPage()]);
    const open = (page, role) => {
      const params = new URLSearchParams({ role, socket: `http://127.0.0.1:${port}` });
      return page.goto(`/test/fixtures/two-client-room.html?${params}`);
    };
    await open(a, 'host');
    await expect(a.locator('#members')).toHaveText('1');
    await a.getByRole('button', { name: 'Play local movie' }).click();
    await expect.poll(() => a.locator('video').evaluate((v) => v.currentTime)).toBeGreaterThan(55.3);
    await a.locator('video').evaluate((video) => {
      const events = [];
      video.addEventListener('pause', () => events.push('pause'));
      video.addEventListener('seeking', () => events.push('seek'));
      globalThis.hostEvents = events;
    });
    const before = await a.locator('video').evaluate((v) => v.currentTime);
    await open(b, 'guest');
    await expect(a.locator('#members')).toHaveText('2');
    await expect(b.locator('#notice')).toContainText('Plex account');
    await expect(b.locator('video')).toHaveCount(0);
    const retry = b.getByRole('button', { name: 'Retry host playback' });
    await expect.poll(() => guestLookups).toBeGreaterThanOrEqual(2);
    await retry.click();
    await expect(b.locator('#notice')).toContainText('share the movie');
    await expect(retry).toBeEnabled();
    await b.screenshot({ path: testInfo.outputPath('guest-unshared.png') });
    shared = true;
    await retry.click();
    await expect(b.locator('#notice')).toHaveText('Synced');
    await expect.poll(() => b.locator('video').evaluate((v) => v.currentTime)).toBeGreaterThan(before);
    const controls = () => b.locator('.shaka-video-container').evaluate((player) => {
      const video = player.querySelector('video');
      const bar = player.querySelector('input.shaka-seek-bar');
      const clock = player.querySelector('.shaka-current-time').textContent;
      const seconds = clock.split('/')[0].trim().split(':').reduce((total, unit) => total * 60 + Number(unit), 0);
      return {
        shown: player.querySelector('.shaka-controls-container').hasAttribute('shown'),
        clock,
        seconds,
        media: video.currentTime,
        duration: video.duration,
        thumb: bar.valueAsNumber,
        maximum: Number(bar.max),
      };
    });
    const initialControls = await controls();
    // Shaka pauses its 125 ms UI timer when controls are hidden; revealing
    // them refreshes the timeline. Visible controls should settle without input.
    if (!initialControls.shown) await b.locator('.shaka-video-container').hover();
    let visibleControls;
    await expect.poll(async () => {
      visibleControls = await controls();
      if (!visibleControls.shown) return Infinity;
      return Math.max(
        Math.abs(visibleControls.seconds - visibleControls.media),
        Math.abs(visibleControls.thumb - visibleControls.media),
        Math.abs(visibleControls.maximum - visibleControls.duration),
      );
    }, { message: 'Shaka clock, seek thumb and range should reflect the decoded video' }).toBeLessThan(1.5);
    const [hostTime, guestTime] = await Promise.all([a, b].map((page) => page.locator('video').evaluate((v) => {
      if (v.paused || v.seeking || v.readyState < 2) throw new Error('Decoder stalled');
      return v.currentTime;
    })));
    expect(Math.abs(hostTime - guestTime)).toBeLessThan(3);
    expect(hostTime).toBeGreaterThan(before + 0.5);
    const hostEvents = await a.evaluate(() => globalThis.hostEvents);
    expect(hostEvents).toEqual([]);
    await testInfo.attach('room-timelines.json', {
      body: JSON.stringify({
        hostBefore: before, hostAfter: hostTime, guestAfter: guestTime, hostEvents, initialControls, visibleControls,
      }),
      contentType: 'application/json',
    });
    await b.screenshot({ path: testInfo.outputPath('guest-recovered.png') });
  } finally {
    await Promise.all([guest.close(), host.close()]);
    await server.close();
  }
});
