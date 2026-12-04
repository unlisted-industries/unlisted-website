// Label printer for the owner dashboard. Prints Bosta's airway bill, resized to the label, (Xprinter XP-P328B and similar 3-inch printers).
// Bluetooth and USB print straight from Chrome/Edge without a driver: each label is drawn
// on a canvas (so Arabic names print correctly) and sent as a 1-bit image in TSPL (sticker
// labels) or ESC/POS (receipt roll). "Computer printer" uses the installed Windows driver
// through the normal print dialog. Every successful print is counted on the server.
(() => {
  const dialog = document.querySelector('[data-printer-dialog]');
  if (!dialog) return;
  const form = dialog.querySelector('[data-printer-form]');
  const statusLine = dialog.querySelector('[data-printer-status]');
  const KEY = 'unlisted-printer';
  const DOTS_PER_MM = 8; // 203 dpi
  const MAX_DOTS = 832; // up to a 104 mm (4 inch) print head
  const BLE_SERVICES = [
    '000018f0-0000-1000-8000-00805f9b34fb', 'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
    '49535343-fe7d-4ae5-8fa9-9fafd205e455', '0000ff00-0000-1000-8000-00805f9b34fb',
    '0000ffe0-0000-1000-8000-00805f9b34fb', '0000fee7-0000-1000-8000-00805f9b34fb',
    '0000ae30-0000-1000-8000-00805f9b34fb', '0000ff80-0000-1000-8000-00805f9b34fb',
    '0000ae00-0000-1000-8000-00805f9b34fb', '0000ffb0-0000-1000-8000-00805f9b34fb',
  ];
  const USB_FILTERS = [{ classCode: 7 }, { vendorId: 0x0483 }, { vendorId: 0x1fc9 }, { vendorId: 0x0416 }, { vendorId: 0x28e9 }, { vendorId: 0x2d37 }, { vendorId: 0x6868 }];

  // The label is 75 x 124 mm. Saved values from older versions are replaced.
  const SIZE_VERSION = 2;
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const inApp = /FBAN|FBAV|Instagram|Telegram|WhatsApp|; wv\)|Line\//.test(ua);
  let settings = { mode: navigator.bluetooth || ios ? 'bluetooth' : 'system', paper: 'label', width: 75, height: 124, shift: 2.5, name: '', id: '', v: SIZE_VERSION };
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || '{}');
    if (saved.v !== SIZE_VERSION) { delete saved.width; delete saved.height; delete saved.paper; }
    Object.assign(settings, saved, { v: SIZE_VERSION });
    if (!['bluetooth', 'usb', 'system'].includes(settings.mode)) settings.mode = navigator.bluetooth || ios ? 'bluetooth' : 'system';
  } catch {}
  const direct = () => settings.mode === 'bluetooth' || settings.mode === 'usb';
  // iPhone Safari cannot reach Bluetooth printers; Bluefy (a browser that can) opens this same
  // page from a bluefy:// link. A ?print= list makes Bluefy show a one-tap Print button.
  const safariOnIphone = ios && !navigator.bluetooth;
  const bluefyLink = (ids) => {
    const url = new URL(location.href);
    url.searchParams.delete('print');
    if (ids?.length) url.searchParams.set('print', ids.join(','));
    return 'bluefy://open?url=' + encodeURIComponent(url.href);
  };
  if (safariOnIphone) {
    const box = document.createElement('div');
    box.className = 'bluefy-box';
    const open = document.createElement('a');
    open.className = 'button primary'; open.href = bluefyLink(); open.textContent = 'Open in Bluefy to print';
    const note = document.createElement('p');
    note.className = 'muted';
    note.textContent = 'iPhone Safari cannot print by Bluetooth. Print label opens this page in Bluefy, where it prints straight to the Xprinter.';
    box.append(note, open);
    statusLine.after(box);
  }
  const noBluetooth = () => ios
    ? 'Safari cannot print by Bluetooth. Tap "Open in Bluefy to print".'
    : inApp ? 'This page is open inside another app. Open it in Chrome (menu \u22ee \u2192 Open in Chrome), then connect.'
    : 'This browser cannot use Bluetooth. Open the dashboard in Chrome on Android or a computer, or choose "Computer printer".';
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch {} };
  let link = null; // { kind, name, write(bytes), close() }
  let showAll = false;
  let busy = false;

  // ---------- UI ----------
  const say = (text, error = false) => { statusLine.textContent = text; statusLine.classList.toggle('error', error); };
  const refresh = () => {
    const on = !direct() || Boolean(link);
    document.querySelectorAll('[data-printer-dot]').forEach((dot) => dot.classList.toggle('on', on));
    document.querySelectorAll('[data-printer-name]').forEach((el) => {
      el.textContent = settings.mode === 'system' ? 'Printer: computer' : link ? 'Printer: ' + link.name : settings.name ? 'Printer: ' + settings.name : 'Connect printer';
    });
    dialog.querySelector('[data-printer-forget]').hidden = !link && !settings.id;
    dialog.querySelector('[data-printer-connect]').textContent = !direct() ? 'Done' : link ? 'Change printer' : 'Connect printer';
    if (!busy) say(settings.mode === 'system' ? 'Prints through the computer driver. Pick the XP-P328B in the print window.'
      : settings.mode === 'bluetooth' && !navigator.bluetooth ? noBluetooth()
      : link ? 'Connected: ' + link.name + '.' : settings.name ? settings.name + ' \u2014 will reconnect when you print.' : 'Not connected.');
  };
  for (const name of ['mode', 'paper', 'width', 'height', 'shift']) {
    if (!form.elements[name]) continue;
    form.elements[name].value = settings[name];
    form.elements[name].addEventListener('change', () => {
      const value = form.elements[name].value;
      const num = value === '' || Number.isNaN(Number(value)) ? settings[name] : Number(value);
      settings[name] = name === 'width' || name === 'height' || name === 'shift' ? Math.min(Number(form.elements[name].max), Math.max(Number(form.elements[name].min), num)) : value;
      if (name === 'mode') { disconnect(); settings.name = ''; settings.id = ''; }
      save(); refresh();
    });
  }
  document.addEventListener('click', (event) => {
    if (event.target.closest('[data-printer-open]')) { refresh(); dialog.showModal(); }
  });
  dialog.querySelector('[data-printer-connect]').addEventListener('click', async () => {
    if (!direct()) { save(); refresh(); return dialog.close(); }
    let message = null;
    try { disconnect(); await connect(true); }
    catch (error) { message = problem(error); }
    refresh();
    if (message) say(message, true); else say('Connected: ' + link.name + '.');
  });
  dialog.querySelector('[data-printer-all]')?.addEventListener('click', async () => {
    showAll = true;
    let message = null;
    try { disconnect(); await connect(true); }
    catch (error) { message = problem(error); }
    showAll = false;
    refresh();
    if (message) say(message, true); else say('Connected: ' + link.name + '.');
  });
  dialog.querySelector('[data-printer-forget]').addEventListener('click', async () => {
    const device = link?.device;
    disconnect(); settings.name = ''; settings.id = ''; save();
    try { await device?.forget?.(); } catch {}
    refresh();
  });
  dialog.querySelector('[data-printer-test]').addEventListener('click', (event) => printLabels(null, event.currentTarget));

  // Printer check: each Bluetooth channel prints its number. Typing the number that came out
  // saves that channel. Small pieces are used, so it works with any phone/printer pairing.
  const check = dialog.querySelector('[data-printer-check]');
  const checkForm = dialog.querySelector('[data-printer-check-form]');
  check?.addEventListener('click', async () => {
    if (busy) return;
    busy = true; check.disabled = true;
    let message = null;
    try {
      if (settings.mode !== 'bluetooth') throw new Error('The printer check is for Bluetooth.');
      disconnect();
      delete settings.ble; save();
      say('Connecting…');
      await connect(true);
      const channels = link.channels.slice(0, 7);
      for (const [i, channel] of channels.entries()) {
        say('Checking ' + (i + 1) + ' of ' + channels.length + '…');
        try {
          await channel.write(ascii(`SIZE ${settings.width} mm,${settings.height} mm\r\nDIRECTION 1\r\nCLS\r\nTEXT 100,100,"3",0,4,4,"${i + 1}"\r\nPRINT 1,1\r\n`));
          await sleep(2500);
        } catch {}
      }
      checkForm.hidden = false;
      checkForm.dataset.channels = channels.map((c) => c.uuid).join(' ');
      report('check', { channels: channels.map((c) => c.uuid), replies: link.replies?.() || '' });
    } catch (error) { message = problem(error); }
    busy = false; check.disabled = false;
    refresh();
    say(message || 'Done. Type the number that printed, then Save.', Boolean(message));
  });
  checkForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    const code = String(checkForm.elements.code.value || '').trim();
    const list = (checkForm.dataset.channels || '').split(' ');
    const pick = list[Number(code) - 1];
    if (!/^\d$/.test(code) || !pick) return say('Type the number exactly as printed, like 2.', true);
    settings.ble = { key: link ? (link.device?.name || '') + '|' + link.id : '', channel: pick, size: 20, answer: 'chosen in check' };
    settings.paper = 'label';
    form.elements.paper.value = settings.paper;
    save(); disconnect(); checkForm.hidden = true;
    report('check-saved', { code, channel: pick });
    refresh();
    say('Saved. Print your label now.');
  });

  // ---------- Connections ----------
  function disconnect() {
    try { link?.close(); } catch {}
    link = null;
  }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // Sends printer details to the dashboard log so problems on the phone can be checked later.
  const report = (event, detail) => {
    try {
      const body = new URLSearchParams({ op: 'log', event, detail: JSON.stringify({ ...detail, ua: navigator.userAgent, mode: settings.mode, paper: settings.paper }).slice(0, 3000) });
      fetch('/admin/print-labels.json', { method: 'POST', body, credentials: 'same-origin' }).catch(() => {});
    } catch {}
  };

  async function connect(choose) {
    if (link) return link;
    if (settings.mode === 'bluetooth') link = await bluetooth(choose);
    else if (settings.mode === 'usb') link = await usb(choose);
    settings.name = link.name; settings.id = link.id; save(); refresh();
    return link;
  }

  async function bluetooth(choose) {
    if (!navigator.bluetooth) throw new Error(noBluetooth());
    let device = null;
    if (!choose && settings.id && navigator.bluetooth.getDevices) {
      device = (await navigator.bluetooth.getDevices()).find((d) => d.id === settings.id) ?? null;
    }
    let server = null;
    if (device) { try { server = await device.gatt.connect(); } catch { device = null; } }
    // Only show printers: Xprinter / 4Barcode names or printer services.
    const filters = [...['XP', 'Xp', 'xp', 'Xprinter', 'XPRINTER', 'Printer', 'PRINTER', 'P328', 'P3', '4B', '4b', '4BARCODE'].map((namePrefix) => ({ namePrefix })),
      ...BLE_SERVICES.map((id) => ({ services: [id] }))];
    device ??= await navigator.bluetooth.requestDevice(showAll ? { acceptAllDevices: true, optionalServices: BLE_SERVICES } : { filters, optionalServices: BLE_SERVICES });
    if (!server) {
      try { server = await device.gatt.connect(); }
      catch { await sleep(800); server = await device.gatt.connect(); }
    }
    // Some iPhone Bluetooth browsers (Bluefy) only answer lookups by service ID.
    let services = [];
    try { services = await server.getPrimaryServices(); } catch {}
    if (!services.length) for (const id of BLE_SERVICES) { try { services.push(await server.getPrimaryService(id)); } catch {} }
    // Bluefy reports short IDs ("2AF1"); compare full lower-case forms. Standard services
    // (device name, battery...) are skipped: writing labels there prints nothing.
    const full = (id) => { const v = String(id || '').toLowerCase(); return /^[0-9a-f]{4}$/.test(v) ? '0000' + v + '-0000-1000-8000-00805f9b34fb' : v; };
    const PRINT_CHARS = ['00002af1', '0000ff02', '49535343-8841', 'bef8d6c9', '0000eee1', '0000ffe1', '0000ae01', '0000ff82', '0000ffb2'];
    const STANDARD = /^0000(1800|1801|180a|180f|1805|180d|1812)-/;
    const writable = [], notifiers = [], seen = [];
    for (const service of services) {
      const sid = full(service.uuid);
      if (STANDARD.test(sid)) continue;
      let chars = [];
      try { chars = await service.getCharacteristics(); } catch { continue; }
      for (const c of chars) {
        const p = c.properties || {};
        const uuid = full(c.uuid);
        seen.push(sid.slice(4, 8) + '/' + uuid.slice(0, 8) + ':' + ['write', 'writeWithoutResponse', 'notify', 'indicate', 'read'].filter((k) => p[k]).map((k) => ({ write: 'w', writeWithoutResponse: 'wnr', notify: 'n', indicate: 'i', read: 'r' })[k]).join(','));
        if (p.write || p.writeWithoutResponse) writable.push({ c, uuid, service: sid });
        if (p.notify || p.indicate) notifiers.push({ c, uuid });
      }
    }
    const rank = ({ c, uuid, service }) => {
      const known = PRINT_CHARS.findIndex((x) => uuid.startsWith(x));
      if (known >= 0) return known;
      if (BLE_SERVICES.includes(service)) return 20;
      return 40 + (c.properties.writeWithoutResponse ? 0 : 1);
    };
    writable.sort((a, b) => rank(a) - rank(b));
    if (!writable.length) { device.gatt.disconnect(); throw new Error('This Bluetooth device is not a supported printer.'); }

    // Replies from the printer (status, model name) arrive on its notify channels.
    const heard = [];
    for (const { c, uuid } of notifiers) {
      try {
        c.addEventListener('characteristicvaluechanged', (event) => {
          const v = event.target.value;
          heard.push({ uuid, bytes: new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice() });
        });
        await withTimeout(c.startNotifications(), 2000);
      } catch {}
    }

    // Writer: BLE packets can carry only 20 bytes unless the phone and printer agreed on more,
    // and bigger writes are silently dropped on iPhone. Pieces are sent without waiting, and every
    // few pieces one write waits for the printer's receipt so nothing overflows.
    // Writer: pieces go out without waiting, and every 8th piece waits for the printer's receipt
    // so nothing overflows. If the printer stops taking data (paper/sensor error, red light),
    // printing stops with a clear message instead of loading forever.
    const STALL_MS = 20000;
    const stalled = () => { const e = new Error('The printer stopped taking the label. Check that the light is not red, there are labels, and the cover is closed. Press the printer button once (or turn it off and on), then print again.'); e.name = 'StallError'; return e; };
    const writer = (char, size) => {
      const p = char.properties || {};
      const fast = p.writeWithoutResponse && typeof char.writeValueWithoutResponse === 'function';
      let confirm = Boolean(p.write);
      const timed = (promise) => withTimeout(promise, STALL_MS).catch((error) => { throw error?.name === 'TimeoutError' ? stalled() : error; });
      const stats = { waits: 0, waitMs: 0, maxWait: 0 };
      const write = async (bytes, progress) => {
        let n = 0;
        for (let at = 0; at < bytes.length; n++) {
          const part = bytes.subarray(at, at + size);
          const sync = !fast || (confirm && n % 8 === 7);
          const t0 = Date.now();
          if (sync) {
            if (typeof char.writeValueWithResponse === 'function' && p.write) await timed(char.writeValueWithResponse(part));
            else await timed(char.writeValue(part));
            const waited = Date.now() - t0;
            stats.waits++; stats.waitMs += waited; stats.maxWait = Math.max(stats.maxWait, waited);
          } else {
            await timed(char.writeValueWithoutResponse(part));
            if (!confirm && n % 4 === 3) await sleep(size > 20 ? 30 : 12);
          }
          at += part.length;
          if (progress && n % 16 === 0) progress(at / bytes.length);
        }
        progress?.(1);
      };
      write.stats = () => { const out = { ...stats }; stats.waits = 0; stats.waitMs = 0; stats.maxWait = 0; return out; };
      return write;
    };

    // Find the channel the printer listens on and how big a piece may be: ask the printer for
    // its status and model on each channel, and keep the one that answers.
    const key = (device.name || '') + '|' + device.id;
    let chosen = null, size = 20, answer = '';
    const cached = settings.ble && settings.ble.key === key ? writable.find((w) => w.uuid === settings.ble.channel) : null;
    const ascii20 = (text) => new TextEncoder().encode(text);
    const replyText = () => heard.map((h) => Array.from(h.bytes, (b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '<' + b.toString(16).padStart(2, '0') + '>')).join('')).join(' | ');
    if (cached) { chosen = cached; size = settings.ble.size || 20; }
    else {
      for (const w of writable.slice(0, 7)) {
        heard.length = 0;
        const send = writer(w.c, 20);
        try {
          // No empty lines: some printers treat a blank line as "print the last label again".
          await send(Uint8Array.of(0x1b, 0x21, 0x3f)); // TSPL: status
          await send(ascii20('~!T\r\n')); // TSPL: model name
        } catch { continue; }
        await sleep(900);
        if (heard.length) { chosen = w; answer = replyText(); break; }
      }
      if (chosen) {
        // One 180-byte write: if the printer still answers, big pieces arrive whole.
        heard.length = 0;
        const big = ascii20('~!T\r\n'.repeat(36));
        try { await writer(chosen.c, 180)(big); } catch {}
        await sleep(1200);
        if (heard.reduce((n, h) => n + h.bytes.length, 0) >= 150) size = 180;
        settings.ble = { key, channel: chosen.uuid, size, answer: answer.slice(0, 60) };
        save();
      } else {
        chosen = (settings.channel && writable.find((w) => w.uuid === settings.channel)) || writable[0];
      }
    }
    // Ask the printer how it is (status + model) so problems show up in the log.
    const main = writer(chosen.c, size);
    // The printer answers "~!T" with its model name (e.g. 4B-2023PA). The Bluetooth module's own
    // notices ("AT+...", short binary codes) are not answers.
    const answered = () => heard.some((h) => { const t = String.fromCharCode(...h.bytes); return !/^AT\+/.test(t) && /[0-9A-Za-z]{3,}/.test(t); });
    const ask = async (bytes, ms) => {
      heard.length = 0;
      const t0 = Date.now();
      try { await withTimeout(main(bytes), Math.min(ms, 5000)); } catch { return { ok: false, reply: 'not taking data', ms: Date.now() - t0 }; }
      while (Date.now() - t0 < ms && !answered()) await sleep(100);
      const ok = answered();
      const reply = replyText(); heard.length = 0;
      return { ok, reply: reply || 'no reply', ms: Date.now() - t0 };
    };
    const status = await ask(ascii20('~!T\r\n'), 3000);
    report('connect', { name: device.name, chars: seen, chosen: chosen.uuid, size, answered: answer || (cached ? 'cached' : 'no reply'), from: cached ? 'saved' : 'probe', status });

    device.addEventListener('gattserverdisconnected', () => { if (link?.device === device) { link = null; refresh(); } }, { once: true });
    return {
      kind: 'bluetooth', device, id: device.id, name: device.name || 'Bluetooth printer',
      size,
      write: main,
      async ask(bytes, ms) { const r = await ask(bytes, ms); if (r.ok) this.okAt = Date.now(); return r; },
      okAt: status.ok ? Date.now() : 0,
      replies() { const text = replyText(); heard.length = 0; return text; },
      channels: writable.map(({ c, uuid }) => ({ uuid, write: writer(c, 20) })),
      close() { device.gatt.disconnect(); },
    };
  }
  function notReady(number) {
    const e = new Error((number ? 'Label ' + number + ' was sent but the printer did not confirm it. ' : 'The printer is not answering. ')
      + 'Hold the printer\u2019s FEED button for 3 seconds until it beeps and feeds a label, then tap Print again.');
    e.name = 'NotReadyError';
    return e;
  }
  function withTimeout(promise, ms) {
    let timer;
    return Promise.race([
      Promise.resolve(promise).finally(() => clearTimeout(timer)),
      new Promise((_, reject) => { timer = setTimeout(() => { const e = new Error('The printer did not answer.'); e.name = 'TimeoutError'; reject(e); }, ms); }),
    ]);
  }

  async function usb(choose) {
    if (!navigator.usb) throw new Error('This browser cannot use USB printers. Use Chrome or Edge, or choose "Computer printer".');
    let device = null;
    if (!choose) device = (await navigator.usb.getDevices()).find((d) => usbId(d) === settings.id) ?? null;
    device ??= await navigator.usb.requestDevice({ filters: USB_FILTERS });
    try {
      await device.open();
      if (!device.configuration) await device.selectConfiguration(1);
      let found = null;
      for (const iface of device.configuration.interfaces) {
        for (const alt of iface.alternates) {
          const out = alt.endpoints.find((e) => e.direction === 'out' && e.type === 'bulk');
          if (out) { found = { iface, alt, out }; break; }
        }
        if (found) break;
      }
      if (!found) throw new Error('No print channel on this USB device.');
      await device.claimInterface(found.iface.interfaceNumber);
      if (found.iface.alternates.length > 1) await device.selectAlternateInterface(found.iface.interfaceNumber, found.alt.alternateSetting);
      return {
        kind: 'usb', device, id: usbId(device), name: device.productName || 'USB printer',
        async write(bytes) {
          for (let at = 0; at < bytes.length; at += 16384) await device.transferOut(found.out.endpointNumber, bytes.subarray(at, at + 16384));
        },
        close() { device.close().catch(() => {}); },
      };
    } catch (error) {
      try { await device.close(); } catch {}
      if (/access|denied|claim|security/i.test(String(error?.message))) {
        throw new Error('Windows is holding this USB printer for its driver. Choose "Computer printer" (uses the driver), or connect by Bluetooth.');
      }
      throw error;
    }
  }
  const usbId = (d) => [d.vendorId, d.productId, d.serialNumber || ''].join(':');

  function problem(error) {
    if (error?.name === 'NotFoundError' && settings.mode === 'bluetooth') return 'Printer not found. Turn it on, close the 4Barcode app, and in iPhone Settings \u2192 Bluetooth tap \u24d8 next to the printer \u2192 Forget. Then try again.';
    if (error?.name === 'NotFoundError') return settings.mode === 'usb'
      ? 'No USB printer found. When the Xprinter driver is installed on Windows, the browser cannot see the printer by USB: choose "Computer printer (driver)" instead.'
      : 'No printer chosen. Turn the printer on (blue light), then press Connect and pick it from the list.';
    if (error?.name === 'SecurityError') return 'The browser blocked the printer. Press the button again.';
    if (error?.name === 'NetworkError') return 'Lost the printer. Check it is on and close by, then try again.';
    return error?.message || 'The printer did not respond.';
  }

  // ---------- Label drawing ----------
  const FONT = '"Segoe UI", Tahoma, "Noto Sans Arabic", Arial, sans-serif';
  const egp = (n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 }) + ' EGP';
  const day = (s) => new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'Africa/Cairo' }).format(s * 1000);

  function wrap(ctx, text, width, max) {
    const words = String(text || '').split(/\s+/).filter(Boolean);
    const lines = [];
    let line = '';
    for (const word of words) {
      const next = line ? line + ' ' + word : word;
      if (ctx.measureText(next).width <= width || !line) line = next;
      else { lines.push(line); line = word; }
    }
    if (line) lines.push(line);
    if (lines.length > max) { lines.length = max; lines[max - 1] += '\u2026'; }
    return lines;
  }

  // Returns a canvas. height = null means "as tall as the content" (receipt roll).
  function draw(label, widthDots, heightDots) {
    const barcode = label.tracking ? code128(label.tracking) : null;
    const attempt = (scale, ctx) => {
      const pad = 14, w = widthDots - pad * 2;
      const ops = [];
      let y = pad;
      const font = (size, bold) => { ctx.font = (bold ? '700 ' : '400 ') + Math.round(size * scale) + 'px ' + FONT; return Math.round(size * scale * 1.22); };
      const text = (size, bold, value, maxLines = 3, align = 'left') => {
        const lh = font(size, bold);
        const rtl = /[\u0600-\u06ff]/.test(String(value)) && align === 'left';
        for (const line of wrap(ctx, value, w, maxLines)) {
          const f = ctx.font; const yy = y;
          ops.push((c) => { c.font = f; c.direction = rtl ? 'rtl' : 'ltr'; c.textAlign = rtl ? 'right' : align; c.fillText(line, rtl || align === 'right' ? pad + w : pad, yy + lh * 0.82); c.direction = 'ltr'; });
          y += lh;
        }
      };
      const rule = () => { y += 6; const yy = y; ops.push((c) => c.fillRect(pad, yy, w, 3)); y += 10; };
      // Header: brand and order number.
      const head = font(30, true);
      const brand = ctx.font;
      const num = font(44, true);
      const numFont = ctx.font;
      const yy = y;
      ops.push((c) => { c.font = brand; c.textAlign = 'left'; c.fillText('UNLISTED\u2122', pad, yy + head * 0.82 + (num - head)); c.font = numFont; c.textAlign = 'right'; c.fillText(label.number, pad + w, yy + num * 0.82); });
      y += num + 2;
      text(20, false, day(label.date) + (label.method ? ' \u00b7 ' + label.method : ''), 1);
      rule();
      text(36, true, label.name, 2);
      text(34, true, label.phone, 1);
      text(26, false, label.address, 4);
      text(28, true, [label.city, label.governorate].filter(Boolean).join(' \u00b7 '), 2);
      rule();
      const items = label.items.length ? label.items : [{ quantity: '', title: '\u2014', size: '' }];
      const shown = items.slice(0, 6);
      for (const item of shown) text(24, false, (item.quantity ? item.quantity + ' \u00d7 ' : '') + item.title + (item.size ? ' \u2014 ' + item.size : ''), 2);
      if (items.length > shown.length) text(22, false, '+ ' + (items.length - shown.length) + ' more', 1);
      // Amount to collect, in a black box.
      y += 8;
      const boxH = font(34, true) + 12;
      const boxFont = ctx.font;
      const amount = label.cod > 0 ? 'COLLECT ' + egp(label.cod) : label.paid ? 'PAID \u2014 COLLECT 0' : 'COLLECT 0';
      const by = y;
      ops.push((c) => { c.fillRect(pad, by, w, boxH); c.fillStyle = '#fff'; c.font = boxFont; c.textAlign = 'center'; c.fillText(amount, pad + w / 2, by + boxH * 0.72); c.fillStyle = '#000'; });
      y += boxH + 10;
      // Barcode of the courier tracking number.
      let barH = 0;
      if (barcode) {
        const module = Math.max(1, Math.min(3, Math.floor(w / barcode.modules)));
        const bw = module * barcode.modules;
        const bh = Math.round(70 * Math.max(scale, 0.8));
        const tl = font(22, true);
        const tf = ctx.font;
        barH = bh + tl + 8;
        ops.push((c, top) => {
          let x = pad + Math.floor((w - bw) / 2);
          for (const [i, width] of barcode.widths.entries()) { if (i % 2 === 0) c.fillRect(x, top, width * module, bh); x += width * module; }
          c.font = tf; c.textAlign = 'center'; c.fillText(label.tracking, pad + w / 2, top + bh + tl * 0.9);
        });
      }
      return { ops, height: y + barH + pad, barH, pad };
    };
    const probe = document.createElement('canvas').getContext('2d');
    let scale = 1, plan = attempt(scale, probe);
    while (heightDots && plan.height > heightDots && scale > 0.55) { scale -= 0.06; plan = attempt(scale, probe); }
    const canvas = document.createElement('canvas');
    canvas.width = widthDots;
    canvas.height = heightDots || plan.height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.fillStyle = '#000';
    const barTop = canvas.height - plan.pad - plan.barH;
    plan.ops.forEach((op) => op(ctx, barTop));
    return canvas;
  }

  // Code 128 (set C for even-length digits, set B otherwise).
  const C128 = '212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 113222 123122 123221 223211 221132 221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 114131 311141 411131 211412 211214 211232'.split(' ');
  function code128(value) {
    const text = String(value).replace(/[^\x20-\x7e]/g, '');
    if (!text) return null;
    const codes = [];
    if (/^\d+$/.test(text) && text.length % 2 === 0) { codes.push(105); for (let i = 0; i < text.length; i += 2) codes.push(Number(text.slice(i, i + 2))); }
    else { codes.push(104); for (const ch of text) codes.push(ch.charCodeAt(0) - 32); }
    codes.push(codes.reduce((sum, code, i) => sum + code * (i || 1), 0) % 103);
    const widths = codes.flatMap((code) => [...C128[code]].map(Number)).concat([2, 3, 3, 1, 1, 1, 2]);
    return { widths, modules: widths.reduce((a, b) => a + b, 0) + 20 };
  }

  // ---------- Printer commands ----------
  const ascii = (s) => new TextEncoder().encode(s);
  function bits(canvas, blackIsOne) {
    const { width, height } = canvas;
    const data = canvas.getContext('2d').getImageData(0, 0, width, height).data;
    const row = Math.ceil(width / 8);
    const out = new Uint8Array(row * height);
    if (!blackIsOne) out.fill(0xff);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const dark = data[i] * 0.3 + data[i + 1] * 0.59 + data[i + 2] * 0.11 < 150;
      if (!dark) continue;
      const at = y * row + (x >> 3), bit = 0x80 >> (x & 7);
      out[at] = blackIsOne ? out[at] | bit : out[at] & ~bit;
    }
    return { out, row, height };
  }
  const join = (parts) => { const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { all.set(p, at); at += p.length; } return all; };

  function tspl(canvas) {
    const { out, row, height } = bits(canvas, false); // TSPL: 0 = print
    // Send only the part of the label that has ink: less to send over Bluetooth.
    let top = height, bottom = -1, left = row, right = -1;
    for (let y = 0; y < height; y++) for (let x = 0; x < row; x++) {
      if (out[y * row + x] === 0xff) continue;
      if (y < top) top = y; if (y > bottom) bottom = y; if (x < left) left = x; if (x > right) right = x;
    }
    // No GAP command: the printer keeps the gap it measured for this roll (FEED-button calibration),
    // so a wrong guess can't make it lose track of the labels.
    const head = `SIZE ${settings.width} mm,${settings.height} mm\r\nDIRECTION 1\r\nREFERENCE 0,0\r\nDENSITY 10\r\nCLS\r\n`;
    if (bottom < 0) return ascii(head + 'PRINT 1,1\r\n');
    const w = right - left + 1, h = bottom - top + 1;
    const box = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) box.set(out.subarray((top + y) * row + left, (top + y) * row + left + w), y * w);
    return join([ascii(head + `BITMAP ${left * 8},${top},${w},${h},0,`), box, ascii('\r\nPRINT 1,1\r\n')]);
  }
  function escpos(canvas) {
    const { out, row, height } = bits(canvas, true); // ESC/POS: 1 = print
    const parts = [Uint8Array.of(0x1b, 0x40)];
    for (let y = 0; y < height; y += 128) {
      const rows = Math.min(128, height - y);
      parts.push(Uint8Array.of(0x1d, 0x76, 0x30, 0, row & 255, row >> 8, rows & 255, rows >> 8), out.subarray(y * row, (y + rows) * row));
    }
    parts.push(Uint8Array.of(0x1b, 0x64, 4));
    return join(parts);
  }

  // The printer's first dot sits a little inside the label's left edge (about 2.5 mm on the
  // 4B-2023PA), so the image is made that much narrower and starts at the printer's first dot.
  const shiftDots = () => (direct() ? Math.round((Number(settings.shift) || 0) * DOTS_PER_MM) : 0);
  const targetSize = () => [direct() ? Math.min(MAX_DOTS, settings.width * DOTS_PER_MM) - shiftDots() : settings.width * DOTS_PER_MM, settings.height * DOTS_PER_MM];

  // Bosta's airway bill: render the PDF, trim the white border, and fit it to the label.
  let pdfjs = null;
  async function awbCanvases(base64) {
    pdfjs ??= await import('/admin/pdfjs/pdf.min.mjs').then((m) => { m.GlobalWorkerOptions.workerSrc = '/admin/pdfjs/pdf.worker.min.mjs'; return m; });
    const data = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const task = pdfjs.getDocument({ data, isEvalSupported: false, standardFontDataUrl: '/admin/pdfjs/standard_fonts/',
      cMapUrl: '/admin/pdfjs/cmaps/', cMapPacked: true, wasmUrl: '/admin/pdfjs/wasm/' });
    const doc = await task.promise;
    const out = [];
    for (let n = 1; n <= Math.min(doc.numPages, 4); n++) {
      const page = await doc.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 2000 / Math.max(base.width, base.height) });
      const src = document.createElement('canvas');
      src.width = Math.ceil(viewport.width); src.height = Math.ceil(viewport.height);
      const ctx = src.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, src.width, src.height);
      await page.render({ canvasContext: ctx, canvas: src, viewport }).promise;
      const fitted = fit(src, base.width > base.height * 1.1);
      if (fitted) out.push(fitted);
    }
    await task.destroy();
    if (!out.length) throw new Error('The airway bill from Bosta was empty.');
    return out;
  }

  function fit(src, turn) {
    const { width, height } = src;
    const px = src.getContext('2d').getImageData(0, 0, width, height).data;
    let x0 = width, y0 = height, x1 = -1, y1 = -1;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (px[i] * 0.3 + px[i + 1] * 0.59 + px[i + 2] * 0.11 < 200) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    if (x1 < 0) return null;
    const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
    // Cut out the bill (turned upright if the page is landscape).
    const piece = document.createElement('canvas');
    piece.width = turn ? ch : cw; piece.height = turn ? cw : ch;
    const pctx = piece.getContext('2d');
    if (turn) { pctx.translate(ch, 0); pctx.rotate(Math.PI / 2); }
    pctx.drawImage(src, x0, y0, cw, ch, 0, 0, cw, ch);
    // Stretch it over the whole label: full width and full height, small edges.
    const [W, H] = targetSize();
    // Bluetooth: the image starts at the printer's first dot. Computer printer: a few mm of white
    // on every side so the border lines stay on the label whatever the driver's offset.
    const left = direct() ? 0 : 20, right = direct() ? 12 : 20, top = direct() ? 20 : 24, bottom = direct() ? 20 : 24;
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(piece, 0, 0, piece.width, piece.height, left, top, W - left - right, H - top - bottom);
    return canvas;
  }

  // Print through the installed driver / phone print service (browser print window).
  async function systemPrint(canvases) {
    const sheet = document.querySelector('[data-print-sheet]');
    sheet.replaceChildren(...canvases.map((canvas) => { const img = new Image(); img.alt = ''; img.src = canvas.toDataURL('image/png'); return img; }));
    await Promise.all([...sheet.querySelectorAll('img')].map((img) => img.decode().catch(() => {})));
    const wasOpen = dialog.open;
    if (wasOpen) dialog.close();
    // Fill the whole paper the printer driver uses (Paper size in the print window), edge to edge:
    // no forced page size (a mismatch made the browser shrink the label or cut its edges).
    const page = document.createElement('style');
    page.textContent = `@page { margin: 0; } @media print { html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; }
      body.printing-labels .print-sheet img { display: block; width: 100vw; height: 100vh; max-width: none; object-fit: fill; } }`;
    document.head.append(page);
    document.body.classList.add('printing-labels');
    window.print();
    document.body.classList.remove('printing-labels');
    page.remove(); sheet.replaceChildren();
    if (wasOpen) dialog.showModal();
    return window.confirm('Did the label' + (canvases.length > 1 ? 's' : '') + ' print correctly? Press OK to mark ' + (canvases.length > 1 ? 'them' : 'it') + ' as printed.');
  }

  // Ticks set by hand: "Printed" (the label came out) and "Stuck" (the label is on the package).
  const showPrinted = (id, on, count) => {
    document.querySelectorAll(`[data-printed="${id}"]`).forEach((box) => { box.checked = on; });
    document.querySelectorAll(`p[data-print-state="${id}"]`).forEach((el) => {
      el.textContent = on ? 'Printed' + (count > 1 ? ' ' + count + ' times' : '') + ' \u00b7 just now' : 'Not printed yet';
    });
    const rest = document.querySelector('[data-print-unprinted]');
    if (rest && /^[0-9a-f]{32}$/.test(id)) {
      const list = rest.dataset.printUnprinted.split(' ').filter((x) => x && x !== id);
      if (!on) list.push(id);
      rest.dataset.printUnprinted = list.join(' ');
      rest.textContent = 'Print ' + list.length + ' not printed';
      rest.hidden = list.length === 0;
    }
  };
  document.addEventListener('change', async (event) => {
    const box = event.target.closest?.('[data-stuck], [data-printed]');
    if (!box) return;
    const op = 'printed' in box.dataset ? 'printed' : 'stuck';
    const id = box.dataset[op];
    box.disabled = true;
    try {
      const body = new URLSearchParams({ op, id, on: box.checked ? '1' : '0' });
      const response = await fetch('/admin/print-labels.json', { method: 'POST', body, credentials: 'same-origin' });
      const data = await response.json();
      if (!response.ok) throw new Error();
      if (op === 'printed') showPrinted(id, box.checked, data.printed?.[id]?.count || 0);
      else document.querySelectorAll(`[data-stuck="${id}"]`).forEach((b) => { b.checked = box.checked; });
    } catch { box.checked = !box.checked; window.alert('Could not save. Check the connection and try again.'); }
    box.disabled = false;
  });

  // ---------- Printing orders ----------
  async function record(ids) {
    const body = new URLSearchParams(ids.map((id) => ['id', id]));
    const response = await fetch('/admin/print-labels.json', { method: 'POST', body, credentials: 'same-origin' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Printed, but the count was not saved.');
    for (const [id, info] of Object.entries(data.printed || {})) showPrinted(id, true, info.count);
  }

  function sample() {
    return { number: '#TEST', date: Date.now() / 1000, name: '\u0623\u062d\u0645\u062f \u0645\u062d\u0645\u062f \u2014 Test', phone: '01000000000', address: '12 \u0634\u0627\u0631\u0639 \u0641\u0624\u0627\u062f\u060c \u0645\u062d\u0637\u0629 \u0627\u0644\u0631\u0645\u0644', city: 'Raml Station', governorate: 'Alexandria',
      items: [{ quantity: 1, title: 'COZY Hoodie', size: 'L' }, { quantity: 1, title: 'COZY Sweatpants', size: 'M' }], cod: 1039, paid: false, method: 'COD', tracking: '12345678' };
  }

  async function send(canvas, progress) {
    const bytes = settings.paper === 'receipt' ? escpos(canvas) : tspl(canvas);
    await link.write(bytes, progress);
    return bytes.length;
  }

  // ids: order IDs to print Bosta's airway bill for; null = test label.
  async function printLabels(ids, button) {
    if (busy) return;
    busy = true;
    const original = button?.textContent;
    const show = (text) => { if (button) button.textContent = text; };
    if (button) button.disabled = true;
    show('Printing\u2026');
    const failed = [];
    let done = 0;
    // Keep the phone screen on while sending: a locked phone pauses Bluetooth.
    let wake = null;
    try { wake = await navigator.wakeLock?.request?.('screen'); } catch {}
    try {
      if (direct()) { show('Connecting\u2026'); await connect(false); } // first, while the tap still counts
      // Ask the printer first: if it doesn't answer, it can't print (error light, no labels, cover
      // open). Say so in seconds instead of sending a label that will never come out.
      if (link?.ask && Date.now() - (link.okAt || 0) > 5000) {
        show('Checking printer\u2026');
        const check = await link.ask(ascii('~!T\r\n'), 3500);
        report('ready', check);
        if (!check.ok) throw notReady();
      }
      if (ids && !ids.length) throw new Error('Select the orders to print.');
      if (!ids) {
        const [W, H] = targetSize();
        const canvas = draw(sample(), W, settings.paper === 'receipt' ? null : H);
        if (settings.mode === 'system') await systemPrint([canvas]);
        else {
          const started = Date.now();
          const sent = await send(canvas, (f) => show('Sending ' + Math.round(f * 100) + '%'));
          await sleep(1200);
          report('test', { bytes: sent, piece: link.size, ms: Date.now() - started, replies: link.replies?.() || '' });
        }
        say('Test label sent.');
        return;
      }
      const ready = [];
      for (const [i, id] of ids.entries()) {
        show('Label ' + (i + 1) + '/' + ids.length + '\u2026');
        try {
          const response = await fetch('/admin/print-labels.json?id=' + encodeURIComponent(id), { credentials: 'same-origin' });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || 'Could not get the airway bill.');
          const canvases = await awbCanvases(data.awb.pdf);
          if (!direct()) { ready.push({ id, number: data.awb.number, canvases }); continue; }
          const started = Date.now();
          let sent = 0;
          for (const canvas of canvases) sent += await send(canvas, (f) => show('Sending ' + (ids.length > 1 ? (i + 1) + '/' + ids.length + ' ' : '') + Math.round(f * 100) + '%'));
          // Counted as printed only when the printer answers after the label: it read it all.
          show('Printing\u2026');
          const after = link.ask ? await link.ask(ascii('~!T\r\n'), 9000) : { ok: true };
          report(after.ok ? 'printed' : 'unconfirmed', { order: data.awb.number, pages: canvases.length, bytes: sent, piece: link.size, ms: Date.now() - started, waits: link.write.stats?.(), size: canvases[0] && [canvases[0].width, canvases[0].height], after, hidden: document.hidden });
          if (!after.ok) throw notReady(data.awb.number);
          await record([id]);
          done++;
        } catch (error) {
          if (error?.name === 'NetworkError' || error?.name === 'StallError' || error?.name === 'NotReadyError') {
            if (done) error.message = 'Printed ' + done + '. ' + error.message;
            throw error;
          }
          failed.push(error.message);
        }
      }
      if (ready.length && await systemPrint(ready.flatMap((r) => r.canvases))) { await record(ready.map((r) => r.id)); done = ready.length; }
      if (failed.length) throw new Error((done ? 'Printed ' + done + '. ' : '') + failed.join(' '));
      say(done === 1 ? 'Printed 1 label.' : 'Printed ' + done + ' labels.');
    } catch (error) {
      report('error', { message: String(error?.message || error), name: error?.name });
      if (link && (error?.name === 'NetworkError' || error?.name === 'StallError' || error?.name === 'NotReadyError')) disconnect();
      busy = false;
      refresh();
      say(problem(error), true);
      if (!dialog.open) dialog.showModal();
    } finally {
      busy = false;
      try { await wake?.release?.(); } catch {}
      if (button) { button.disabled = false; button.textContent = original; }
    }
  }

  const go = (ids) => { if (safariOnIphone && ids?.length) { location.href = bluefyLink(ids); return true; } return false; };
  // One label per order: orders already printed are only printed again after a yes.
  const alreadyPrinted = (id) => [...document.querySelectorAll(`[data-printed="${id}"]`)].some((box) => box.checked);
  const confirmReprint = (ids) => {
    const again = ids.filter(alreadyPrinted);
    if (!again.length) return ids;
    const ok = window.confirm(again.length === 1 && ids.length === 1 ? 'This label was already printed. Print it again?'
      : again.length + ' of these labels were already printed. Print those again too?');
    return ok ? ids : ids.filter((id) => !again.includes(id));
  };
  const printArea = '[data-print-batch], [data-bosta-form]';
  const selectedLabels = (area) => [...(area?.querySelectorAll('input[data-printable]:checked') || [])];
  document.addEventListener('click', (event) => {
    const one = event.target.closest('[data-print]');
    const rest = event.target.closest('[data-print-unprinted]');
    const selected = event.target.closest('[data-print-selected]');
    const button = one || rest || selected;
    if (!button) return;
    if (busy) return say('Still printing the last label\u2026');
    let ids = one ? [one.dataset.print] : rest ? rest.dataset.printUnprinted.split(' ').filter(Boolean)
      : selectedLabels(selected.closest(printArea)).map((box) => box.value);
    ids = [...new Set(ids)];
    if (!ids.length) return;
    ids = confirmReprint(ids);
    if (!ids.length) return;
    if (go(ids)) return;
    printLabels(ids, button);
  });
  document.addEventListener('change', (event) => {
    if(!event.target.matches?.('input[data-printable], input[data-select-all]')) return;
    const area=event.target.closest(printArea);
    const button=area?.querySelector('[data-print-selected]');
    if(!button) return;
    const count=selectedLabels(area).length;
    button.hidden=count===0;
    button.textContent=count===1?'Print label':'Print '+count+' labels';
  });

  // Opened from Safari with ?print=: one tap prints them (Bluetooth needs a tap to start).
  const queued = (new URL(location.href).searchParams.get('print') || '').split(',').filter((id) => /^(?:[0-9a-f]{32}|ex-[0-9a-f]{32}|rma-[0-9a-f]{32}-(?:return|replacement))$/.test(id)).slice(0, 50);
  if (queued.length && navigator.bluetooth) {
    const bar = document.createElement('div');
    bar.className = 'print-ready-bar';
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'button primary';
    button.textContent = queued.length === 1 ? 'Print label now' : 'Print ' + queued.length + ' labels now';
    const close = document.createElement('button');
    close.type = 'button'; close.className = 'button'; close.textContent = 'Not now';
    const clear = () => { bar.remove(); const url = new URL(location.href); url.searchParams.delete('print'); history.replaceState(null, '', url); };
    close.addEventListener('click', clear);
    button.addEventListener('click', async () => { await printLabels(queued, button); if (!statusLine.classList.contains('error')) clear(); });
    bar.append(button, close);
    document.body.prepend(bar);
  }

  // Reconnect a USB printer chosen before (Bluetooth reconnects on the first print).
  if (settings.mode === 'usb' && settings.id && navigator.usb) navigator.usb.getDevices().then((list) => list.some((d) => usbId(d) === settings.id) ? usb(false) : Promise.reject()).then((l) => { link = l; refresh(); }).catch(() => {});
  refresh();
})();
