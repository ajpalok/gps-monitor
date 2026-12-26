/*
 * Demo data, for looking at the page without a GPS connected.
 * It writes real NMEA sentences, so the page reads them exactly as it reads the module.
 */
(function () {
  'use strict';

  const SATS = [
    [2, 67, 40, 43], [5, 48, 118, 41], [7, 22, 205, 31], [9, 11, 310, 19], [13, 55, 262, 44],
    [15, 34, 331, 37], [18, 73, 190, 46], [20, 15, 72, 24], [24, 29, 150, 34], [29, 6, 238, 0], [30, 41, 15, 39],
  ];

  function sentence(body) {
    return `$${body}*${Nmea.checksum(body)}`;
  }

  function angle(v, width) {
    const a = Math.abs(v);
    const d = Math.floor(a);
    return String(d).padStart(width, '0') + ((a - d) * 60).toFixed(5).padStart(8, '0');
  }

  class Demo {
    constructor(onLine) {
      this.onLine = onLine;
      this.n = 0;
      this.lat = 23.73710;
      this.lon = 90.40050;
      this.dir = 20;
    }

    start() {
      this.tick();
      this.timer = setInterval(() => this.tick(), 1000);
    }

    stop() { clearInterval(this.timer); }

    tick() {
      const n = this.n++;
      const wave = (period, size) => Math.sin(n / period) * size;
      const d = new Date();
      const p2 = (x) => String(x).padStart(2, '0');
      const time = p2(d.getUTCHours()) + p2(d.getUTCMinutes()) + p2(d.getUTCSeconds()) + '.00';
      const date = p2(d.getUTCDate()) + p2(d.getUTCMonth() + 1) + p2(d.getUTCFullYear() % 100);
      const fix = n >= 4;                                    // starts without a fix, like the real thing
      const say = (body) => this.onLine(sentence(body));

      if (n === 0) {
        say('GPTXT,01,01,02,u-blox ag - www.u-blox.com');
        say('GPTXT,01,01,02,ANTSTATUS=OK');
      }

      this.dir = (this.dir + 3 + wave(9, 5) + 360) % 360;
      const speed = 14 + wave(12, 7) + wave(3.7, 1.5);       // km/h
      if (fix) {
        const m = speed / 3.6;
        this.lat += Math.cos(this.dir * Math.PI / 180) * m / 111195;
        this.lon += Math.sin(this.dir * Math.PI / 180) * m / (111195 * Math.cos(this.lat * Math.PI / 180));
      }
      const pos = `${angle(this.lat, 2)},N,${angle(this.lon, 3)},E`;
      const knots = (speed / 1.852).toFixed(3);
      const alt = (11 + wave(25, 3)).toFixed(1);
      const used = SATS.filter((s) => s[3] > 25).map((s) => p2(s[0]));

      say(fix ? `GPRMC,${time},A,${pos},${knots},${this.dir.toFixed(2)},${date},,,A` : `GPRMC,${time},V,,,,,,,${date},,,N`);
      say(fix ? `GPVTG,${this.dir.toFixed(2)},T,,M,${knots},N,${speed.toFixed(3)},K,A` : 'GPVTG,,,,,,,,,N');
      say(fix ? `GPGGA,${time},${pos},1,${p2(used.length)},1.02,${alt},M,-53.9,M,,` : `GPGGA,${time},,,,,0,00,99.99,,,,,,`);
      const slots = fix ? used.concat(Array(12 - used.length).fill('')) : Array(12).fill('');
      say(`GPGSA,A,${fix ? 3 : 1},${slots.join(',')},${fix ? '1.91,1.02,1.61' : '99.99,99.99,99.99'}`);
      const pages = Math.ceil(SATS.length / 4);
      for (let i = 0; i < pages; i++) {
        const part = SATS.slice(i * 4, i * 4 + 4).map(([prn, el, az, snr], k) => {
          const now = snr && n > 1 ? Math.round(snr + Math.sin(n / 4 + prn + k) * 2) : '';
          return `${p2(prn)},${p2(el)},${String(az).padStart(3, '0')},${now}`;
        });
        say(`GPGSV,${pages},${i + 1},${SATS.length},${part.join(',')}`);
      }
      say(fix ? `GPGLL,${pos},${time},A,A` : `GPGLL,,,,,${time},V,N`);

      if (n === 1) this.onLine('Boot OK, sensors ready');
      if (n % 2 === 0) this.onLine(`Temp: ${(29.4 + wave(20, 1.2)).toFixed(1)} C, Humidity: ${(71 + wave(15, 4)).toFixed(0)} %`);
      if (n % 5 === 0) this.onLine(`battery=${(3.98 - n * 0.0004).toFixed(3)} uptime=${n}`);
    }
  }

  window.Demo = Demo;
})();
