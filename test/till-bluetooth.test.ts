/**
 * Bluetooth printers on the tills: where a BLE printer takes the receipt, how it is cut into pieces
 * and sent (staying connected, connecting again once after a drop), the apps' plugin and Web
 * Bluetooth underneath; and on computers, paired printers found by their serial port.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { BlePrinters, type BleLink, type BluetoothLePlugin, capacitorLink, chunks, findPrintChannel, type GattService, type PrintChannel, PRINTER_SERVICES, toHex, type WebBluetooth, type WebBluetoothDevice, webLink } from '../web/src/pos/bluetooth.ts';

const require = createRequire(import.meta.url);
const serial = require('../apps/desktop/serial.cjs') as {
  isSerialPath(path: string, platform?: string): boolean;
  parseWindowsPorts(json: string): Array<{ name: string; address: string; bluetooth: boolean }>;
  unixPorts(platform: string, entries: string[]): Array<{ name: string; address: string; bluetooth: boolean }>;
};

const service = (uuid: string, chars: Array<[string, { write?: boolean; writeWithoutResponse?: boolean }]>): GattService => ({ uuid, characteristics: chars.map(([u, properties]) => ({ uuid: u, properties })) });

test('the print channel: a known printer service first, never the generic ones', () => {
  const services = [
    service('00001800-0000-1000-8000-00805f9b34fb', [['2a00', { write: true }]]),
    service('0000ffe0-0000-1000-8000-00805f9b34fb', [['0000ffe1-0000-1000-8000-00805f9b34fb', { writeWithoutResponse: true }]]),
    service('000018F0-0000-1000-8000-00805F9B34FB', [['00002af0-0000-1000-8000-00805f9b34fb', {}], ['2AF1', { write: true, writeWithoutResponse: true }]]),
  ];
  assert.deepEqual(findPrintChannel(services), { service: PRINTER_SERVICES[0], characteristic: '00002af1-0000-1000-8000-00805f9b34fb', withResponse: true });
  // A maker's own service: its first writable characteristic, without responses if that is all it offers.
  assert.deepEqual(findPrintChannel([service('12345678-1234-1234-1234-123456789abc', [['aaaa', { writeWithoutResponse: true }]])]), { service: '12345678-1234-1234-1234-123456789abc', characteristic: '0000aaaa-0000-1000-8000-00805f9b34fb', withResponse: false });
  // A heart-rate strap or a phone: nothing to write receipts to.
  assert.equal(findPrintChannel([service('0000180a-0000-1000-8000-00805f9b34fb', [['2a29', { write: true }]]), service('0000180d-0000-1000-8000-00805f9b34fb', [['2a37', {}]])]), null);
});

test('a receipt in pieces', () => {
  const data = Uint8Array.from({ length: 45 }, (_, i) => i);
  const parts = chunks(data, 20);
  assert.deepEqual(parts.map((p) => p.length), [20, 20, 5]);
  assert.deepEqual(Array.from(parts[2]!), [40, 41, 42, 43, 44]);
  assert.equal(toHex(Uint8Array.of(0x1b, 0x40, 0x0a, 0xff)), '1b400aff');
});

/** A printer that records what it is sent, and can drop the link. */
function fakeLink(options: { mtu?: number | null; withResponse?: boolean; failWrites?: number } = {}) {
  const log: string[] = [];
  const received: number[] = [];
  const sizes: number[] = [];
  let failures = options.failWrites ?? 0;
  let disconnected: (() => void) | null = null;
  const link: BleLink = {
    choose: async () => ({ id: 'AA:BB', name: 'MTP-II' }),
    connect: async (id, onDisconnect) => {
      log.push(`connect ${id}`);
      disconnected = onDisconnect;
    },
    services: async () => [service(PRINTER_SERVICES[0]!, [['2af1', options.withResponse === false ? { writeWithoutResponse: true } : { write: true }]])],
    maxWrite: async () => options.mtu ?? null,
    write: async (_id, ch: PrintChannel, data) => {
      if (failures > 0) {
        failures--;
        throw new Error('GATT error 133');
      }
      assert.equal(ch.characteristic, '00002af1-0000-1000-8000-00805f9b34fb');
      sizes.push(data.length);
      received.push(...data);
    },
    disconnect: async (id) => {
      log.push(`disconnect ${id}`);
    },
  };
  return { link, log, received, sizes, drop: () => disconnected?.() };
}

test('BLE printers: connected once, the receipt in pieces the link carries, in order', async () => {
  const f = fakeLink({ mtu: 247 });
  const printers = new BlePrinters(f.link, { pauseMs: 0 });
  const receipt = Uint8Array.from({ length: 600 }, (_, i) => i % 256);
  await Promise.all([printers.send('AA:BB', receipt), printers.send('AA:BB', Uint8Array.of(1, 2, 3))]);
  assert.deepEqual(f.log, ['connect AA:BB']);
  assert.deepEqual(f.sizes, [247, 247, 106, 3]);
  assert.deepEqual(f.received, [...receipt, 1, 2, 3]);

  // The printer was turned off and on: connect again next time.
  f.drop();
  await printers.send('AA:BB', Uint8Array.of(9));
  assert.deepEqual(f.log, ['connect AA:BB', 'connect AA:BB']);
});

