/*
 * Turns lines of serial text into GPS information.
 * Understands the standard NMEA sentences the NEO-6M sends: RMC, VTG, GGA, GSA, GSV, GLL,
 * plus ZDA and TXT. Everything that is not NMEA is handed back as "other" data.
 */
(function (root) {
  'use strict';

  const SENTENCES = {
    RMC: 'Position, speed, date and time',
    GGA: 'Position, altitude, satellites used',
    GSA: 'Fix type and accuracy',
    GSV: 'Satellites in view',
    GLL: 'Latitude and longitude',
    VTG: 'Speed and direction',
    ZDA: 'Date and time',
    TXT: 'Message from the module',
  };

  const FIND = /\$(?:G[A-Z]|BD|QZ|PU)[A-Z]{3}(?:,[^$*\r\n]*)?(?:\*[0-9A-Fa-f]{2})?/;

  const num = (s) => (s === undefined || s === '' || !isFinite(s) ? null : Number(s));

  function checksum(body) {
    let c = 0;
    for (let i = 0; i < body.length; i++) c ^= body.charCodeAt(i);
    return c.toString(16).toUpperCase().padStart(2, '0');
  }

  /** "2348.6120","N" -> 23.8102 */
  function toDegrees(value, hemisphere) {
    if (!/^\d{3,5}(\.\d+)?$/.test(value || '') || !/^[NSEW]$/.test(hemisphere || '')) return null;
    const v = Number(value);
    const deg = Math.floor(v / 100);
    const d = deg + (v - deg * 100) / 60;
    if (d > (/[NS]/.test(hemisphere) ? 90 : 180)) return null;
    return /[SW]/.test(hemisphere) ? -d : d;
  }

  /** One name per satellite, the same whether it comes from GSV or GSA. */
  function satelliteId(system, prn) {
    if (system === 'G' && prn >= 33 && prn <= 64) return 'S' + (prn + 87);
    if (system === 'G' && prn >= 65 && prn <= 96) return 'R' + String(prn - 64).padStart(2, '0');
    if (system === 'R' && prn > 64) prn -= 64;
    return system + String(prn).padStart(2, '0');
  }

  const TALKER = { GP: 'G', GL: 'R', GA: 'E', GB: 'B', BD: 'B', GQ: 'J', QZ: 'J', GN: 'G' };
  const SYSTEM_ID = { 1: 'G', 2: 'R', 3: 'E', 4: 'B', 5: 'J' };
  const SYSTEM_NAME = { G: 'GPS', R: 'GLONASS', E: 'Galileo', B: 'BeiDou', J: 'QZSS', S: 'SBAS' };

  class GpsReader {
    constructor() { this.reset(); }

    reset() {
      Object.assign(this, {
        lat: null, lon: null, alt: null, geoid: null, speed: null, course: null,
        hasFix: false, quality: null, mode: null, satsUsed: null,
        hdop: null, vdop: null, pdop: null,
        clock: null, date: null,
        lastSentence: 0, lastFix: 0,
        good: 0, bad: 0,
        sentences: {}, messages: [], track: [],
        distance: 0, maxSpeed: 0,
      });
      this._gsv = {};        // finished satellite lists, by system
      this._gsvParts = {};   // lists still arriving
      this._used = {};       // satellites used, by system
      this._anchor = null;
      this._gap = false;
    }

    clearTrack() {
      this.track = [];
      this.distance = 0;
      this.maxSpeed = 0;
      this._anchor = null;
    }

    /** Milliseconds UTC from the satellites, or null until both date and time are known. */
    get utc() {
      if (!this.date || !this.clock) return null;
      const [y, m, d] = this.date;
      const [h, min, s] = this.clock;
      return Date.UTC(y, m - 1, d, h, min, 0) + Math.round(s * 1000);
    }

    satellites() {
      const all = new Map();
      for (const key in this._gsv) {
        for (const s of this._gsv[key].list) {
          const old = all.get(s.id);
          if (!old || (s.snr || 0) > (old.snr || 0)) all.set(s.id, s);
        }
      }
      const used = new Set(Object.values(this._used).flat());
      return [...all.values()]
        .map((s) => ({ ...s, used: used.has(s.id), system: SYSTEM_NAME[s.id[0]] }))
        .sort((a, b) => (a.id < b.id ? -1 : 1));
    }

    /**
     * Read one line. Returns { kind: 'gps' | 'bad' | 'other' | 'mixed', type, other }.
     * "mixed" means a sentence shared the line with other text; that text is in `other`.
     */
    feed(line, now) {
      const m = FIND.exec(line);
      if (!m) {
        // A damaged sentence is still GPS data, not a message from another sensor.
        if (/^\s*\$?G[PNLAB](RMC|GGA|GSA|GSV|GLL|VTG|ZDA|TXT),/.test(line)) { this.bad++; return { kind: 'bad' }; }
        return { kind: 'other', other: line };
      }
      const [body, sum] = m[0].slice(1).split('*');
      const type = body.slice(0, 2) === 'PU' ? 'PUBX' : body.slice(2, 5);
      const rest = (line.slice(0, m.index) + ' ' + line.slice(m.index + m[0].length))
        .replace(/^\s*[\d:.]+\s*->/, '').trim();       // Arduino IDE timestamp
      const tornSentence = !sum;

      // Every real sentence ends in a checksum; without one the line was cut short.
      if (tornSentence || checksum(body) !== sum.toUpperCase()) {
        this.bad++;
        return { kind: 'bad', type };
      }

      this.good++;
      this.lastSentence = now;
      const seen = this.sentences[type] || (this.sentences[type] = { count: 0 });
      seen.count++;
      seen.last = now;
      seen.raw = m[0];
      const f = body.split(',');
      if (this[type] && SENTENCES[type]) this[type](f, now, body.slice(0, 2));
      return rest ? { kind: 'mixed', type, other: rest } : { kind: 'gps', type };
    }

    /* ---- sentences ---- */

    RMC(f, now) {
      this._time(f[1]);
      if (/^\d{6}$/.test(f[9] || '')) {
        this.date = [2000 + +f[9].slice(4), +f[9].slice(2, 4), +f[9].slice(0, 2)];
      }
      const valid = f[2] === 'A';
      const knots = num(f[7]);
      this.speed = valid && knots !== null ? knots * 1.852 : null;
      this.course = valid ? num(f[8]) : null;
      this._position(valid, f[3], f[4], f[5], f[6], now);
    }

    GGA(f, now) {
      this._time(f[1]);
      this.quality = num(f[6]);
      this.satsUsed = num(f[7]);
      const valid = this.quality > 0;
      if (valid) {
        this.hdop = num(f[8]);
        this.alt = num(f[9]);
        this.geoid = num(f[11]);
      }
      this._position(valid, f[2], f[3], f[4], f[5], now);
    }

    GLL(f, now) {
      this._time(f[5]);
      this._position(f[6] === 'A', f[1], f[2], f[3], f[4], now);
    }

    VTG(f) {
      if (!this.hasFix) return;
      const kmh = num(f[7]);
      if (kmh !== null) this.speed = kmh;
      if (num(f[1]) !== null) this.course = num(f[1]);
    }

    GSA(f, now, talker) {
      this.mode = num(f[2]);
      const prns = f.slice(3, 15).map(num).filter((n) => n);
      let system = SYSTEM_ID[num(f[18])] || TALKER[talker] || 'G';
      if (talker === 'GN' && !f[18] && prns[0] > 64) system = 'R';
      this._used[system] = prns.map((p) => satelliteId(system, p));
      // 99.99 is how the module says "unknown".
      const dop = (s) => { const n = num(s); return n === null || n >= 99 ? null : n; };
      this.pdop = dop(f[15]);
      this.hdop = dop(f[16]);
      this.vdop = dop(f[17]);
    }

    GSV(f, now, talker) {
      const total = num(f[1]);
      const n = num(f[2]);
      const extra = (f.length - 4) % 4 === 1 ? f[f.length - 1] : '';   // newer modules add a signal number
      const key = talker + extra;
      if (n === 1) this._gsvParts[key] = { next: 1, list: [] };
      const part = this._gsvParts[key];
      if (!part || part.next !== n) return;                            // one part was lost; wait for the next set
      for (let i = 4; i + 3 < f.length; i += 4) {
        const prn = num(f[i]);
        if (!prn) continue;
        part.list.push({
          id: satelliteId(TALKER[talker] || 'G', prn),
          prn, elevation: num(f[i + 1]), azimuth: num(f[i + 2]), snr: num(f[i + 3]),
        });
      }
      part.next++;
      if (n === total) {
        this._gsv[key] = { list: part.list, time: now };
        delete this._gsvParts[key];
      }
    }

    ZDA(f) {
      this._time(f[1]);
      if (num(f[4]) && num(f[3]) && num(f[2])) this.date = [num(f[4]), num(f[3]), num(f[2])];
    }

    TXT(f) {
      const text = f.slice(4).join(',').trim();
      if (!text || this.messages.includes(text)) return;
      this.messages.push(text);
      if (this.messages.length > 12) this.messages.shift();
    }

    /* ---- shared parts ---- */

    _time(s) {
      const m = /^(\d\d)(\d\d)(\d\d(?:\.\d+)?)$/.exec(s || '');
      if (m) this.clock = [+m[1], +m[2], +m[3]];
    }

    _position(valid, latText, ns, lonText, ew, now) {
      const lat = toDegrees(latText, ns);
      const lon = toDegrees(lonText, ew);
      if (!valid || lat === null || lon === null) { this._loseFix(); return; }
      this.setPosition(lat, lon, now);
    }

    _loseFix() {
      this.hasFix = false;
      this.speed = null;
      this.course = null;
      this._gap = true;
    }

    /** Several sentences describe the same second, so they are merged into one track point. */
    setPosition(lat, lon, now) {
      this.lat = lat;
      this.lon = lon;
      this.hasFix = true;
      this.lastFix = now;

      const key = this.clock ? this.clock.join(':') : String(now);
      const last = this.track[this.track.length - 1];
      if (last && last.key === key) {
        if (this.speed !== null) last.speed = this.speed;
        last.alt = this.alt;
        last.course = this.course;
      } else {
        this.track.push({
          key, lat, lon, alt: this.alt, speed: this.speed, course: this.course,
          t: this.utc || now, gap: this._gap,
        });
        this._gap = false;
        if (this.track.length > 20000) this.track.splice(0, 5000);
      }
      if (this.speed > this.maxSpeed) this.maxSpeed = this.speed;

      // A still GPS wanders by a few metres. Only count a move that is larger than that.
      if (!this._anchor) this._anchor = { lat, lon };
      const step = metres(this._anchor, { lat, lon });
      if (step > Math.max(8, 4 * (this.hdop || 1))) {
        this.distance += step;
        this._anchor = { lat, lon };
      }
    }
  }

  function metres(a, b) {
    const r = Math.PI / 180;
    const x = (b.lon - a.lon) * r * Math.cos(((a.lat + b.lat) / 2) * r);
    const y = (b.lat - a.lat) * r;
    return Math.hypot(x, y) * 6371000;
  }

  /* ---------- Other serial data ---------- */

  /** Pulls named values out of ordinary text: "Temp: 23.4 C", "hum=61 bat=3.9", JSON, or "12,40,7". */
  function readValues(line) {
    const text = line.trim();
    if (!text) return [];
    if (text[0] === '{') {
      try { return flatten(JSON.parse(text), ''); } catch (e) { /* not JSON */ }
    }
    if (/^-?\d+(\.\d+)?([,\t ]+-?\d+(\.\d+)?)*$/.test(text)) {
      const list = text.split(/[,\t ]+/);
      return list.map((v, i) => [list.length > 1 ? 'Value ' + (i + 1) : 'Value', v]);
    }
    const found = [];
    for (const part of text.split(/[,;|\t]+/)) {
      const pairs = [...part.matchAll(/([A-Za-z_][\w.]*)=(\S+)/g)];
      if (pairs.length > 1) {
        for (const p of pairs) found.push([p[1], p[2]]);
        continue;
      }
      const m = /^\s*([A-Za-z_][\w .\-/%°]{0,30}?)\s*[:=]\s*(.+?)\s*$/.exec(part);
      if (m && !m[2].startsWith('//') && m[1].split(/\s+/).length <= 4) found.push([m[1], m[2]]);
    }
    return found;
  }

  function flatten(o, prefix) {
    if (o === null || typeof o !== 'object') return prefix ? [[prefix, String(o)]] : [];
    return Object.entries(o).flatMap(([k, v]) => flatten(v, prefix ? prefix + '.' + k : k)).slice(0, 40);
  }

  /**
   * Many sketches decode the GPS on the board and print "Latitude: 23.81" instead of raw NMEA.
   * This lets those values drive the same display.
   */
  function useDecodedValues(gps, pairs, now) {
    const v = {};
    for (const [name, text] of pairs) {
      const n = parseFloat(text);
      if (!isFinite(n)) continue;
      const k = name.toLowerCase().replace(/^gps[ ._-]*/, '').replace(/[ ._-]/g, '');
      if (/^lat(itude)?$/.test(k)) v.lat = n;
      else if (/^(lon|lng|long|longitude)$/.test(k)) v.lon = n;
      else if (/^alt(itude)?(m|meters|metres)?$/.test(k)) v.alt = n;
      else if (/^(sats?|satellites)$/.test(k)) v.sats = n;
      else if (k === 'hdop') v.hdop = n;
      else if (/^speed(kmh|kmph|km\/h)$/.test(k) || (k === 'speed' && /km\s*\/?p?h/i.test(text))) v.speed = n;
    }
    if (!Object.keys(v).length) return false;
    if (v.alt !== undefined) gps.alt = v.alt;
    if (v.sats !== undefined) gps.satsUsed = v.sats;
    if (v.hdop !== undefined && v.hdop < 99) gps.hdop = v.hdop;
    if (v.speed !== undefined) gps.speed = v.speed;
    // Latitude and longitude often arrive on two separate lines.
    if (v.lat !== undefined) gps._lat = v.lat;
    if (v.lon !== undefined) gps._lon = v.lon;
    if (v.lon !== undefined && gps._lat !== undefined && Math.abs(gps._lat) <= 90 &&
        Math.abs(gps._lon) <= 180 && (gps._lat !== 0 || gps._lon !== 0)) {
      gps.setPosition(gps._lat, gps._lon, now);
      gps._lat = undefined;
    }
    return true;
  }

  const api = { GpsReader, SENTENCES, checksum, toDegrees, metres, readValues, useDecodedValues };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Nmea = api;
})(this);
