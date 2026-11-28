/**
 * Classic Bluetooth receipt printers on a computer, through the serial port the computer makes for
 * them once paired: Windows gives each paired printer a COM port ("Standard Serial over Bluetooth
 * link"), macOS a /dev/cu.<name> file, Linux /dev/rfcomm<n> (after `rfcomm bind`). Printers on a USB
 * serial cable show up the same way (/dev/ttyUSB0, COM3).
 *
 * Writing to the port opens the Bluetooth link; no driver and no native module needed. Only real
 * serial ports can be written to: the path is checked against what each system names them.
 */

const fs = require('node:fs');
const { execFile } = require('node:child_process');

/** What a serial port is called on each system; anything else is refused. */
function isSerialPath(path, platform = process.platform) {
  const p = String(path);
  if (platform === 'win32') return /^COM\d{1,3}$/i.test(p);
  if (platform === 'darwin') return /^\/dev\/cu\.[\w.-]{1,64}$/.test(p) && !/Bluetooth-Incoming-Port|debug-console/.test(p);
  return /^\/dev\/(rfcomm|ttyUSB|ttyACM)\d{1,3}$/.test(p);
}

// Windows: every serial port with its device id, and the names of the Bluetooth devices, by address.
const WINDOWS_QUERY = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "$ports = @(Get-CimInstance Win32_PnPEntity -Filter \"Name LIKE '%(COM%'\" | ForEach-Object { @{ name = $_.Name; id = $_.PNPDeviceID } })",
  "$devices = @(Get-PnpDevice -Class Bluetooth | Where-Object { $_.InstanceId -like 'BTHENUM\\DEV_*' } | ForEach-Object { @{ name = $_.FriendlyName; id = $_.InstanceId } })",
  'ConvertTo-Json -Compress -Depth 3 @{ ports = $ports; devices = $devices }',
].join('; ');

/**
 * The ports in what Windows answered. A paired printer has two Bluetooth ports: the outgoing one
 * carries the printer's address in its id; the incoming one (address all zeros) is for devices that
 * call the computer, never a printer.
 */
function parseWindowsPorts(json) {
  let data;
  try {
    data = JSON.parse(json);
  } catch {
    return [];
  }
  const names = new Map();
  for (const d of [data?.devices ?? []].flat()) {
    const address = /DEV_([0-9A-F]{12})/i.exec(String(d?.id ?? ''))?.[1]?.toUpperCase();
    if (address && d.name) names.set(address, String(d.name));
  }
  const ports = [];
  for (const p of [data?.ports ?? []].flat()) {
    const name = String(p?.name ?? '');
    const id = String(p?.id ?? '');
    const port = /\((COM\d{1,3})\)/i.exec(name)?.[1]?.toUpperCase();
    if (!port) continue;
    if (/^BTHENUM\\/i.test(id)) {
      const address = /&([0-9A-F]{12})_/i.exec(id)?.[1]?.toUpperCase();
      if (!address || /^0+$/.test(address)) continue;
      ports.push({ name: names.get(address) ?? 'Bluetooth printer', address: port, bluetooth: true });
    } else {
      ports.push({ name: name.replace(/\s*\(COM\d+\)\s*$/i, '') || port, address: port, bluetooth: false });
    }
  }
  return ports.sort((a, b) => Number(b.bluetooth) - Number(a.bluetooth) || a.address.localeCompare(b.address, 'en', { numeric: true }));
}

/** The serial ports on a Mac or Linux computer, from /dev. */
function unixPorts(platform = process.platform, entries = safeReaddir('/dev')) {
  return entries
    .map((e) => `/dev/${e}`)
    .filter((p) => isSerialPath(p, platform))
    .map((p) => {
      const base = p.slice(5);
      const bluetooth = platform === 'darwin' ? !/usb/i.test(base) : base.startsWith('rfcomm');
      return { name: platform === 'darwin' ? base.replace(/^cu\./, '').replace(/-SerialPort$/, '').replace(/[-_]/g, ' ') : base, address: p, bluetooth };
    })
    .sort((a, b) => Number(b.bluetooth) - Number(a.bluetooth) || a.address.localeCompare(b.address));
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** The printers this computer reaches by serial port, paired Bluetooth printers first. */
function listSerialPrinters() {
  if (process.platform !== 'win32') return Promise.resolve(unixPorts());
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY], { windowsHide: true, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      resolve(error ? [] : parseWindowsPorts(stdout));
    });
  });
}

/**
 * Write the bytes to the port and close it. A printer that is off or out of range leaves the
 * system waiting for the link, so give up after a while rather than hold the till.
 */
async function sendToSerial(path, data, timeoutMs = 20_000) {
  if (!isSerialPath(path)) throw new Error('Choose the Bluetooth printer again');
  if (!(data instanceof Uint8Array) || data.length === 0 || data.length > 4 * 1024 * 1024) throw new Error('Nothing to print');
  const file = process.platform === 'win32' ? `\\\\.\\${path.toUpperCase()}` : path;
  let timer;
  const write = (async () => {
    const handle = await fs.promises.open(file, 'w');
    try {
      await handle.write(Buffer.from(data));
    } finally {
      await handle.close();
    }
  })();
  try {
    await Promise.race([
      write,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
  } catch (e) {
    const code = e && e.code;
    if (e.message === 'timeout') throw new Error(`No answer from the printer on ${path}. Is it on, in range and paired with this computer?`);
    if (code === 'ENOENT') throw new Error(`${path} is gone. Pair the printer again, then choose it again in Devices.`);
    if (code === 'EBUSY' || code === 'EACCES' || code === 'EPERM') throw new Error(`${path} is in use by another program, or the printer is out of reach.`);
    throw new Error(`Could not print on ${path}: ${e.message}`);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { isSerialPath, parseWindowsPorts, unixPorts, listSerialPrinters, sendToSerial };
