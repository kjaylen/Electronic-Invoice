/**
 * Bluetooth LE receipt printers, the same way on every till: the Android and iOS apps (through the
 * BluetoothLe plugin), the desktop app and Chrome (through Web Bluetooth).
 *
 * A BLE printer has no standard "print" service: each maker puts a writable characteristic under a
 * service of its own, and takes the same ESC/POS bytes there that a network printer takes on port
 * 9100. So the till connects, looks for a known printer service (or else any writable
 * characteristic), and writes the receipt in pieces the link can carry.
 *
 * Classic Bluetooth printers (paired in the system's settings) are reached another way: the Android
 * app over the serial port profile, the desktop app through the serial port the system makes for them.
 *
 * No imports from Capacitor here: the platform hands the plugin in, and the tests a fake.
 */

/** Services receipt printers write ESC/POS to, most common first. */
export const PRINTER_SERVICES = [
  '000018f0-0000-1000-8000-00805f9b34fb', // most portable thermal printers (characteristic 2af1)
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2', // Xprinter and many counter printers
  '49535343-fe7d-4aa5-8fa9-9fafd205e455', // Microchip transparent UART modules
  '0000ff00-0000-1000-8000-00805f9b34fb',
  '0000ffe0-0000-1000-8000-00805f9b34fb', // HM-10 style modules
  '0000fee7-0000-1000-8000-00805f9b34fb',
  '0000ae30-0000-1000-8000-00805f9b34fb',
  '0000ae00-0000-1000-8000-00805f9b34fb',
];

/** Services every device has, never where a printer takes data. */
const GENERIC = /^0000(1800|1801|180a|180f|1805|fe59)-0000-1000-8000-00805f9b34fb$/;

export interface GattCharacteristic { uuid: string; properties: { write?: boolean; writeWithoutResponse?: boolean } }
export interface GattService { uuid: string; characteristics: GattCharacteristic[] }
export interface PrintChannel { service: string; characteristic: string; withResponse: boolean }

/** A Bluetooth device the till found. `id` is what reaches it again (an address, or the system's id). */
export interface BleDevice { id: string; name: string }

/** What a platform gives: the few GATT operations printing needs. */
export interface BleLink {
  /** Let the person choose a nearby device (null if they cancel). */
  choose(): Promise<BleDevice | null>;
  connect(id: string, onDisconnect: () => void): Promise<void>;
  services(id: string): Promise<GattService[]>;
  /** The largest piece one write carries, when the link can tell. */
  maxWrite(id: string): Promise<number | null>;
  write(id: string, channel: PrintChannel, data: Uint8Array): Promise<void>;
  disconnect(id: string): Promise<void>;
}

const uuid = (u: string) => {
  const s = u.toLowerCase();
  return /^[0-9a-f]{4}$/.test(s) ? `0000${s}-0000-1000-8000-00805f9b34fb` : s;
};

/** Where to write: a known printer service first, else the first writable characteristic outside the generic ones. */
export function findPrintChannel(services: GattService[]): PrintChannel | null {
  const writable = (c: GattCharacteristic) => Boolean(c.properties.write || c.properties.writeWithoutResponse);
  const ranked = [...services].map((s) => ({ ...s, uuid: uuid(s.uuid) })).filter((s) => !GENERIC.test(s.uuid)).sort((a, b) => rank(a.uuid) - rank(b.uuid));
  for (const s of ranked) {
    const c = s.characteristics.find(writable);
    // With a response when the printer offers it: it then tells the till when it has room for more.
    if (c) return { service: s.uuid, characteristic: uuid(c.uuid), withResponse: Boolean(c.properties.write) };
  }
  return null;
}
const rank = (service: string) => {
  const i = PRINTER_SERVICES.indexOf(service);
  return i < 0 ? PRINTER_SERVICES.length : i;
};

