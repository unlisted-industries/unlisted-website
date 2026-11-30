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
  const MAX_DOTS = 576; // 72 mm print head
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
  let settings = { mode: navigator.bluetooth ? 'bluetooth' : 'share', paper: 'label', width: 75, height: 124, name: '', id: '', v: SIZE_VERSION };
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || '{}');
    if (saved.v !== SIZE_VERSION) { delete saved.width; delete saved.height; delete saved.paper; }
    Object.assign(settings, saved, { v: SIZE_VERSION });
  } catch {}
  const direct = () => settings.mode === 'bluetooth' || settings.mode === 'usb';
  // iPhone Safari has no Bluetooth: offer Bluefy, a free browser that does, with this page's link.
  if (ios && !navigator.bluetooth) {
    const box = document.createElement('div');
    box.className = 'bluefy-box';
    const link = document.createElement('a');
    link.className = 'button primary'; link.href = 'https://apps.apple.com/app/id1492822055'; link.target = '_blank'; link.rel = 'noopener';
    link.textContent = '1. Get Bluefy (free)';
    const copy = document.createElement('button');
    copy.type = 'button'; copy.className = 'button'; copy.textContent = '2. Copy dashboard link';
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(location.origin + '/admin/orders'); copy.textContent = 'Copied \u2014 paste it in Bluefy'; } catch { copy.textContent = location.origin + '/admin/orders'; }
    });
    const note = document.createElement('p');
    note.className = 'muted';
    note.textContent = 'To print straight from this dashboard on iPhone: open it in Bluefy, sign in once, then Printer \u2192 Connect printer.';
    box.append(note, link, copy);
    statusLine.after(box);
  }
  const noBluetooth = () => ios
    ? 'iPhone browsers cannot talk to Bluetooth printers. Choose "Share to printer app" (prints through the Xprinter app), or open the dashboard in the free Bluefy browser to print by Bluetooth directly.'
    : inApp ? 'This page is open inside another app. Open it in Chrome (menu \u22ee \u2192 Open in Chrome), then connect.'
    : 'This browser cannot use Bluetooth. Open the dashboard in Chrome on Android or a computer, or choose "Share to printer app".';
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch {} };
  let link = null; // { kind, name, write(bytes), close() }
  let busy = false;

  // ---------- UI ----------
  const say = (text, error = false) => { statusLine.textContent = text; statusLine.classList.toggle('error', error); };
  const refresh = () => {
    const on = !direct() || Boolean(link);
    document.querySelectorAll('[data-printer-dot]').forEach((dot) => dot.classList.toggle('on', on));
    document.querySelectorAll('[data-printer-name]').forEach((el) => {
      el.textContent = settings.mode === 'system' ? 'Printer: computer' : settings.mode === 'share' ? 'Printer app' : link ? 'Printer: ' + link.name : settings.name ? 'Printer: ' + settings.name : 'Connect printer';
    });
    dialog.querySelector('[data-printer-forget]').hidden = !link && !settings.id;
    dialog.querySelector('[data-printer-connect]').textContent = !direct() ? 'Done' : link ? 'Change printer' : 'Connect printer';
    if (!busy) say(settings.mode === 'system' ? 'Prints through the computer driver. Pick the XP-P328B in the print window.'
      : settings.mode === 'share' ? 'Each label is made at 75 \u00d7 124 mm and sent to the Xprinter app with the share button. Print it from there.'
      : settings.mode === 'bluetooth' && !navigator.bluetooth ? noBluetooth()
      : link ? 'Connected: ' + link.name + '.' : settings.name ? settings.name + ' \u2014 will reconnect when you print.' : 'Not connected.');
  };
  for (const name of ['mode', 'paper', 'width', 'height']) {
    form.elements[name].value = settings[name];
    form.elements[name].addEventListener('change', () => {
      const value = form.elements[name].value;
      settings[name] = name === 'width' || name === 'height' ? Math.min(Number(form.elements[name].max), Math.max(Number(form.elements[name].min), Number(value) || settings[name])) : value;
      if (name === 'mode') { disconnect(); settings.name = ''; settings.id = ''; }
      save(); refresh();
    });
  }
  document.addEventListener('click', (event) => {
    if (event.target.closest('[data-printer-open]')) { refresh(); dialog.showModal(); }
  });
  dialog.querySelector('[data-printer-connect]').addEventListener('click', async () => {
    if (!direct()) { save(); refresh(); return dialog.close(); }
    try { disconnect(); await connect(true); say('Connected: ' + link.name + '.'); }
    catch (error) { say(problem(error), true); }
    refresh();
  });
  dialog.querySelector('[data-printer-forget]').addEventListener('click', async () => {
    const device = link?.device;
    disconnect(); settings.name = ''; settings.id = ''; save();
    try { await device?.forget?.(); } catch {}
    refresh();
  });
  dialog.querySelector('[data-printer-test]').addEventListener('click', (event) => printLabels(null, event.currentTarget));

  // ---------- Connections ----------
  function disconnect() {
    try { link?.close(); } catch {}
    link = null;
  }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    device ??= await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: BLE_SERVICES });
    server ??= await device.gatt.connect();
    let target = null;
    // Some iPhone Bluetooth browsers (Bluefy) only answer lookups by service ID.
    let services = [];
    try { services = await server.getPrimaryServices(); } catch {}
    if (!services.length) for (const id of BLE_SERVICES) { try { services.push(await server.getPrimaryService(id)); } catch {} }
    for (const service of services) {
      let chars = [];
      try { chars = await service.getCharacteristics(); } catch { continue; }
      target = chars.find((c) => c.properties.writeWithoutResponse) ?? chars.find((c) => c.properties.write) ?? null;
      if (target) break;
    }
    if (!target) { device.gatt.disconnect(); throw new Error('This Bluetooth device is not a supported printer. Pick the Xprinter (often "XP-P328B" or "Printer001").'); }
    let size = 180;
    const fast = target.properties.writeWithoutResponse;
    device.addEventListener('gattserverdisconnected', () => { if (link?.device === device) { link = null; refresh(); } }, { once: true });
    return {
      kind: 'bluetooth', device, id: device.id, name: device.name || 'Bluetooth printer',
      async write(bytes) {
        for (let at = 0; at < bytes.length;) {
          const part = bytes.subarray(at, at + size);
          try {
            if (fast && target.writeValueWithoutResponse) { await target.writeValueWithoutResponse(part); await sleep(12); }
            else if (target.writeValueWithResponse) await target.writeValueWithResponse(part);
            else await target.writeValue(part);
            at += part.length;
          } catch (error) {
            if (size > 20) { size = 20; continue; }
            throw error;
          }
        }
      },
      close() { device.gatt.disconnect(); },
    };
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
    return join([
      ascii(`SIZE ${settings.width} mm,${settings.height} mm\r\nGAP 2 mm,0 mm\r\nDIRECTION 1\r\nREFERENCE 0,0\r\nDENSITY 10\r\nCLS\r\nBITMAP 0,0,${row},${height},0,`),
      out, ascii('\r\nPRINT 1,1\r\n'),
    ]);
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

  const targetSize = () => [direct() ? Math.min(MAX_DOTS, settings.width * DOTS_PER_MM) : settings.width * DOTS_PER_MM, settings.height * DOTS_PER_MM];

  // Share sheet (iPhone): the share needs its own tap, so the dialog shows a button for it.
  const shareButton = dialog.querySelector('[data-printer-share]');
  let pendingShare = null;
  async function offerShare(items) {
    // One PDF, one 75 x 124 mm page per label, so the printer app prints it 1:1.
    const pages = [];
    for (const item of items) for (const canvas of item.canvases) pages.push(canvas);
    const name = items.length === 1 ? 'UNLISTED-' + String(items[0].number).replace(/\W/g, '') : 'UNLISTED-labels-' + items.length;
    const files = [new File([await labelPdf(pages)], name + '.pdf', { type: 'application/pdf' })];
    pendingShare = { files, ids: items.map((item) => item.id).filter(Boolean) };
    shareButton.hidden = false;
    shareButton.textContent = items.length === 1 ? 'Send label to printer app' : 'Send ' + items.length + ' labels to printer app';
    busy = false;
    if (!dialog.open) dialog.showModal();
    say('Label ready as a 75 \u00d7 124 mm PDF. Tap the green button, choose 4Barcode, then print it with label size 75 \u00d7 124 mm.');
  }
  shareButton.addEventListener('click', async () => {
    if (!pendingShare) return;
    const { files, ids } = pendingShare;
    try {
      if (navigator.canShare?.({ files })) await navigator.share({ files });
      else for (const file of files) { const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click(); }
      pendingShare = null; shareButton.hidden = true;
      if (ids.length) await record(ids);
      say(ids.length ? 'Sent. Marked as printed.' : 'Sent.');
    } catch (error) {
      say(error?.name === 'AbortError' ? 'Not sent. Tap the button again when ready.' : problem(error), error?.name !== 'AbortError');
    }
  });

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
    const [W, H] = targetSize();
    const margin = 8;
    // A landscape bill (turn) is rotated to fill the tall label.
    const [fw, fh] = turn ? [ch, cw] : [cw, ch];
    const scale = Math.min((W - margin * 2) / fw, (H - margin * 2) / fh);
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(W / 2, H / 2);
    if (turn) ctx.rotate(Math.PI / 2);
    ctx.drawImage(src, x0, y0, cw, ch, -cw * scale / 2, -ch * scale / 2, cw * scale, ch * scale);
    return canvas;
  }

  // Print through the installed driver / phone print service (browser print window).
  async function systemPrint(canvases) {
    const sheet = document.querySelector('[data-print-sheet]');
    sheet.replaceChildren(...canvases.map((canvas) => { const img = new Image(); img.alt = ''; img.src = canvas.toDataURL('image/png'); return img; }));
    await Promise.all([...sheet.querySelectorAll('img')].map((img) => img.decode().catch(() => {})));
    const wasOpen = dialog.open;
    if (wasOpen) dialog.close();
    const page = document.createElement('style');
    page.textContent = `@page { size: ${settings.width}mm ${settings.height}mm; margin: 0; } @media print { .print-sheet img { width: ${settings.width}mm; height: ${settings.height}mm; object-fit: contain; } }`;
    document.head.append(page);
    document.body.classList.add('printing-labels');
    window.print();
    document.body.classList.remove('printing-labels');
    page.remove(); sheet.replaceChildren();
    if (wasOpen) dialog.showModal();
    return window.confirm('Did the label' + (canvases.length > 1 ? 's' : '') + ' print correctly? Press OK to mark ' + (canvases.length > 1 ? 'them' : 'it') + ' as printed.');
  }

  // Minimal PDF: each canvas becomes a JPEG filling a page of the label size.
  async function labelPdf(canvases) {
    const enc = new TextEncoder();
    const mm = (v) => (v * 72 / 25.4).toFixed(2);
    const W = mm(settings.width), H = mm(settings.height);
    const parts = []; const offsets = []; let length = 0;
    const push = (chunk) => { const bytes = typeof chunk === 'string' ? enc.encode(chunk) : chunk; parts.push(bytes); length += bytes.length; };
    const obj = (n, body) => { offsets[n] = length; push(n + ' 0 obj\n'); for (const piece of [].concat(body)) push(piece); push('\nendobj\n'); };
    push('%PDF-1.4\n');
    const n = canvases.length;
    const kids = canvases.map((_, i) => (3 + i * 3) + ' 0 R').join(' ');
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, `<< /Type /Pages /Kids [${kids}] /Count ${n} >>`);
    for (const [i, canvas] of canvases.entries()) {
      const page = 3 + i * 3, content = page + 1, image = page + 2;
      const jpeg = new Uint8Array(await (await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.95))).arrayBuffer());
      const draw = `q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`;
      obj(page, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im0 ${image} 0 R >> >> /Contents ${content} 0 R >>`);
      obj(content, [`<< /Length ${draw.length} >>\nstream\n`, draw, '\nendstream']);
      obj(image, [`<< /Type /XObject /Subtype /Image /Width ${canvas.width} /Height ${canvas.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`, jpeg, '\nendstream']);
    }
    const count = 3 + n * 3;
    const xref = length;
    push(`xref\n0 ${count}\n0000000000 65535 f \n`);
    for (let i = 1; i < count; i++) push(String(offsets[i]).padStart(10, '0') + ' 00000 n \n');
    push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return new Blob(parts, { type: 'application/pdf' });
  }

  // "Stuck" tick: the label is on the package.
  document.addEventListener('change', async (event) => {
    const box = event.target.closest?.('[data-stuck]');
    if (!box) return;
    box.disabled = true;
    try {
      const body = new URLSearchParams({ op: 'stuck', id: box.dataset.stuck, on: box.checked ? '1' : '0' });
      const response = await fetch('/admin/print-labels.json', { method: 'POST', body, credentials: 'same-origin' });
      if (!response.ok) throw new Error();
    } catch { box.checked = !box.checked; window.alert('Could not save. Check the connection and try again.'); }
    box.disabled = false;
  });

  // ---------- Printing orders ----------
  async function record(ids) {
    const body = new URLSearchParams(ids.map((id) => ['id', id]));
    const response = await fetch('/admin/print-labels.json', { method: 'POST', body, credentials: 'same-origin' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Printed, but the count was not saved.');
    for (const [id, info] of Object.entries(data.printed || {})) {
      document.querySelectorAll(`[data-print-state="${id}"]`).forEach((el) => {
        el.textContent = el.tagName === 'P' ? 'Printed ' + info.count + (info.count > 1 ? ' times' : ' time') + ' \u00b7 just now' : '\u2713 Printed' + (info.count > 1 ? ' \u00d7' + info.count : '');
        el.classList.remove('pill-warn');
      });
    }
    const rest = document.querySelector('[data-print-unprinted]');
    if (rest) {
      const left = rest.dataset.printUnprinted.split(' ').filter((id) => id && !data.printed?.[id]);
      rest.dataset.printUnprinted = left.join(' ');
      rest.textContent = 'Print ' + left.length + ' not printed';
      rest.hidden = left.length === 0;
    }
  }

  function sample() {
    return { number: '#TEST', date: Date.now() / 1000, name: '\u0623\u062d\u0645\u062f \u0645\u062d\u0645\u062f \u2014 Test', phone: '01000000000', address: '12 \u0634\u0627\u0631\u0639 \u0641\u0624\u0627\u062f\u060c \u0645\u062d\u0637\u0629 \u0627\u0644\u0631\u0645\u0644', city: 'Raml Station', governorate: 'Alexandria',
      items: [{ quantity: 1, title: 'COZY Hoodie', size: 'L' }, { quantity: 1, title: 'COZY Sweatpants', size: 'M' }], cod: 1039, paid: false, method: 'COD', tracking: '12345678' };
  }

  async function send(canvas) {
    await link.write(settings.paper === 'receipt' ? escpos(canvas) : tspl(canvas));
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
    try {
      if (direct()) await connect(false); // first, while the tap still counts
      if (ids && !ids.length) throw new Error('Select the orders to print.');
      if (!ids) {
        const [W, H] = targetSize();
        const canvas = draw(sample(), W, settings.paper === 'receipt' ? null : H);
        if (settings.mode === 'system') await systemPrint([canvas]);
        else if (settings.mode === 'share') await offerShare([{ id: '', number: 'TEST', canvases: [canvas] }]);
        else await send(canvas);
        if (settings.mode !== 'share') say('Test label sent.');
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
          for (const canvas of canvases) await send(canvas);
          await record([id]);
          done++;
          if (ids.length > 1) await sleep(500);
        } catch (error) {
          if (error?.name === 'NetworkError') throw error;
          failed.push(error.message);
        }
      }
      if (ready.length && settings.mode === 'share') { await offerShare(ready); done = ready.length; }
      else if (ready.length && await systemPrint(ready.flatMap((r) => r.canvases))) { await record(ready.map((r) => r.id)); done = ready.length; }
      if (failed.length) throw new Error((done ? 'Printed ' + done + '. ' : '') + failed.join(' '));
      if (settings.mode !== 'share') say(done === 1 ? 'Printed 1 label.' : 'Printed ' + done + ' labels.');
    } catch (error) {
      if (link && error?.name === 'NetworkError') disconnect();
      busy = false;
      refresh();
      say(problem(error), true);
      if (!dialog.open) dialog.showModal();
    } finally {
      busy = false;
      if (button) { button.disabled = false; button.textContent = original; }
    }
  }

  document.addEventListener('click', (event) => {
    const one = event.target.closest('[data-print]');
    if (one) return printLabels([one.dataset.print], one);
    const rest = event.target.closest('[data-print-unprinted]');
    if (rest) return printLabels(rest.dataset.printUnprinted.split(' ').filter(Boolean), rest);
    const selected = event.target.closest('[data-print-selected]');
    if (selected) return printLabels([...document.querySelectorAll('[data-bosta-form] input[data-printable]:checked')].map((box) => box.value), selected);
  });
  // "Print selected" appears when orders are ticked.
  const selectedButton = document.querySelector('[data-print-selected]');
  document.querySelector('[data-bosta-form]')?.addEventListener('change', () => {
    if (!selectedButton) return;
    const count = document.querySelectorAll('[data-bosta-form] input[data-printable]:checked').length;
    selectedButton.hidden = count === 0;
    selectedButton.textContent = count === 1 ? 'Print label' : 'Print ' + count + ' labels';
  });

  // Reconnect a USB printer chosen before (Bluetooth reconnects on the first print).
  if (settings.mode === 'usb' && settings.id && navigator.usb) navigator.usb.getDevices().then((list) => list.some((d) => usbId(d) === settings.id) ? usb(false) : Promise.reject()).then((l) => { link = l; refresh(); }).catch(() => {});
  refresh();
})();
