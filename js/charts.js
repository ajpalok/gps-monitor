/* The drawings: sky map, signal bars, heading, speed/altitude history and the track chart. */
(function () {
  'use strict';

  const f1 = (n) => n.toFixed(1);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function signalWord(snr) {
    if (!snr) return 'no signal yet';
    if (snr < 20) return 'weak';
    if (snr < 30) return 'fair';
    if (snr < 40) return 'good';
    return 'strong';
  }

  function satelliteTip(s) {
    return esc([
      `${s.system} ${s.id}`,
      `Signal ${s.snr ? s.snr + ' dB, ' : ''}${signalWord(s.snr)}`,
      s.elevation === null ? 'Place in the sky not known' : `${s.elevation}° above the horizon, direction ${s.azimuth ?? '?'}°`,
      s.used ? 'Used for your position' : 'Not used for your position',
    ].join('\n'));
  }

  /* ---------- Sky map: centre is straight up, the rim is the horizon ---------- */

  function sky(el, sats) {
    const C = 170;
    const R = 140;
    let s = `<circle class="sky-disc" cx="${C}" cy="${C}" r="${R}"/>`;
    for (const e of [30, 60]) {
      const r = R * (90 - e) / 90;
      s += `<circle class="sky-ring" cx="${C}" cy="${C}" r="${r}"/>` +
        `<text class="axis" x="${C + 4}" y="${C - r + 12}">${e}°</text>`;
    }
    s += `<path class="sky-ring" d="M${C} ${C - R}V${C + R}M${C - R} ${C}H${C + R}"/>`;
    for (let a = 0; a < 360; a += 10) {
      const r = a * Math.PI / 180;
      const long = a % 30 === 0 ? 7 : 4;
      s += `<line class="sky-tick" x1="${f1(C + Math.sin(r) * R)}" y1="${f1(C - Math.cos(r) * R)}" ` +
        `x2="${f1(C + Math.sin(r) * (R + long))}" y2="${f1(C - Math.cos(r) * (R + long))}"/>`;
    }
    for (const [t, x, y] of [['N', C, 17], ['E', 329, C + 5], ['S', C, 333], ['W', 11, C + 5]]) {
      s += `<text class="compass-letter" x="${x}" y="${y}" text-anchor="middle">${t}</text>`;
    }
    const placed = sats.filter((x) => x.elevation !== null && x.azimuth !== null)
      .sort((a, b) => a.used - b.used);
    for (const x of placed) {
      const r = R * (90 - Math.max(0, x.elevation)) / 90;
      const a = x.azimuth * Math.PI / 180;
      const cx = f1(C + Math.sin(a) * r);
      const cy = f1(C - Math.cos(a) * r);
      s += `<g class="sat ${x.used ? 'used' : ''}" data-tip="${satelliteTip(x)}">` +
        `<circle cx="${cx}" cy="${cy}" r="13"/>` +
        `<text x="${cx}" y="${(+cy + 4).toFixed(1)}" text-anchor="middle">${esc(x.id.length > 3 ? x.id.slice(1) : x.id)}</text></g>`;
    }
    el.innerHTML = s;
    el.setAttribute('aria-label', placed.length
      ? `Sky map with ${placed.length} satellites, ${placed.filter((x) => x.used).length} used`
      : 'Sky map, no satellites yet');
  }

  /* ---------- Signal bars ---------- */

  function signals(el, sats) {
    const bars = sats.map((s) => {
      const h = Math.min(100, (s.snr || 0) * 2);
      return `<div class="bar ${s.used ? 'used' : ''}" data-tip="${satelliteTip(s)}">` +
        `<div class="bar-space"><b>${s.snr || ''}</b><i style="height:${h}%"></i></div><span>${esc(s.id)}</span></div>`;
    }).join('');
    const grid = [50, 40, 30, 20, 10, 0]
      .map((v) => `<div class="grid-line" style="bottom:${v * 2}%"><span>${v}</span></div>`).join('');
    el.innerHTML = `<div class="grid">${grid}</div><div class="bars">${bars}</div>`;
  }

  /* ---------- Heading ---------- */

  function heading(el, course) {
    let s = '<circle class="dial" cx="60" cy="60" r="46"/>';
    for (let a = 0; a < 360; a += 30) {
      s += `<line class="sky-tick" x1="60" y1="14" x2="60" y2="${a % 90 ? 18 : 21}" transform="rotate(${a} 60 60)"/>`;
    }
    for (const [t, x, y] of [['N', 60, 10], ['E', 114, 64], ['S', 60, 118], ['W', 6, 64]]) {
      s += `<text class="axis" x="${x}" y="${y}" text-anchor="middle">${t}</text>`;
    }
    if (course !== null) {
      s += `<path class="needle" d="M60 22L70 78L60 70L50 78Z" transform="rotate(${course} 60 60)"/>`;
    }
    el.innerHTML = s;
  }

  /* ---------- Speed and altitude history ---------- */

  function niceStep(span, count) {
    const raw = span / count;
    const p = 10 ** Math.floor(Math.log10(raw));
    return [1, 2, 5, 10].map((m) => m * p).find((x) => x >= raw);
  }

  function history(el, points, field, unit, minSpan) {
    const W = el.clientWidth;
    const H = 96;
    const end = points.length ? points[points.length - 1].t : 0;
    const recent = points.filter((p) => p[field] !== null && p[field] !== undefined && end - p.t <= 300000 && p.t <= end);
    if (W < 60 || recent.length < 2) {
      el.innerHTML = '<p class="empty">The last 5 minutes will be drawn here.</p>';
      el._points = null;
      return;
    }
    let lo = Math.min(...recent.map((p) => p[field]));
    let hi = Math.max(...recent.map((p) => p[field]));
    if (hi - lo < minSpan) {
      const mid = (hi + lo) / 2;
      const floor = field === 'speed' ? 0 : -Infinity;
      lo = Math.max(floor, mid - minSpan / 2);
      hi = lo + minSpan;
    }
    const step = niceStep(hi - lo, 2);
    lo = Math.floor(lo / step) * step;
    hi = Math.ceil(hi / step) * step;
    const L = 36;
    const start = recent[0].t;
    const x = (t) => L + (t - start) / Math.max(1, end - start) * (W - L - 8);
    const y = (v) => H - 20 - (v - lo) / (hi - lo) * (H - 30);

    let s = `<svg width="${W}" height="${H}" aria-hidden="true">`;
    for (let v = lo; v <= hi + step / 2; v += step) {
      s += `<line class="hair" x1="${L}" x2="${W}" y1="${f1(y(v))}" y2="${f1(y(v))}"/>` +
        `<text class="axis" x="${L - 6}" y="${f1(y(v) + 4)}" text-anchor="end">${+v.toFixed(1)}</text>`;
    }
    const every = Math.ceil(recent.length / 300);
    let d = '';
    let gap = true;
    recent.forEach((p, i) => {
      if (p.gap) gap = true;
      if (i % every && i !== recent.length - 1 && !p.gap) return;
      d += `${gap ? 'M' : 'L'}${f1(x(p.t))} ${f1(y(p[field]))}`;
      gap = false;
    });
    const last = recent[recent.length - 1];
    s += `<path class="line" d="${d}"/><line class="cross" y1="6" y2="${H - 20}" hidden/>` +
      `<circle class="dot" cx="${f1(x(last.t))}" cy="${f1(y(last[field]))}" r="4"/>` +
      `<text class="axis" x="${L}" y="${H - 4}">${ago(end - start)}</text>` +
      `<text class="axis" x="${W - 2}" y="${H - 4}" text-anchor="end">now</text></svg>`;
    el.innerHTML = s;
    el._points = recent.map((p) => ({ x: x(p.t), y: y(p[field]), text: `${p[field].toFixed(1)} ${unit}\n${ago(end - p.t)}` }));
  }

  function ago(ms) {
    const s = Math.round(ms / 1000);
    if (s < 1) return 'now';
    return s < 60 ? `${s} s ago` : `${Math.floor(s / 60)} min ${s % 60 ? (s % 60) + ' s ' : ''}ago`;
  }

  /* ---------- Track chart, framed like a paper sea chart ---------- */

  const ARC_STEPS = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600, 7200, 18000, 36000];

  /** Seconds of arc -> 23°44′15.2″N */
  function arcLabel(sec, step, isLat) {
    const hemi = isLat ? (sec < 0 ? 'S' : 'N') : (sec < 0 ? 'W' : 'E');
    const places = step < 0.1 ? 2 : step < 1 ? 1 : 0;
    const total = +Math.abs(sec).toFixed(places);
    const d = Math.floor(total / 3600);
    const m = Math.floor((total - d * 3600) / 60);
    const s = (total - d * 3600 - m * 60).toFixed(places);
    let out = d + '°';
    if (step < 3600) out += String(m).padStart(2, '0') + '′';
    if (step < 60) out += s.padStart(places ? places + 3 : 2, '0') + '″';
    return out + hemi;
  }

  function track(el, points, current) {
    const W = el.clientWidth;
    const H = el.clientHeight;
    if (W < 80 || H < 80) return;
    if (!points.length) {
      el.innerHTML = '<p class="empty">Your path will be drawn here after the first position.</p>';
      el._points = null;
      return;
    }
    const B = 24;             // frame width
    const iw = W - 2 * B;
    const ih = H - 2 * B;
    let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    for (const p of points) {
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lon < minLon) minLon = p.lon;
      if (p.lon > maxLon) maxLon = p.lon;
    }
    const midLat = (minLat + maxLat) / 2;
    const midLon = (minLon + maxLon) / 2;
    const mLat = 111195;
    const mLon = Math.max(1, mLat * Math.cos(midLat * Math.PI / 180));
    // Never zoom in past 30 m, so normal GPS drift looks as small as it is.
    const scale = Math.min(iw / Math.max(30, (maxLon - minLon) * mLon * 1.2), ih / Math.max(30, (maxLat - minLat) * mLat * 1.2));
    const X = (lon) => B + iw / 2 + (lon - midLon) * mLon * scale;
    const Y = (lat) => B + ih / 2 - (lat - midLat) * mLat * scale;

    let s = `<svg width="${W}" height="${H}" role="img" aria-label="Path travelled, ${points.length} points">` +
      `<rect class="land" x="${B}" y="${B}" width="${iw}" height="${ih}"/>`;

    // Frame: black and white bars, each one step of latitude or longitude long.
    const edge = (isLat) => {
      const perSec = (isLat ? mLat : mLon) * scale / 3600;
      const room = isLat ? ih : iw;
      const step = ARC_STEPS.find((a) => a * perSec >= 18) || 36000;
      const lo = (isLat ? midLat : midLon) * 3600 - room / 2 / perSec;
      const hi = lo + room / perSec;
      const skip = Math.max(1, Math.ceil(105 / (step * perSec)));
      let bars = '';
      let lines = '';
      for (let i = Math.floor(lo / step); i * step < hi; i++) {
        const a = Math.max(lo, i * step);
        const b = Math.min(hi, (i + 1) * step);
        const from = isLat ? Y(b / 3600) : X(a / 3600);
        const len = (b - a) * perSec;
        if (i % 2 === 0) {
          bars += isLat
            ? `<path class="frame-bar" d="M${B - 5} ${f1(from)}h5v${f1(len)}h-5zM${W - B} ${f1(from)}h5v${f1(len)}h-5z"/>`
            : `<path class="frame-bar" d="M${f1(from)} ${B - 5}h${f1(len)}v5h-${f1(len)}zM${f1(from)} ${H - B}h${f1(len)}v5h-${f1(len)}z"/>`;
        }
        if (i % skip === 0 && i * step >= lo) {
          const at = isLat ? Y(i * step / 3600) : X(i * step / 3600);
          const label = arcLabel(i * step, step, isLat);
          const fits = isLat ? at > B + 48 && at < H - B - 48 : at > B + 48 && at < W - B - 48;
          lines += isLat ? `<path class="graticule" d="M${B} ${f1(at)}H${W - B}"/>` : `<path class="graticule" d="M${f1(at)} ${B}V${H - B}"/>`;
          if (fits) {
            lines += isLat
              ? `<text class="axis" text-anchor="middle" transform="translate(13 ${f1(at)}) rotate(-90)">${label}</text>`
              : `<text class="axis" text-anchor="middle" x="${f1(at)}" y="${H - 5}">${label}</text>`;
          }
        }
      }
      return lines + bars;
    };
    s += edge(true) + edge(false) +
      `<path class="frame" d="M${B} ${B}H${W - B}V${H - B}H${B}ZM${B - 5} ${B - 5}H${W - B + 5}V${H - B + 5}H${B - 5}Z"/>`;

    const every = Math.ceil(points.length / 1500);
    let d = '';
    let gap = true;
    points.forEach((p, i) => {
      if (p.gap) gap = true;
      if (i % every && i !== points.length - 1 && !p.gap) return;
      d += `${gap ? 'M' : 'L'}${f1(X(p.lon))} ${f1(Y(p.lat))}`;
      gap = false;
    });
    const first = points[0];
    const last = points[points.length - 1];
    s += `<path class="path" d="${d}"/>`;
    if (points.length > 1) s += `<circle class="start" cx="${f1(X(first.lon))}" cy="${f1(Y(first.lat))}" r="5"/>`;
    const lx = f1(X(last.lon));
    const ly = f1(Y(last.lat));
    if (current && last.course !== null) {
      s += `<path class="here" d="M0 -13L8 9L0 4L-8 9Z" transform="translate(${lx} ${ly}) rotate(${last.course})"/>`;
    } else {
      s += `<circle class="here" cx="${lx}" cy="${ly}" r="7"/>`;
    }

    // Scale bar
    const step = niceStep(iw / scale / 4, 1);
    const len = step * scale;
    const by = H - B - 14;
    s += `<path class="scale" d="M${B + 14} ${by - 5}v5h${f1(len)}v-5"/>` +
      `<text class="scale-text" x="${B + 14}" y="${by - 10}">${step >= 1000 ? step / 1000 + ' km' : step + ' m'}</text></svg>`;
    el.innerHTML = s;
    el._points = points.filter((_, i) => i % every === 0 || i === points.length - 1).map((p) => ({
      x: X(p.lon), y: Y(p.lat), near: true,
      text: [new Date(p.t).toLocaleTimeString(), p.speed === null ? '' : `${p.speed.toFixed(1)} km/h`,
        p.alt === null ? '' : `${p.alt.toFixed(1)} m high`].filter(Boolean).join('\n'),
    }));
  }

  /* ---------- Small line beside each reading ---------- */

  function spark(values) {
    if (values.length < 2) return '';
    const lo = Math.min(...values);
    const span = Math.max(...values) - lo || 1;
    const d = values.map((v, i) => `${i ? 'L' : 'M'}${f1(i / (values.length - 1) * 70 + 1)} ${f1(19 - (v - lo) / span * 16)}`).join('');
    return `<svg class="spark" width="72" height="22" aria-hidden="true"><path class="line" d="${d}"/></svg>`;
  }

  /* ---------- One tooltip for everything ---------- */

  const tip = document.createElement('div');
  tip.id = 'tip';
  tip.hidden = true;
  document.addEventListener('DOMContentLoaded', () => document.body.append(tip));

  function showTip(text, x, y) {
    tip.textContent = text;
    tip.hidden = false;
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    tip.style.left = Math.max(6, Math.min(innerWidth - w - 6, x - w / 2)) + 'px';
    tip.style.top = (y - h - 14 < 6 ? y + 18 : y - h - 14) + 'px';
  }

  function onPoint(e) {
    const marked = e.target.closest && e.target.closest('[data-tip]');
    if (marked) return showTip(marked.dataset.tip, e.clientX, e.clientY);
    const plot = e.target.closest && e.target.closest('.plot');
    document.querySelectorAll('.cross:not([hidden])').forEach((c) => c.setAttribute('hidden', ''));
    if (plot && plot._points) {
      const box = plot.getBoundingClientRect();
      const px = e.clientX - box.left;
      const py = e.clientY - box.top;
      let best = null;
      let bestD = Infinity;
      for (const p of plot._points) {
        const dist = p.near ? Math.hypot(p.x - px, p.y - py) : Math.abs(p.x - px);
        if (dist < bestD) { bestD = dist; best = p; }
      }
      if (best && (!best.near || bestD < 28)) {
        const cross = plot.querySelector('.cross');
        if (cross) {
          cross.removeAttribute('hidden');
          cross.setAttribute('x1', best.x);
          cross.setAttribute('x2', best.x);
        }
        return showTip(best.text, box.left + best.x, box.top + best.y);
      }
    }
    tip.hidden = true;
  }
  document.addEventListener('pointermove', onPoint);
  document.addEventListener('pointerdown', onPoint);
  document.addEventListener('scroll', () => { tip.hidden = true; }, { passive: true, capture: true });

  window.Charts = { sky, signals, heading, history, track, spark, signalWord, arcLabel, esc };
})();
