import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

for (const paused of [true, false]) {
  const mode = paused ? 'paused' : 'playing';
  test(`${mode} playback recovers at the 77-second scene`, async ({ page }, testInfo) => {
    const manifest = await readFile('test/fixtures/recovery-scenes.mpd', 'utf8');
    const decisions = [];
    await page.route('**/*', async (route) => {
      const { hostname, pathname, searchParams } = new URL(route.request().url());
      if (hostname !== '127.0.0.1') return route.abort();
      if (pathname === '/video/:/transcode/universal/decision') {
        decisions.push(Object.fromEntries(searchParams));
        const part = { decision: 'transcode' };
        return route.fulfill({ json: { MediaContainer: { Metadata: [{ Media: [{ Part: [part] }] }] } } });
      }
      if (pathname === '/video/:/transcode/universal/start.mpd') {
        return route.fulfill({
          contentType: 'application/dash+xml',
          body: manifest.replace('>recovery-scenes.webm<', '>/test/fixtures/recovery-scenes.webm<'),
        });
      }
      if (pathname === '/:/timeline') return route.fulfill({ status: 200, body: '' });
      return route.continue();
    });
    await page.goto('/test/fixtures/player-startup-preview.html?recovery=1');
    const video = page.locator('video');
    // The generated clip is red for the first 50 seconds and green for the last 50.
    // Sample a decoded pixel; a nonzero DOM timestamp alone can mask a bad landing.
    const scene = () => video.evaluate((element) => {
      if (element.readyState < 2 || element.seeking) return 'pending';
      const ctx = globalThis.document.createElement('canvas').getContext('2d');
      ctx.drawImage(element, 0, 0, 1, 1);
      const [r, g] = ctx.getImageData(0, 0, 1, 1).data;
      return g > 200 && r < 50 ? 'green' : 'wrong scene';
    });
    await expect.poll(scene).toBe('green');
    if (!paused) {
      await video.evaluate((element) => element.play());
    }
    const before = await video.evaluate((element) => element.currentTime);
    await page.getByRole('button', { name: 'Simulate video quota error' }).click();
    await expect(page.locator('#result')).toHaveText('Recovery: recovered');
    await expect.poll(scene).toBe('green');
    expect(await video.evaluate((element) => element.paused)).toBe(paused);
    if (paused) expect(await video.evaluate((element) => element.currentTime)).toBeCloseTo(before, 1);
    else await expect.poll(() => video.evaluate((element) => element.currentTime)).toBeGreaterThan(before + 0.3);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ directStream: '0', maxVideoBitrate: '8000', videoCodec: 'h264' });
    await page.screenshot({ path: testInfo.outputPath('recovered-at-77s.png') });
  });
}
