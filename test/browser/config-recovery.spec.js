import { test, expect } from '@playwright/test';

test('retries an unavailable configuration and preserves the original room invite', async ({ page }, testInfo) => {
  let available = false;
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1') return route.abort();
    if (url.pathname === '/config.json') {
      return available
        ? route.fulfill({ json: { authentication: { mechanism: 'none' }, servers: [] } })
        : route.fulfill({ status: 503, body: 'Unavailable' });
    }
    return route.continue();
  });
  const invite = '/join/fixture.night?watching=example';
  await page.goto(invite);
  await expect(page.getByRole('alert').filter({ hasText: 'Couldn’t load SyncLounge' })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/join/fixture.night');
  const icon = page.getByRole('alert').locator('.material-icons');
  await expect(icon).toBeVisible();
  await expect.poll(() => icon.evaluate(async (element) => {
    const fonts = await element.ownerDocument.fonts.load('24px "Material Icons"');
    const glyph = element.ownerDocument.createRange();
    glyph.selectNodeContents(element);
    return fonts.length > 0 && glyph.getBoundingClientRect().width <= element.clientWidth + 1;
  })).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('configuration-retry.png') });
  available = true;
  await page.getByRole('button', { name: 'Retry connection' }).click();
  await expect(page.getByRole('heading', { name: 'Movie night, together.' })).toBeVisible();
  expect(new URL(page.url()).searchParams.get('redirect')).toBe(invite);
});
