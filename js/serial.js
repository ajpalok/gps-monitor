/*
 * Serial connection.
 *
 * Two ways to reach the USB cable, both built into the browser:
 *   1. Web Serial  - laptops and desktops (Chrome, Edge, Opera, Firefox 151+).
 *   2. WebUSB      - Android phones and tablets. Android has no serial driver for
 *                    pages to use, so the small chip drivers are written here:
 *                    CP210x, CH340/CH341, FTDI, and standard CDC (CH9102,
 *                    native-USB ESP32, Arduino, u-blox USB).
 *
 * Both give the same object: { name, open(baud), close(), write(bytes) },
 * and call onData(Uint8Array) and onLost(message).
 */
(function () {
  'use strict';

  /* ---------- Web Serial ---------- */

  class WebSerialLink {
    constructor(port) {
      this.port = port;
      this.name = 'Serial port';
      const info = port.getInfo ? port.getInfo() : {};
      if (info.usbVendorId) this.name = chipName(info.usbVendorId);
      this.onData = () => {};
      this.onLost = () => {};
    }

    static async request() {
      return new WebSerialLink(await navigator.serial.requestPort());
    }

    async open(baud) {
      await this.port.open({ baudRate: baud, bufferSize: 16384 });
      this.closing = false;
      try {
        await this.port.setSignals({ dataTerminalReady: true, requestToSend: true });
      } catch (e) { /* some ports have no control lines */ }
      this.loop = this.readLoop();
    }

    async readLoop() {
      let reason = 'The port was closed.';
      // A framing or overrun error ends one reader but not the port, so start again.
      while (this.port.readable && !this.closing) {
        this.reader = this.port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) break;
            if (value && value.length) this.onData(value);
          }
        } catch (e) {
          reason = e.message || reason;
        } finally {
          this.reader.releaseLock();
          this.reader = null;
        }
      }
      if (!this.closing) {
        try { await this.port.close(); } catch (e) { /* already gone */ }
        this.onLost(reason);
      }
    }

    async write(bytes) {
      const writer = this.port.writable.getWriter();
      try { await writer.write(bytes); } finally { writer.releaseLock(); }
    }

    async close() {
      this.closing = true;
      if (this.reader) await this.reader.cancel().catch(() => {});
      await this.loop;
      await this.port.close().catch(() => {});
    }
  }

  /* ---------- WebUSB chip drivers ---------- */

  const out = (dev, requestType, recipient, request, value, index, data) =>
    dev.controlTransferOut({ requestType, recipient, request, value, index }, data || new Uint8Array(0))
      .then((r) => {
        if (r.status !== 'ok') throw new Error('The USB chip refused a setup command.');
      });

  const cp210x = {
    async start(dev, io) {
      const put = (req, value, data) => out(dev, 'vendor', 'interface', req, value, io.data, data);
      await put(0x00, 1);                       // enable the UART
      await put(0x03, 0x0800);                  // 8 data bits, no parity, 1 stop bit
      await put(0x1e, 0, u32(io.baud));         // baud rate
      await put(0x07, 0x0303);                  // DTR and RTS on
    },
    stop: (dev, io) => out(dev, 'vendor', 'interface', 0x00, 0, io.data),
  };

  const ch34x = {
    async start(dev, io) {
      const put = (req, value, index) => out(dev, 'vendor', 'device', req, value, index);
      const get = (req, value) => dev.controlTransferIn(
        { requestType: 'vendor', recipient: 'device', request: req, value, index: 0 }, 2);

      const v = await get(0x5f, 0);
      const version = v.data && v.data.byteLength ? v.data.getUint8(0) : 0x31;
      // Some copies of this chip lack the break register and need the slower clock.
      let limited = false;
      try { limited = (await get(0x95, 0x05)).status !== 'ok'; } catch (e) { limited = true; }

      await put(0xa1, 0, 0);
      await put(0x9a, 0x1312, ch34xDivisor(io.baud, limited) | (version > 0x27 ? 0x80 : 0));
      if (version >= 0x30) await put(0x9a, 0x2518, 0xc3);  // receive + send on, 8N1
      await put(0xa4, ~0x60 & 0xffff, 0);                  // DTR and RTS on
    },
  };

  function ch34xDivisor(baud, limited) {
    const CLOCK = 48000000;
    const clk = (ps, fact) => 1 << (12 - 3 * ps - fact);
    const speed = Math.min(Math.max(baud, 46), 3000000);
    let fact = 1;
    let ps = 3;
    while (ps > 0 && speed <= Math.floor(CLOCK / (clk(ps, 1) * 512))) ps--;
    let clkDiv = clk(ps, fact);
    let div = Math.floor(CLOCK / (clkDiv * speed));
    if (div < 9 || div > 255 || (ps < 3 && limited)) {
      div = Math.floor(div / 2);
      clkDiv *= 2;
      fact = 0;
    }
    if (CLOCK / (clkDiv * div) - speed >= speed - CLOCK / (clkDiv * (div + 1))) div++;
    if (fact === 1 && div % 2 === 0) { div /= 2; fact = 0; }
    return ((0x100 - div) << 8) | (fact << 2) | ps;
  }

  const ftdi = {
    async start(dev, io) {
      const type = dev.deviceVersionMajor;
      const multi = type === 5 || (type >= 7 && type <= 9);
      const channel = multi ? io.data + 1 : 0;
      const put = (req, value, index) => out(dev, 'vendor', 'device', req, value, index);
      const { value, index } = ftdiDivisor(io.baud, type >= 7 && type <= 9);

      await put(0, 0, channel);                                       // reset
      await put(9, 16, channel);                                      // send data at least every 16 ms
      await put(3, value, channel ? (index << 8) | channel : index);  // baud rate
      await put(4, 8, channel);                                       // 8N1
      await put(2, 0, channel);                                       // no flow control
      await put(1, 0x0303, channel);                                  // DTR and RTS on
    },
    // The chip puts two status bytes at the front of every USB packet.
    clean(bytes, packetSize) {
      const kept = new Uint8Array(bytes.length);
      let n = 0;
      for (let i = 0; i < bytes.length; i += packetSize) {
        const part = bytes.subarray(i + 2, i + packetSize);
        kept.set(part, n);
        n += part.length;
      }
      return kept.subarray(0, n);
    },
  };

  function ftdiDivisor(baud, highSpeed) {
    const fraction = [0, 3, 2, 4, 1, 5, 6, 7];
    const fast = highSpeed && baud >= 1200;
    const eighths = Math.round(fast ? (8 * 120000000) / (10 * baud) : 48000000 / (2 * baud));
    let d = (eighths >> 3) | (fraction[eighths & 7] << 14);
    if (d === 1) d = 0;
    else if (d === 0x4001) d = 1;
    if (fast) d |= 0x20000;
    return { value: d & 0xffff, index: d >>> 16 };
  }

  const cdc = {
    async start(dev, io) {
      const coding = new Uint8Array(7);
      coding.set(u32(io.baud));
      coding[6] = 8;                                              // 8N1
      await out(dev, 'class', 'interface', 0x20, 0, io.control, coding);
      await out(dev, 'class', 'interface', 0x22, 3, io.control);  // DTR and RTS on
    },
    stop: (dev, io) => out(dev, 'class', 'interface', 0x22, 0, io.control),
  };

  function u32(n) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n, true);
    return b;
  }

  function chipName(vendorId) {
    return {
      0x10c4: 'CP210x USB serial',
      0x1a86: 'CH340 USB serial',
      0x0403: 'FTDI USB serial',
      0x303a: 'ESP32 USB',
      0x2341: 'Arduino',
      0x1546: 'u-blox GPS USB',
    }[vendorId] || 'USB serial';
  }

  const USB_FILTERS = [
    { vendorId: 0x10c4 }, { vendorId: 0x1a86 }, { vendorId: 0x0403 }, { vendorId: 0x303a },
    { vendorId: 0x2341 }, { vendorId: 0x1546 }, { vendorId: 0x4348 }, { classCode: 2 },
  ];

  class WebUsbLink {
    constructor(device) {
      this.device = device;
      this.name = device.productName || chipName(device.vendorId);
      this.onData = () => {};
      this.onLost = () => {};
    }

    static async request() {
      return new WebUsbLink(await navigator.usb.requestDevice({ filters: USB_FILTERS }));
    }

    findPort() {
      const list = this.device.configuration.interfaces.map((i) => ({
        number: i.interfaceNumber,
        cls: i.alternates[0].interfaceClass,
        ends: i.alternates[0].endpoints.filter((e) => e.type === 'bulk'),
      }));
      const hasPair = (i) => i.ends.some((e) => e.direction === 'in') && i.ends.some((e) => e.direction === 'out');
      const control = list.find((i) => i.cls === 2);
      const cdcData = list.find((i) => i.cls === 10 && hasPair(i));
      const vendorPort = list.find((i) => i.cls === 255 && hasPair(i));

      if (control && cdcData) {
        return { driver: cdc, data: cdcData, control: control.number };
      }
      const driver = { 0x10c4: cp210x, 0x1a86: ch34x, 0x4348: ch34x, 0x0403: ftdi }[this.device.vendorId];
      if (!driver || !vendorPort) {
        throw new Error('This USB device is not a serial adapter this page knows (CP210x, CH340, FTDI or CDC).');
      }
      return { driver, data: vendorPort, control: null };
    }

    async open(baud) {
      const dev = this.device;
      await dev.open();
      try {
        if (!dev.configuration) await dev.selectConfiguration(1);
        const found = this.findPort();
        this.driver = found.driver;
        this.io = { baud, data: found.data.number, control: found.control };
        if (found.control !== null) await dev.claimInterface(found.control);
        await dev.claimInterface(found.data.number);
        this.epIn = found.data.ends.find((e) => e.direction === 'in');
        this.epOut = found.data.ends.find((e) => e.direction === 'out');
        await this.driver.start(dev, this.io);
      } catch (e) {
        await dev.close().catch(() => {});
        throw e;
      }
      this.closing = false;
      this.loop = this.readLoop();
    }

    async readLoop() {
      const dev = this.device;
      const { endpointNumber, packetSize } = this.epIn;
      try {
        while (!this.closing) {
          const r = await dev.transferIn(endpointNumber, packetSize * 8);
          if (r.status === 'stall') { await dev.clearHalt('in', endpointNumber); continue; }
          if (!r.data || !r.data.byteLength) continue;
          let bytes = new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
          if (this.driver.clean) bytes = this.driver.clean(bytes, packetSize);
          if (bytes.length) this.onData(bytes);
        }
      } catch (e) {
        if (!this.closing) {
          await dev.close().catch(() => {});
          this.onLost(e.message);
        }
      }
    }

    async write(bytes) {
      await this.device.transferOut(this.epOut.endpointNumber, bytes);
    }

    async close() {
      this.closing = true;
      if (this.driver.stop) await this.driver.stop(this.device, this.io).catch(() => {});
      await this.device.close().catch(() => {});   // also ends the waiting read
      await this.loop;
    }
  }

  /* ---------- What can this browser do? ---------- */

  const agent = navigator.userAgent;
  const isAndroid = /Android/i.test(agent) ||
    (navigator.userAgentData && navigator.userAgentData.platform === 'Android');
  const isApple = /iPhone|iPad|iPod/.test(agent) ||
    (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1);

  window.SerialLink = {
    isAndroid,
    isApple,
    hasSerial: 'serial' in navigator,
    hasUsb: 'usb' in navigator,
    /** method: 'auto' | 'serial' | 'usb'. Returns null when the browser has neither. */
    pick(method) {
      const { hasSerial, hasUsb } = window.SerialLink;
      if (method === 'serial') return hasSerial ? WebSerialLink : null;
      if (method === 'usb') return hasUsb ? WebUsbLink : null;
      if (isAndroid && hasUsb) return WebUsbLink;
      if (hasSerial) return WebSerialLink;
      return hasUsb ? WebUsbLink : null;
    },
    _test: { WebUsbLink, WebSerialLink, ch34xDivisor, ftdiDivisor },
  };
})();