test('BLE printers: small pieces when the link cannot tell, and one retry after a dropped link', async () => {
  const quiet = fakeLink({ withResponse: false });
  await new BlePrinters(quiet.link, { pauseMs: 0 }).send('X', new Uint8Array(50));
  assert.deepEqual(quiet.sizes, [20, 20, 10]);

  const flaky = fakeLink({ failWrites: 1 });
  await new BlePrinters(flaky.link, { pauseMs: 0 }).send('X', new Uint8Array(10));
  assert.deepEqual(flaky.log, ['connect X', 'disconnect X', 'connect X']);
  assert.equal(flaky.received.length, 10);

  const dead = fakeLink({ failWrites: 5 });
  await assert.rejects(new BlePrinters(dead.link, { pauseMs: 0 }).send('X', new Uint8Array(10)), /stopped answering/);

  const noPrinter: BleLink = { ...fakeLink().link, services: async () => [service('0000180d-0000-1000-8000-00805f9b34fb', [['2a37', {}]])] };
  await assert.rejects(new BlePrinters(noPrinter).send('X', new Uint8Array(1)), /does not take print jobs/);
});

test('the apps: the BluetoothLe plugin gets hex, and iOS asks for a known printer by its id first', async () => {
  const calls: Array<[string, unknown]> = [];
  const plugin: BluetoothLePlugin = {
    initialize: async (o) => void calls.push(['initialize', o]),
    requestDevice: async () => ({ deviceId: 'E2C56DB5-DFFB-48D2', name: ' Printer001 ' }),
    getDevices: async (o) => {
      calls.push(['getDevices', o]);
      return { devices: [] };
    },
    connect: async (o) => void calls.push(['connect', o]),
    disconnect: async (o) => void calls.push(['disconnect', o]),
    getServices: async () => ({ services: [service(PRINTER_SERVICES[1]!, [['bef8d6c9-9c21-4c9e-b632-bd58c1009f9f', { write: true }]])] }),
    getMtu: async () => ({ value: 185 }),
    write: async (o) => void calls.push(['write', o.value]),
    writeWithoutResponse: async (o) => void calls.push(['writeWithoutResponse', o.value]),
    addListener: async (event) => {
      calls.push(['listen', event]);
      return { remove: async () => {} };
    },
  };
  const link = capacitorLink(plugin, 'ios');
  assert.deepEqual(await link.choose(), { id: 'E2C56DB5-DFFB-48D2', name: 'Printer001' });
  await new BlePrinters(link).send('E2C56DB5-DFFB-48D2', Uint8Array.of(0x1b, 0x40));
  assert.deepEqual(calls, [
    ['initialize', { androidNeverForLocation: true }],
    ['getDevices', { deviceIds: ['E2C56DB5-DFFB-48D2'] }],
    ['listen', 'disconnected|E2C56DB5-DFFB-48D2'],
    ['connect', { deviceId: 'E2C56DB5-DFFB-48D2', timeout: 10000 }],
    ['write', '1b40'],
  ]);

  const cancelled = capacitorLink({ ...plugin, requestDevice: async () => { throw new Error('requestDevice cancelled.'); } }, 'android');
  assert.equal(await cancelled.choose(), null);
});

/** Web Bluetooth as Chrome and the desktop app give it. */
function fakeWebBluetooth() {
  const written: number[][] = [];
  const device = Object.assign(new EventTarget(), {
    id: 'page-id-1',
    name: 'BlueTooth Printer',
    gatt: {
      connected: false,
      connect: async () => device.gatt,
      disconnect: () => {},
      getPrimaryServices: async () => [{
        uuid: PRINTER_SERVICES[0]!,
        getCharacteristics: async () => [{
          uuid: '00002af1-0000-1000-8000-00805f9b34fb',
          properties: { write: true, writeWithoutResponse: true },
          writeValueWithResponse: async (d: BufferSource) => void written.push(Array.from(new Uint8Array(d as ArrayBuffer))),
          writeValueWithoutResponse: async () => assert.fail('with a response when the printer offers it'),
        }],
      }],
    },
  }) as WebBluetoothDevice;
  let requests = 0;
  const bluetooth: WebBluetooth = {
    requestDevice: async (o) => {
      requests++;
      assert.ok(o.acceptAllDevices && o.optionalServices.includes(PRINTER_SERVICES[0]!));
      return device;
    },
  };
  return { bluetooth, written, requests: () => requests };
}

test('Chrome: the printer chosen is reached by its page id', async () => {
  const f = fakeWebBluetooth();
  const printers = new BlePrinters(webLink(f.bluetooth));
  const chosen = await printers.choose();
  assert.deepEqual(chosen, { id: 'page-id-1', name: 'BlueTooth Printer' });
  await printers.send('page-id-1', Uint8Array.of(0x1b, 0x40, 0x41));
  assert.deepEqual(f.written, [[0x1b, 0x40, 0x41]]);
  // After a reload Chrome may have forgotten it: say so rather than print nowhere.
  await assert.rejects(new BlePrinters(webLink(f.bluetooth)).send('page-id-1', Uint8Array.of(1)), /forgotten it/);
});

