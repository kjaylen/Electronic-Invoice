/**
 * A Bluetooth LE receipt printer on the till in a browser (Web Bluetooth, as in Chrome and Edge, and
 * the same code the desktop app and the phone apps use underneath): found from Devices, the test page
 * and then each receipt printed on it as ESC/POS, and still there after the till reloads.
 *
 * The printer is simulated in the page (a browser test has no printer beside it): a Web Bluetooth
 * device with the service most portable printers have, which keeps every byte it is sent.
 *
 * Runs after app.spec.ts on the business it sets up (Rosa Owner's PIN is 4826).
 */

import { expect, type Page, test } from '@playwright/test';

const SLUG = 'corner-store';
const OWNER = { email: 'rosa@cornerstore.test', password: 'my brand new password' };
const PIN = '4826';
const COCONUT = '7501000000017';
const API = { 'X-Requested-With': 'etd-web', 'X-Business': SLUG };

/** In the page: navigator.bluetooth with one printer nearby, remembered across reloads like Chrome does. */
function simulatePrinter() {
  const writes: number[][] = [];
  (window as unknown as { __printed: () => number[] }).__printed = () => writes.flat();
  const characteristic = {
    uuid: '00002af1-0000-1000-8000-00805f9b34fb',
    properties: { write: true, writeWithoutResponse: true },
    writeValueWithResponse: async (d: Uint8Array) => {
      writes.push(Array.from(d));
    },
    writeValueWithoutResponse: async (d: Uint8Array) => {
      writes.push(Array.from(d));
    },
  };
  const device = Object.assign(new EventTarget(), {
    id: 'simulated-printer-1',
    name: 'MTP-II',
    gatt: {
      connected: false,
      async connect() {
        this.connected = true;
        return this;
      },
      disconnect() {
        this.connected = false;
      },
      getPrimaryServices: async () => [
        { uuid: '00001800-0000-1000-8000-00805f9b34fb', getCharacteristics: async () => [] },
        { uuid: '000018f0-0000-1000-8000-00805f9b34fb', getCharacteristics: async () => [characteristic] },
      ],
    },
  });
  const chosen = () => localStorage.getItem('simulated-bt') === 'yes';
  const bluetooth = {
    requestDevice: async () => {
      localStorage.setItem('simulated-bt', 'yes');
      return device;
    },
    getDevices: async () => (chosen() ? [device] : []),
  };
  Object.defineProperty(navigator, 'bluetooth', { value: bluetooth, configurable: true });
}

const printedText = (page: Page) => page.evaluate(() => String.fromCharCode(...(window as unknown as { __printed: () => number[] }).__printed()));

async function signIn(till: Page) {
  await expect(till.getByRole('heading', { name: /Who is selling\?|Rosa Owner/ })).toBeVisible({ timeout: 20_000 });
  if (await till.getByRole('heading', { name: 'Who is selling?' }).isVisible()) await till.getByRole('button', { name: 'Rosa Owner' }).click();
  await expect(till.getByText('Enter your PIN')).toBeVisible();
  for (const d of PIN) await till.keyboard.press(d);
  await till.keyboard.press('Enter');
  await expect(till.getByRole('button', { name: /Issue receipt/ })).toBeVisible({ timeout: 20_000 });
}

test('a Bluetooth LE printer: found from Devices, prints the test page and the receipts, still there after a reload', async ({ browser, page }) => {
  // The owner adds a till in the web app.
  await page.goto(`/${SLUG}/login`);
  await page.getByLabel('Email or username').fill(OWNER.email);
  await page.getByLabel(/^Password/).fill(OWNER.password);
  await page.getByRole('button', { name: /^Log in/ }).click();
  await expect(page.locator('.biz-card')).toContainText('Corner Store');
  await page.request.put('/v1/venue/settings', { headers: API, data: { restaurant: false, bar: false, hotel: false } });
  const added = await page.request.post('/v1/pos/devices', { headers: API, data: { name: `Bluetooth till ${Math.random().toString(36).slice(2, 6)}` } });
  expect(added.ok()).toBeTruthy();
  const { pairing, device } = await added.json() as { pairing: { code: string }; device: { id: string } };

  const context = await browser.newContext();
  await context.addInitScript(simulatePrinter);
  const till = await context.newPage();
  await till.goto(`/pos?pair=${pairing.code}`);
  await signIn(till);

  await till.getByRole('button', { name: 'Devices', exact: true }).click();
  await till.getByRole('button', { name: 'Bluetooth', exact: true }).click();
  const editor = till.getByRole('dialog', { name: 'Add a printer' });
  await editor.getByRole('button', { name: 'Save' }).click();
  await expect(editor.getByRole('alert')).toHaveText('Choose the Bluetooth printer');
  await editor.getByRole('button', { name: 'Find a nearby printer' }).click();
  await expect(editor.getByRole('status')).toHaveText('Chosen: MTP-II (Bluetooth LE)');
  await expect(editor.getByLabel('Name')).toHaveValue('MTP-II');
  await editor.getByLabel('Paper width').click();
  await till.getByRole('option', { name: '58 mm' }).click();
  await editor.getByRole('button', { name: 'Save' }).click();

  const row = till.locator('.device-list li', { hasText: 'MTP-II' });
  await expect(row).toContainText('Bluetooth LE · MTP-II · 58 mm');
  await row.getByRole('button', { name: 'Test' }).click();
  await expect(till.getByText('Test page sent to MTP-II')).toBeVisible();
  const test = await printedText(till);
  expect(test.startsWith('\x1b@')).toBeTruthy();
  expect(test).toContain('TEST PAGE');
  expect(test).toContain('MTP-II');

  // A sale: the receipt prints on it by itself (it is the receipt printer, printing automatically).
  await till.getByRole('button', { name: 'Sell', exact: true }).click();
  const search = till.getByRole('combobox', { name: 'Add an item' });
  await search.fill(COCONUT);
  await search.press('Enter');
  await till.getByLabel('Cash received').fill('5');
  await till.getByRole('button', { name: /Issue receipt/ }).click();
  await expect(till.locator('.cart-lines li')).toHaveCount(0);
  // "188-000000001" on the screen; "No. 000000001 Series 188" on the receipt.
  const [series, serial] = (await till.locator('.last-sale h2').textContent())!.split('·')[0]!.trim().split('-');
  await expect.poll(() => printedText(till)).toContain(`No. ${serial} Series ${series}`);
  expect(await printedText(till)).toContain('Coconut');

  // The till reloads (a new day, an update): the browser still knows the printer, and it prints.
  await till.reload();
  await signIn(till);
  await till.getByRole('button', { name: 'Devices', exact: true }).click();
  await till.locator('.device-list li', { hasText: 'MTP-II' }).getByRole('button', { name: 'Test' }).click();
  await expect(till.getByText('Test page sent to MTP-II')).toBeVisible();
  expect(await printedText(till)).toContain('TEST PAGE');

  // The web app shows what the till has.
  await expect.poll(async () => {
    const list = await (await page.request.get('/v1/pos/devices', { headers: API })).json() as { data: Array<{ id: string; hardware: { printers?: Array<{ connection: string; where: string }> } | null }> };
    return list.data.find((d) => d.id === device.id)?.hardware?.printers?.[0];
  }, { timeout: 70_000 }).toMatchObject({ connection: 'ble', where: 'MTP-II' });
  await context.close();
});