/** The receipt in pieces of at most `size` bytes. */
export function chunks(data: Uint8Array, size: number): Uint8Array[] {
  const n = Math.max(1, Math.floor(size));
  const out: Uint8Array[] = [];
  for (let i = 0; i < data.length; i += n) out.push(data.subarray(i, i + n));
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Sends ESC/POS bytes to BLE printers. Keeps each printer connected between receipts (connecting
 * takes a second or two), one receipt at a time per printer, and connects again once if the link
 * dropped since the last one.
 */
export class BlePrinters {
  private connected = new Map<string, PrintChannel & { size: number }>();
  private queue = new Map<string, Promise<unknown>>();

  private link: BleLink;
  private options: { pauseMs?: number };

  constructor(link: BleLink, options: { pauseMs?: number } = {}) {
    this.link = link;
    this.options = options;
  }

  choose(): Promise<BleDevice | null> {
    return this.link.choose();
  }

  send(id: string, data: Uint8Array): Promise<void> {
    const previous = this.queue.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => this.sendNow(id, data));
    this.queue.set(id, next);
    return next;
  }

  private async open(id: string) {
    const known = this.connected.get(id);
    if (known) return known;
    await this.link.connect(id, () => this.connected.delete(id));
    const channel = findPrintChannel(await this.link.services(id));
    if (!channel) {
      await this.link.disconnect(id).catch(() => {});
      throw new Error('This Bluetooth device does not take print jobs. Choose the printer itself.');
    }
    const max = await this.link.maxWrite(id).catch(() => null);
    // 20 bytes is what every BLE link carries; most printers take far more in one write.
    const size = Math.min(channel.withResponse ? 512 : 180, Math.max(20, max ?? (channel.withResponse ? 180 : 20)));
    const open = { ...channel, size };
    this.connected.set(id, open);
    return open;
  }

  private async sendNow(id: string, data: Uint8Array) {
    for (let attempt = 0; ; attempt++) {
      let open: PrintChannel & { size: number };
      try {
        open = await this.open(id);
      } catch (e) {
        throw new Error(`Could not reach the Bluetooth printer. Is it on and close by? (${message(e)})`);
      }
      try {
        for (const piece of chunks(data, open.size)) {
          await this.link.write(id, open, piece);
          // Without responses nothing slows the till down to the printer's pace: leave it time to print.
          if (!open.withResponse) await sleep(this.options.pauseMs ?? 15);
        }
        return;
      } catch (e) {
        this.connected.delete(id);
        await this.link.disconnect(id).catch(() => {});
        // The printer was turned off and on, or walked out of range and back, since the last receipt.
        if (attempt === 0) continue;
        throw new Error(`The Bluetooth printer stopped answering. (${message(e)})`);
      }
    }
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ---------- the apps (Capacitor's BluetoothLe plugin) ----------

/** The native side of @capacitor-community/bluetooth-le, as the apps register it. */
export interface BluetoothLePlugin {
  initialize(o?: { androidNeverForLocation?: boolean }): Promise<void>;
  requestDevice(o?: { optionalServices?: string[] }): Promise<{ deviceId: string; name?: string }>;
  getDevices?(o: { deviceIds: string[] }): Promise<{ devices: Array<{ deviceId: string }> }>;
  connect(o: { deviceId: string; timeout?: number }): Promise<void>;
  disconnect(o: { deviceId: string }): Promise<void>;
  getServices(o: { deviceId: string }): Promise<{ services: GattService[] }>;
  getMtu?(o: { deviceId: string }): Promise<{ value: number }>;
  write(o: { deviceId: string; service: string; characteristic: string; value: string }): Promise<void>;
  writeWithoutResponse(o: { deviceId: string; service: string; characteristic: string; value: string }): Promise<void>;
  addListener(event: string, fn: (data: unknown) => void): Promise<{ remove(): Promise<void> }>;
}

/** Bytes as the plugin takes them on Android and iOS: hex. */
export const toHex = (data: Uint8Array) => Array.from(data, (b) => b.toString(16).padStart(2, '0')).join('');

export function capacitorLink(plugin: BluetoothLePlugin, os: 'android' | 'ios'): BleLink {
  let ready: Promise<void> | null = null;
  // Android: no location permission needed for finding printers (the app declares it never locates).
  const init = () => (ready ??= plugin.initialize({ androidNeverForLocation: true }).catch((e) => {
    ready = null;
    throw e;
  }));
  const listeners = new Map<string, { remove(): Promise<void> }>();
  return {
    async choose() {
      await init();
      try {
        const d = await plugin.requestDevice({ optionalServices: PRINTER_SERVICES });
        return { id: d.deviceId, name: d.name?.trim() || 'Bluetooth printer' };
      } catch (e) {
        if (/cancel/i.test(message(e))) return null;
        throw e;
      }
    },
    async connect(id, onDisconnect) {
      await init();
      // iOS knows a printer from an earlier session only once asked for it by its id.
      if (os === 'ios') await plugin.getDevices?.({ deviceIds: [id] });
      await listeners.get(id)?.remove();
      listeners.set(id, await plugin.addListener(`disconnected|${id}`, onDisconnect));
      await plugin.connect({ deviceId: id, timeout: 10_000 });
    },
    services: async (id) => (await plugin.getServices({ deviceId: id })).services,
    async maxWrite(id) {
      // The link's MTU less the three bytes of the write's own header.
      const mtu = plugin.getMtu ? (await plugin.getMtu({ deviceId: id })).value : 0;
      return mtu > 23 ? mtu - 3 : null;
    },
    write: (id, ch, data) => (ch.withResponse ? plugin.write : plugin.writeWithoutResponse).call(plugin, { deviceId: id, service: ch.service, characteristic: ch.characteristic, value: toHex(data) }),
    disconnect: (id) => plugin.disconnect({ deviceId: id }),
  };
}

// ---------- the desktop app and Chrome (Web Bluetooth) ----------

interface WebCharacteristic {
  uuid: string;
  properties: { write: boolean; writeWithoutResponse: boolean };
  writeValueWithResponse(data: BufferSource): Promise<void>;
  writeValueWithoutResponse(data: BufferSource): Promise<void>;
}
interface WebService { uuid: string; getCharacteristics(): Promise<WebCharacteristic[]> }
interface WebGatt { connected: boolean; connect(): Promise<WebGatt>; disconnect(): void; getPrimaryServices(): Promise<WebService[]> }
export interface WebBluetoothDevice extends EventTarget { id: string; name?: string; gatt?: WebGatt }
export interface WebBluetooth {
  requestDevice(o: { acceptAllDevices: true; optionalServices: string[] }): Promise<WebBluetoothDevice>;
  getDevices?(): Promise<WebBluetoothDevice[]>;
}

/**
 * Web Bluetooth gives a device an id for this page only. The desktop app knows the device's
 * address, which lasts, and can find it again after a restart (`desktop`); in Chrome a printer
 * comes back only if Chrome remembers it (getDevices), or else is chosen again.
 */
export interface DesktopBluetooth {
  /** The address of the device chosen in the last choose(). */
  chosen(): Promise<string | null>;
  /** Look for a device by address, so this page can reach it again. */
  find(address: string): Promise<boolean>;
}

export function webLink(bluetooth: WebBluetooth, desktop?: DesktopBluetooth): BleLink {
  const devices = new Map<string, WebBluetoothDevice>();
  const writers = new Map<string, Map<string, WebCharacteristic>>();
  const request = () => bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: PRINTER_SERVICES });
  // The desktop app calls this (as if the person had clicked) to bring back a printer chosen before a restart.
  if (desktop && typeof window !== 'undefined') {
    (window as unknown as { __tillBluetoothFind?: (address: string) => Promise<boolean> }).__tillBluetoothFind = async (address) => {
      devices.set(address, await request());
      return true;
    };
  }
  const device = async (id: string) => {
    const known = devices.get(id);
    if (known) return known;
    if (desktop) {
      if (await desktop.find(id).catch(() => false)) {
        const found = devices.get(id);
        if (found) return found;
      }
      throw new Error('the printer is not in range');
    }
    const remembered = (await bluetooth.getDevices?.().catch(() => []))?.find((d) => d.id === id);
    if (remembered) {
      devices.set(id, remembered);
      return remembered;
    }
    throw new Error('this browser has forgotten it; choose it again in Devices');
  };
  return {
    async choose() {
      let d: WebBluetoothDevice;
      try {
        d = await request();
      } catch (e) {
        // Chrome: "User cancelled the requestDevice() chooser", or "Bluetooth adapter not available" when it is off.
        if (e instanceof Error && e.name === 'NotFoundError') {
          if (/cancel/i.test(e.message)) return null;
          throw new Error('Turn Bluetooth on, then try again');
        }
        throw e;
      }
      const id = (desktop && (await desktop.chosen())) || d.id;
      devices.set(id, d);
      return { id, name: d.name?.trim() || 'Bluetooth printer' };
    },
    async connect(id, onDisconnect) {
      const d = await device(id);
      if (!d.gatt) throw new Error('not a Bluetooth LE device');
      d.addEventListener('gattserverdisconnected', onDisconnect, { once: true });
      await d.gatt.connect();
    },
    async services(id) {
      const gatt = (await device(id)).gatt!;
      const found = new Map<string, WebCharacteristic>();
      const out: GattService[] = [];
      for (const s of await gatt.getPrimaryServices()) {
        const chars = await s.getCharacteristics().catch(() => [] as WebCharacteristic[]);
        for (const c of chars) found.set(`${uuid(s.uuid)}/${uuid(c.uuid)}`, c);
        out.push({ uuid: s.uuid, characteristics: chars.map((c) => ({ uuid: c.uuid, properties: { write: c.properties.write, writeWithoutResponse: c.properties.writeWithoutResponse } })) });
      }
      writers.set(id, found);
      return out;
    },
    // Web Bluetooth splits long writes with responses itself (up to 512 bytes); without, keep to the minimum.
    maxWrite: async () => null,
    async write(id, ch, data) {
      const c = writers.get(id)?.get(`${ch.service}/${ch.characteristic}`);
      if (!c) throw new Error('the printer’s connection was reset');
      const copy = new Uint8Array(data);
      await (ch.withResponse ? c.writeValueWithResponse(copy) : c.writeValueWithoutResponse(copy));
    },
    async disconnect(id) {
      devices.get(id)?.gatt?.disconnect();
    },
  };
}