test('the desktop app: the printer is kept by its address, and found again after a restart', async () => {
  const f = fakeWebBluetooth();
  const g = globalThis as unknown as { window?: { __tillBluetoothFind?: (a: string) => Promise<boolean> } };
  g.window = {};
  try {
    const finds: string[] = [];
    const desktop = {
      chosen: async () => 'DC:0D:30:12:34:56',
      find: async (address: string) => {
        finds.push(address);
        return g.window!.__tillBluetoothFind!(address);
      },
    };
    assert.deepEqual(await new BlePrinters(webLink(f.bluetooth, desktop)).choose(), { id: 'DC:0D:30:12:34:56', name: 'BlueTooth Printer' });
    // A new session (the app restarted): the till asks the app to find it, then prints.
    const later = new BlePrinters(webLink(f.bluetooth, desktop));
    await later.send('DC:0D:30:12:34:56', Uint8Array.of(7));
    assert.deepEqual(finds, ['DC:0D:30:12:34:56']);
    assert.equal(f.requests(), 2);
    assert.deepEqual(f.written, [[7]]);
    await assert.rejects(new BlePrinters(webLink(f.bluetooth, { ...desktop, find: async () => false })).send('11:22', Uint8Array.of(1)), /not in range/);
  } finally {
    delete g.window;
  }
});

test('computers: only real serial ports are written to', () => {
  assert.ok(serial.isSerialPath('COM5', 'win32'));
  assert.ok(serial.isSerialPath('com12', 'win32'));
  for (const bad of ['C:\\Windows\\win.ini', 'COM5:\\x', '\\\\.\\PIPE\\x', 'LPT1', 'COM']) assert.equal(serial.isSerialPath(bad, 'win32'), false, bad);
  assert.ok(serial.isSerialPath('/dev/cu.MTP-II-SerialPort', 'darwin'));
  assert.equal(serial.isSerialPath('/dev/cu.Bluetooth-Incoming-Port', 'darwin'), false);
  assert.equal(serial.isSerialPath('/dev/disk0', 'darwin'), false);
  assert.equal(serial.isSerialPath('/dev/cu.../../etc/passwd', 'darwin'), false);
  assert.ok(serial.isSerialPath('/dev/rfcomm0', 'linux'));
  assert.ok(serial.isSerialPath('/dev/ttyUSB1', 'linux'));
  assert.equal(serial.isSerialPath('/dev/sda', 'linux'), false);
});

test('Windows: a paired printer by its name and outgoing port; the incoming port left out', () => {
  const answer = JSON.stringify({
    ports: [
      { name: 'Standard Serial over Bluetooth link (COM4)', id: 'BTHENUM\\{00001101-0000-1000-8000-00805F9B34FB}_LOCALMFG&0000\\7&2A0B4AF4&0&000000000000_00000000' },
      { name: 'Standard Serial over Bluetooth link (COM5)', id: 'BTHENUM\\{00001101-0000-1000-8000-00805F9B34FB}_LOCALMFG&000F\\7&2A0B4AF4&0&DC0D30123456_C00000000' },
      { name: 'USB-SERIAL CH340 (COM3)', id: 'USB\\VID_1A86&PID_7523\\5&1A2B3C' },
    ],
    devices: [
      { name: 'MTP-II', id: 'BTHENUM\\DEV_DC0D30123456\\7&1F2E3D4C&0&BLUETOOTHDEVICE_DC0D30123456' },
      { name: 'Galaxy Buds', id: 'BTHENUM\\DEV_112233445566\\7&0&BLUETOOTHDEVICE_112233445566' },
    ],
  });
  assert.deepEqual(serial.parseWindowsPorts(answer), [
    { name: 'MTP-II', address: 'COM5', bluetooth: true },
    { name: 'USB-SERIAL CH340', address: 'COM3', bluetooth: false },
  ]);
  // PowerShell gives a lone object rather than a list of one; nothing at all on a computer without ports.
  assert.deepEqual(serial.parseWindowsPorts(JSON.stringify({ ports: { name: 'Communications Port (COM1)', id: 'ACPI\\PNP0501\\0' }, devices: [] })), [{ name: 'Communications Port', address: 'COM1', bluetooth: false }]);
  assert.deepEqual(serial.parseWindowsPorts(''), []);
});

test('Mac and Linux: serial ports from /dev', () => {
  assert.deepEqual(serial.unixPorts('darwin', ['cu.Bluetooth-Incoming-Port', 'cu.MTP-II-SerialPort', 'cu.usbserial-1410', 'tty.MTP-II-SerialPort', 'disk0']), [
    { name: 'MTP II', address: '/dev/cu.MTP-II-SerialPort', bluetooth: true },
    { name: 'usbserial 1410', address: '/dev/cu.usbserial-1410', bluetooth: false },
  ]);
  assert.deepEqual(serial.unixPorts('linux', ['ttyS0', 'ttyUSB0', 'rfcomm0', 'sda']).map((p) => p.address), ['/dev/rfcomm0', '/dev/ttyUSB0']);
});
