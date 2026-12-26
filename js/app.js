/* Joins the pieces: serial data in, GPS and other readings out to the page. */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const { esc } = Charts;
  const gps = new Nmea.GpsReader();

  let mode = 'idle';            // idle | live | demo | file
  let link = null;
  let demo = null;
  let connectedAt = 0;
  let lastByte = 0;

  /* ---------- Bytes to lines ---------- */

  let decoder;
  let pending = '';
  let flushTimer = 0;
  let health = { chars: 0, odd: 0 };

  function onBytes(bytes) {
    lastByte = Date.now();
    pending += decoder.decode(bytes, { stream: true });
    const lines = pending.split(/\r\n|\n|\r(?!$)/);
    pending = lines.pop();
    if (pending.length > 2000) { lines.push(pending); pending = ''; }
    for (const l of lines) onLine(l, Date.now());
    clearTimeout(flushTimer);
    // Show prompts that never end their line, but leave half a GPS sentence alone.
    if (pending && !pending.includes('$')) {
      flushTimer = setTimeout(() => {
        const text = pending;
        pending = '';
        if (text.trim()) onLine(text, Date.now());
      }, 500);
    }
  }

  /* ---------- Lines to data ---------- */

  const readings = new Map();
  const texts = [];
  const rawLog = [];
  let otherCount = 0;
  let dirty = true;

  function onLine(line, now) {
    line = line.replace(/\r$/, '');
    if (!line.trim()) return;
    for (const c of line) {
      health.chars++;
      if (c === '\ufffd' || (c < ' ' && c !== '\t')) health.odd++;
    }
    if (health.chars > 600) { health.chars /= 2; health.odd /= 2; }

    const result = gps.feed(line, now);
    const kind = result.kind === 'mixed' ? 'gps' : result.kind;
    addToLog(line, kind, now);
    if (result.other && !looksGarbled()) onOther(result.other.replace(/^[\d:.]+\s*->\s*/, ''), now);
    dirty = true;
  }

  function onOther(text, now) {
    const pairs = Nmea.readValues(text);
    otherCount++;
    if (!gps.good) Nmea.useDecodedValues(gps, pairs, now);
    if (!pairs.length) {
      texts.unshift({ text, now });
      texts.length = Math.min(texts.length, 40);
      return;
    }
    for (const [name, value] of pairs) {
      let r = readings.get(name);
      if (!r) {
        if (readings.size >= 60) readings.delete(readings.keys().next().value);
        readings.set(name, r = { values: [] });
      }
      r.value = value;
      r.last = now;
      const n = /^[-+]?\d*\.?\d+/.exec(value);
      if (n && !/^\d+[:\-/]\d/.test(value)) {
        r.values.push(Number(n[0]));
        if (r.values.length > 60) r.values.shift();
      }
    }
  }

  const looksGarbled = () => health.chars > 60 && health.odd / health.chars > 0.2;

  function resetData() {
    gps.reset();
    readings.clear();
    texts.length = 0;
    rawLog.length = 0;
    otherCount = 0;
    clearLogView();
    health = { chars: 0, odd: 0 };
    dirty = true;
  }

  /* ---------- Serial monitor ---------- */

  const logBox = $('log');
  const MAX_VIEW = 1500;
  let waiting = [];
  let paused = false;
  let lastTop = 0;
  let follow = true;             // stays on the newest line until you scroll up
  logBox.addEventListener('scroll', () => {
    const top = logBox.scrollTop;
    if (logBox.scrollHeight - top - logBox.clientHeight < 40) follow = true;
    else if (top < lastTop) follow = false;
    lastTop = top;
  }, { passive: true });

  function addToLog(text, kind, now) {
    if (kind !== 'sent') rawLog.push(text);
    if (rawLog.length > 200000) rawLog.splice(0, 20000);
    waiting.push({ text, kind, now });
    if (waiting.length > MAX_VIEW * 2) waiting.splice(0, MAX_VIEW);
  }

  function drawLog() {
    $('count').textContent = rawLog.length ? `${rawLog.length.toLocaleString()} lines` : '';
    if (paused || !waiting.length) return;
    const all = document.createDocumentFragment();
    for (const { text, kind, now } of waiting.slice(-MAX_VIEW)) {
      const row = document.createElement('div');
      row.className = 'k-' + kind;
      const t = document.createElement('time');
      t.textContent = new Date(now).toLocaleTimeString([], { hour12: false });
      row.append(t, text);
      all.append(row);
    }
    waiting = [];
    logBox.append(all);
    while (logBox.childElementCount > MAX_VIEW) logBox.firstChild.remove();
    if (follow) logBox.scrollTop = logBox.scrollHeight;
  }

  function clearLogView() {
    waiting = [];
    logBox.textContent = '';
  }

  /* ---------- Drawing the page ---------- */

  const set = (id, text) => { const e = $(id); if (e.textContent !== text) e.textContent = text; };
  const DASH = '–';
  const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

  function dms(v, isLat) {
    return Charts.arcLabel(v * 3600, 0.1, isLat).replace('°', '° ').replace('′', '′ ').replace('″', '″ ');
  }

  function dopWord(d) {
    if (d === null) return '';
    if (d <= 1.5) return 'excellent';
    if (d <= 2.5) return 'very good';
    if (d <= 5) return 'good';
    if (d <= 10) return 'moderate';
    return 'poor';
  }

  function since(t) {
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h`;
  }

  function length(seconds) {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor(seconds / 60) % 60;
    const s = Math.floor(seconds) % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  }

  function fixState(sats, fresh) {
    const haveData = gps.good || gps.lat !== null;
    if (!haveData) {
      if (mode === 'idle') return ['off', 'No data yet', 'Connect the module to begin.'];
      if (mode === 'file') return ['off', 'No GPS data', 'This file has no GPS sentences.'];
      if (Date.now() - connectedAt < 3000) return ['search', 'Listening', 'Waiting for the first GPS sentence.'];
      return ['search', 'No GPS sentences yet', lastByte
        ? 'Data is arriving, but none of it is GPS.'
        : 'Nothing has arrived. Check that GPS TX goes to RX, and that power and ground are connected.'];
    }
    if (!fresh) return ['lost', mode === 'idle' ? 'Disconnected' : 'GPS stopped sending', 'Showing the last values received.'];
    if (gps.hasFix) {
      const name = gps.mode === 3 ? '3D fix' : gps.mode === 2 ? '2D fix' : 'Position found';
      const n = gps.satsUsed;
      return ['ok', name, (n ? `Using ${n} satellites.` : '') + (gps.mode === 2 ? ' Altitude is not reliable yet.' : '') +
        (gps.quality === 2 ? ' Corrected by a ground station or SBAS.' : '')];
    }
    const heard = sats.filter((s) => s.snr);
    const best = heard.reduce((m, s) => Math.max(m, s.snr), 0);
    const why = heard.length
      ? `Hearing ${heard.length} satellite${heard.length > 1 ? 's' : ''}, best signal ${best} dB. At least 4 clear ones are needed.`
      : 'No satellite signal yet. Put the antenna under open sky; the first fix can take several minutes.';
    return [gps.lat === null ? 'search' : 'lost', gps.lat === null ? 'Searching for satellites' : 'Fix lost', why];
  }

  function draw() {
    const now = Date.now();
    const live = mode === 'live' || mode === 'demo';
    const lastGps = Math.max(gps.lastSentence, gps.lastFix);
    const fresh = mode === 'file' || (live && now - lastGps < 4000);
    const sats = fresh || !live ? gps.satellites() : [];
    const current = fresh && gps.hasFix;

    const [state, title, note] = fixState(sats, fresh);
    $('fix').dataset.state = state;
    set('fix-text', title);
    set('fix-note', note);

    const known = gps.lat !== null;
    document.querySelector('.coords').classList.toggle('stale', known && !current);
    set('lat', known ? gps.lat.toFixed(6) + '°' : DASH);
    set('lon', known ? gps.lon.toFixed(6) + '°' : DASH);
    set('lat-dms', known ? dms(gps.lat, true) : '');
    set('lon-dms', known ? dms(gps.lon, false) : '');
    $('copy').disabled = !known;
    const map = $('map');
    map.setAttribute('aria-disabled', String(!known));
    if (known) map.href = `https://www.google.com/maps?q=${gps.lat.toFixed(6)},${gps.lon.toFixed(6)}`;
    else map.removeAttribute('href');

    if (gps.utc) {
      const d = new Date(gps.utc);
      set('time', d.toLocaleTimeString());
      const wrong = mode === 'live' && Math.abs(gps.utc - now) > 86400000;
      set('date', `${d.toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' })}, ${d.toISOString().slice(11, 19)} UTC` +
        (wrong ? '. This does not match your device’s date.' : ''));
    } else {
      set('time', DASH);
      set('date', '');
    }

    Charts.sky($('sky'), sats);
    Charts.signals($('signals'), sats);
    set('in-view', sats.length ? String(sats.length) : DASH);
    set('used', gps.satsUsed === null ? DASH : String(gps.satsUsed));
    set('hdop', current && gps.hdop !== null ? gps.hdop.toFixed(1) : DASH);
    set('hdop-word', current ? dopWord(gps.hdop) : '');
    set('vdop', current && gps.vdop !== null ? gps.vdop.toFixed(1) : DASH);
    set('vdop-word', current ? dopWord(gps.vdop) : '');

    const v = current ? gps.speed : null;
    set('speed', v === null ? DASH : v.toFixed(1));
    set('speed-sub', v === null ? '' : `${(v / 3.6).toFixed(1)} m/s, ${(v / 1.852).toFixed(1)} knots`);
    set('alt', current && gps.alt !== null ? gps.alt.toFixed(1) : DASH);
    set('alt-sub', current && gps.alt !== null ? `${Math.round(gps.alt * 3.28084)} ft above sea level` : '');
    const course = current ? gps.course : null;
    set('course', course === null ? DASH : Math.round(course) % 360 + '°');
    set('course-word', course === null ? '' : COMPASS[Math.round(course / 45) % 8]);
    set('course-sub', current && course === null ? 'Known only while moving' : '');
    Charts.heading($('heading'), course);
    Charts.history($('speed-chart'), gps.track, 'speed', 'km/h', 5);
    Charts.history($('alt-chart'), gps.track, 'alt', 'm', 10);

    const path = gps.track;
    Charts.track($('track'), path, current);
    $('gpx').disabled = $('clear-track').disabled = !path.length;
    set('distance', path.length ? (gps.distance < 1000 ? `${Math.round(gps.distance)} m` : `${(gps.distance / 1000).toFixed(2)} km`) : DASH);
    set('duration', path.length ? length(Math.max(0, path[path.length - 1].t - path[0].t) / 1000) : DASH);
    set('max-speed', path.length ? `${gps.maxSpeed.toFixed(1)} km/h` : DASH);
    set('points', path.length ? path.length.toLocaleString() : DASH);

    drawTables(sats, live);
    drawOther(live);
  }

  function drawTables(sats, live) {
    const total = gps.good + gps.bad;
    set('health', !total ? 'Nothing received yet.'
      : `${gps.good.toLocaleString()} good sentences, ${gps.bad.toLocaleString()} damaged` +
        (gps.bad / total > 0.05 ? '. Many are damaged: check the wires and the baud rate.' : '.'));
    $('sentences').innerHTML = Object.entries(gps.sentences).sort().map(([type, s]) =>
      `<tr data-tip="${esc(s.raw)}"><td>${esc(type)}</td><td>${esc(Nmea.SENTENCES[type] || 'Not used by this page')}</td>` +
      `<td class="n">${s.count.toLocaleString()}</td><td class="n">${live ? since(s.last) : ''}</td></tr>`).join('');
    $('messages').innerHTML = gps.messages.length
      ? '<h3>Messages from the module</h3>' + gps.messages.map((m) => `<code>${esc(m)}</code>`).join('') : '';
    $('sat-table').innerHTML = sats.map((s) =>
      `<tr><td>${esc(s.id)}</td><td>${s.system}</td><td class="n">${s.elevation ?? DASH}°</td><td class="n">${s.azimuth ?? DASH}°</td>` +
      `<td class="n">${s.snr ? s.snr + ' dB' : DASH}</td><td>${s.used ? 'Yes' : 'No'}</td></tr>`).join('') ||
      '<tr><td colspan="6">No satellites yet.</td></tr>';
  }

  function drawOther(live) {
    $('other-empty').hidden = otherCount > 0;
    set('other-badge', readings.size ? `(${readings.size})` : '');
    $('readings').hidden = !readings.size;
    $('readings').tBodies[0].innerHTML = [...readings].map(([name, r]) =>
      `<tr><td>${esc(name)}</td><td>${esc(r.value)}</td><td>${Charts.spark(r.values)}</td>` +
      `<td class="n">${live ? since(r.last) : ''}</td></tr>`).join('');
    $('texts-wrap').hidden = !texts.length;
    $('texts').innerHTML = texts.map((t) => `<li>${esc(t.text)}</li>`).join('');
  }

  // Redraw at most four times a second, and once a second when nothing arrives.
  let lastDraw = 0;
  function redraw() {
    const now = Date.now();
    drawLog();
    if (dirty || now - lastDraw >= 1000) {
      dirty = false;
      lastDraw = now;
      draw();
      checkSpeed();
    }
  }
  setInterval(redraw, 250);

  let warned = false;
  function checkSpeed() {
    if (mode !== 'live' || warned || !looksGarbled()) return;
    warned = true;
    notice(`This data cannot be read at ${$('baud').value} baud. Choose another baud rate at the top: a NEO-6M wired straight to a USB adapter uses 9600, and most ESP32 sketches use 115200.`);
  }

  /* ---------- Connecting ---------- */

  function notice(text) {
    $('notice').hidden = !text;
    if (text) $('notice').firstElementChild.textContent = text;
  }

  function showLink() {
    const on = mode === 'live' || mode === 'demo';
    $('link').classList.toggle('on', on);
    set('link', mode === 'live' ? `Connected to ${link.name}` : mode === 'demo' ? 'Demo data'
      : mode === 'file' ? 'Showing a saved log' : 'Not connected');
    set('connect', mode === 'live' ? 'Disconnect' : 'Connect');
    $('connect').classList.toggle('on', mode === 'live');
    set('demo', mode === 'demo' ? 'Stop demo data' : 'Show demo data');
    $('send').querySelector('button').disabled = mode !== 'live';
    dirty = true;
  }

  function begin() {
    decoder = new TextDecoder();
    pending = '';
    health = { chars: 0, odd: 0 };
    warned = false;
    lastByte = 0;
    connectedAt = Date.now();
  }

  function whyNoSerial() {
    if (SerialLink.isApple) {
      return 'iPhones and iPads do not let any web page use a USB serial cable. Use an Android phone or a computer, or open a saved log from the More menu.';
    }
    if (!window.isSecureContext) {
      return 'The browser blocks USB on this address. Open the page from an https:// address, or from localhost. README.txt shows how.';
    }
    return SerialLink.isAndroid
      ? 'This browser cannot use USB. Open the page in Chrome for Android.'
      : 'This browser cannot use serial ports. Open the page in Chrome, Edge, Opera or Firefox 151 or newer.';
  }

  function whyFailed(e) {
    if (e.name === 'NotFoundError' || e.name === 'AbortError') {
      return SerialLink.isAndroid
        ? 'No device was chosen. If the list was empty, check the OTG adapter and use a USB cable that carries data.'
        : 'No port was chosen. If the list was empty, use a USB cable that carries data and check that the USB driver (CH340 or CP210x) is installed.';
    }
    if (e.name === 'InvalidStateError' || e.name === 'NetworkError' || /open|claim|access/i.test(e.message)) {
      return 'The port could not be opened. Close any other program using it, such as the Arduino Serial Monitor, then unplug the cable, plug it back in and connect again.';
    }
    return e.message;
  }

  async function connect() {
    const Link = SerialLink.pick($('method').value);
    if (!Link) return notice(whyNoSerial());
    notice('');
    $('connect').disabled = true;
    let next = null;
    try {
      next = await Link.request();
      if (mode !== 'idle') { stopDemo(); resetData(); }     // never mix demo and real data
      next.onData = onBytes;
      next.onLost = () => {
        link = null;
        mode = 'idle';
        showLink();
        notice('The cable was unplugged or the board restarted. Plug it in and press Connect.');
      };
      begin();
      await next.open(Number($('baud').value));
      link = next;
      mode = 'live';
      keepAwake();
    } catch (e) {
      console.error(e);
      if (mode !== 'live') mode = 'idle';
      notice(whyFailed(e));
    } finally {
      $('connect').disabled = false;
      showLink();
    }
  }

  async function disconnect() {
    $('connect').disabled = true;
    const old = link;
    link = null;
    mode = 'idle';
    try { await old.close(); } finally {
      clearTimeout(flushTimer);
      $('connect').disabled = false;
      showLink();
    }
  }

  $('connect').onclick = () => (mode === 'live' ? disconnect() : connect());

  $('baud').onchange = async () => {
    try { localStorage.setItem('baud', $('baud').value); } catch (e) { /* private mode */ }
    if (mode !== 'live') return;
    const same = link;
    $('connect').disabled = $('baud').disabled = true;
    try {
      await same.close();
      begin();
      await same.open(Number($('baud').value));
      notice('');
    } catch (e) {
      link = null;
      mode = 'idle';
      notice(whyFailed(e));
    }
    $('connect').disabled = $('baud').disabled = false;
    showLink();
  };

  // Phones: keep the screen on while data is coming in.
  async function keepAwake() {
    try { if (mode === 'live' && navigator.wakeLock) await navigator.wakeLock.request('screen'); } catch (e) { /* not allowed */ }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) keepAwake(); });

  /* ---------- Demo and saved logs ---------- */

  function stopDemo() {
    if (demo) demo.stop();
    demo = null;
  }

  $('demo').onclick = async () => {
    $('menu').open = false;
    const wasDemo = mode === 'demo';
    stopDemo();
    if (mode === 'live') await disconnect();
    resetData();
    notice('');
    mode = wasDemo ? 'idle' : 'demo';
    begin();
    if (!wasDemo) {
      demo = new Demo((line) => onLine(line, Date.now()));
      demo.start();
    }
    showLink();
  };

  $('load').onclick = () => { $('menu').open = false; $('file').click(); };
  $('file').onchange = async () => {
    const file = $('file').files[0];
    $('file').value = '';
    if (!file) return;
    const lines = (await file.text()).split(/\r\n|\n|\r/);
    stopDemo();
    if (mode === 'live') await disconnect();
    resetData();
    notice('');
    mode = 'file';
    let clock = 0;                      // a log has no arrival times, so give each line its own
    for (const l of lines) onLine(l, clock += 100);
    showLink();
  };

  /* ---------- Buttons ---------- */

  function save(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  const stamp = () => {
    const d = new Date();
    return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace(/[T:]/g, '-');
  };

  $('copy').onclick = async () => {
    const text = `${gps.lat.toFixed(6)}, ${gps.lon.toFixed(6)}`;
    try {
      await navigator.clipboard.writeText(text);
      set('copy', 'Copied');
      setTimeout(() => set('copy', 'Copy position'), 1500);
    } catch (e) {
      notice(`Copy is blocked here. Your position is ${text}`);
    }
  };

  $('gpx').onclick = () => {
    let body = '';
    gps.track.forEach((p, i) => {
      if (!i || p.gap) body += `${i ? '</trkseg>\n' : ''}<trkseg>\n`;
      body += `<trkpt lat="${p.lat.toFixed(7)}" lon="${p.lon.toFixed(7)}">` +
        (p.alt === null ? '' : `<ele>${p.alt}</ele>`) +
        (p.t > 1e12 ? `<time>${new Date(p.t).toISOString()}</time>` : '') + '</trkpt>\n';
    });
    save(`gps-path-${stamp()}.gpx`, '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<gpx version="1.1" creator="GPS Serial Monitor" xmlns="http://www.topografix.com/GPX/1/1">\n' +
      `<trk><name>${mode === 'demo' ? 'Demo path' : 'GPS path'}</name>\n${body}</trkseg></trk>\n</gpx>\n`, 'application/gpx+xml');
  };

  $('clear-track').onclick = () => { gps.clearTrack(); draw(); };

  $('save').onclick = () => {
    if (rawLog.length) save(`serial-log-${stamp()}.txt`, rawLog.join('\n') + '\n', 'text/plain');
  };
  $('clear').onclick = () => { clearLogView(); rawLog.length = 0; };
  $('pause').onclick = () => {
    paused = !paused;
    $('pause').setAttribute('aria-pressed', String(paused));
    set('pause', paused ? 'Resume' : 'Pause');
  };
  $('stamps').onchange = () => logBox.classList.toggle('stamps', $('stamps').checked);

  $('send').onsubmit = async (e) => {
    e.preventDefault();
    if (mode !== 'live') return;
    const text = $('send-text').value;
    try {
      await link.write(new TextEncoder().encode(text + $('ending').value));
      addToLog(text, 'sent', Date.now());
      $('send-text').value = '';
    } catch (err) {
      notice('That could not be sent: ' + err.message);
    }
  };

  function press(buttons, on) {
    buttons.forEach((b) => b.setAttribute('aria-pressed', String(b === on)));
  }

  const filters = [...document.querySelectorAll('.seg button')];
  filters.forEach((b) => {
    b.onclick = () => {
      logBox.dataset.filter = b.dataset.filter;
      press(filters, b);
      logBox.scrollTop = logBox.scrollHeight;
    };
  });

  const tabs = [...document.querySelectorAll('.tabs button')];
  tabs.forEach((b) => {
    b.onclick = () => {
      document.body.dataset.view = b.dataset.go;
      press(tabs, b);
      draw();
      logBox.scrollTop = logBox.scrollHeight;
    };
  });

  $('theme').onclick = () => {
    const root = document.documentElement;
    const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    root.dataset.theme = dark ? 'light' : 'dark';
    try { localStorage.setItem('theme', root.dataset.theme); } catch (e) { /* private mode */ }
  };

  $('notice').lastElementChild.onclick = () => notice('');
  document.addEventListener('click', (e) => { if (!$('menu').contains(e.target)) $('menu').open = false; });
  addEventListener('resize', () => { dirty = true; });

  /* ---------- Start ---------- */

  try {
    const saved = localStorage.getItem('baud');
    if (saved) $('baud').value = saved;
  } catch (e) { /* private mode */ }
  if (!$('baud').value) $('baud').value = '9600';
  if (!SerialLink.pick('auto')) notice(whyNoSerial());
  begin();
  showLink();
  draw();

  // After the first visit the page also opens without internet.
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
