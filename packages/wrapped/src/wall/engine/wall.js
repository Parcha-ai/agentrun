/* The wall. One LED bulb lattice, drawn on canvas. Direction A, AgentRun Unwrapped 2026.
   A card is a state of the wall: every cell has a level 0..1. Level sets dot size and core heat.
   Light is core #FFF0D6, bloom amber #FFB547, shade ember #C75300. One cell (or cluster) may be #FF8700. */
(function () {
  const INK = '#0B0C0E', NIGHT = '#191A1D';
  const STEPS = [0, 0.1, 0.2, 0.34, 0.5, 0.68, 0.84, 1];

  // ---------- noise ----------
  function hash2(x, y, s) { const n = Math.sin(x * 127.1 + y * 311.7 + s * 74.7) * 43758.5453; return n - Math.floor(n); }
  function sm(t) { return t * t * (3 - 2 * t); }
  function noise2(x, y, s) {
    const xi = Math.floor(x), yi = Math.floor(y), xf = sm(x - xi), yf = sm(y - yi);
    const a = hash2(xi, yi, s), b = hash2(xi + 1, yi, s), c = hash2(xi, yi + 1, s), d = hash2(xi + 1, yi + 1, s);
    return a + (b - a) * xf + (c - a) * yf + (a - b - c + d) * xf * yf;
  }
  function fbm(x, y, s) { return (noise2(x, y, s) + 0.5 * noise2(x * 2.03, y * 2.03, s + 9)) / 1.5; }
  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function quant(v) { let b = 0, bd = 9; for (const s of STEPS) { const d = Math.abs(s - v); if (d < bd) { bd = d; b = s; } } return b; }

  // Waves. Each returns (c, r) -> 0..1. Units are cells, so a wave keeps its look at any pitch.
  const waves = {
    // tall soft blobs, column by column, after csms-007
    streak(seed, sx, sy, lo, contrast) {
      sx = sx || 0.28; sy = sy || 0.085; lo = lo == null ? 0.5 : lo; contrast = contrast || 2.2;
      return (c, r) => {
        const j = (hash2(c, 0, seed) - 0.5) * 3;
        let n = fbm(c * sx, (r + j) * sy, seed);
        n = clamp((n - 0.5) * contrast + 0.5, 0, 1);
        return lo + (1 - lo) * sm(n);
      };
    },
    // a band of light passing through on a slant, after csms-004
    band(angle, len, phase, lo, sharp) {
      const ca = Math.cos(angle), sa = Math.sin(angle); lo = lo == null ? 0.45 : lo; sharp = sharp || 1;
      return (c, r) => {
        const t = (c * ca + r * sa) / len + phase;
        let v = 0.5 + 0.5 * Math.cos(t * Math.PI * 2);
        v = Math.pow(v, sharp);
        return lo + (1 - lo) * v;
      };
    },
    flat(v) { return () => v; },
    mul(a, b) { return (c, r) => a(c, r) * b(c, r); },
    max(a, b) { return (c, r) => Math.max(a(c, r), b(c, r)); }
  };

  function Wall(cfg) {
    const W = cfg.W, H = cfg.H, p = cfg.pitch;
    const cols = cfg.cols || Math.floor(W / p), rows = cfg.rows || Math.floor(H / p);
    const ox = cfg.ox != null ? cfg.ox : (W - (cols - 1) * p) / 2;
    const oy = cfg.oy != null ? cfg.oy : (H - (rows - 1) * p) / 2;
    const lvl = new Float32Array(cols * rows);      // lit level
    const hot = new Uint8Array(cols * rows);        // 1 = the orange cell
    const gone = new Float32Array(cols * rows);     // 1 = no bulb here at all (0..1)
    const solid = new Uint8Array(cols * rows);      // 1 = fully inside a stamped stroke (only these may neck, when cfg.fuseSolid)
    const dim = new Uint8Array(cols * rows);        // 1 = an unlit bulb that belongs to a chart: drawn larger, in graphite
    const free = [];                                // bulbs off the lattice (a dial): {x, y, L, size, hot, dim}
    const self = {
      W, H, p, cols, rows, ox, oy, lvl, hot, gone, solid, dim, free, waves, noise2, fbm, hash2, clamp, sm,
      X: c => ox + c * p, Y: r => oy + r * p,
      col: x => Math.round((x - ox) / p), row: y => Math.round((y - oy) / p),
      i: (c, r) => r * cols + c,
      inb: (c, r) => c >= 0 && r >= 0 && c < cols && r < rows,
      set(c, r, v) { if (self.inb(c, r)) lvl[r * cols + c] = v; },
      add(c, r, v) { if (self.inb(c, r)) lvl[r * cols + c] = Math.max(lvl[r * cols + c], v); },
      get(c, r) { return self.inb(c, r) ? lvl[r * cols + c] : 0; },
      orange(c, r) { if (self.inb(c, r)) hot[r * cols + c] = 1; }
    };

    // ---------- rasterise a shape and sample it into the lattice ----------
    // paint(g) draws white on a W x H canvas. Returns coverage per cell.
    self.sample = function (paint) {
      const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
      const g = cv.getContext('2d', { willReadFrequently: true });
      g.fillStyle = '#fff'; paint(g);
      const d = g.getImageData(0, 0, W, H).data;
      const cov = new Float32Array(cols * rows);
      const h = p / 2;
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const x0 = Math.max(0, Math.round(ox + c * p - h)), x1 = Math.min(W, Math.round(ox + c * p + h));
        const y0 = Math.max(0, Math.round(oy + r * p - h)), y1 = Math.min(H, Math.round(oy + r * p + h));
        if (x1 <= x0 || y1 <= y0) continue;
        let s = 0;
        for (let y = y0; y < y1; y++) { let k = (y * W + x0) * 4 + 3; for (let x = x0; x < x1; x++, k += 4) s += d[k]; }
        cov[r * cols + c] = s / (255 * (x1 - x0) * (y1 - y0));
      }
      return cov;
    };

    // Text set in Geist SemiBold (figures) and sampled. x is the left ink edge, y the baseline.
    // o: {text, size, x, y, ls(em), font, wave, gain, thr, align}
    self.measure = function (text, size, ls, font) {
      const g = document.createElement('canvas').getContext('2d');
      g.font = (font || '600 SIZEpx Geist').replace('SIZE', size); g.letterSpacing = ((ls == null ? -0.06 : ls) * size) + 'px';
      const m = g.measureText(text);
      return { left: m.actualBoundingBoxLeft, right: m.actualBoundingBoxRight, w: m.actualBoundingBoxLeft + m.actualBoundingBoxRight, asc: m.actualBoundingBoxAscent, desc: m.actualBoundingBoxDescent, adv: m.width };
    };
    self.fit = function (text, width, ls, font) { const m = self.measure(text, 1000, ls, font); return 1000 * width / m.w; };
    self.text = function (o) {
      const ls = o.ls == null ? -0.06 : o.ls, font = (o.font || '600 SIZEpx Geist').replace('SIZE', o.size);
      const m = self.measure(o.text, o.size, ls, o.font);
      let x = o.x + m.left; if (o.align === 'right') x = o.x - m.right; if (o.align === 'center') x = o.x - (m.right - m.left) / 2;
      const cov = self.sample(g => { g.font = font; g.letterSpacing = (ls * o.size) + 'px'; g.textBaseline = 'alphabetic'; g.fillText(o.text, x, o.y); });
      self.stamp(cov, o);
      return { x0: x - m.left, x1: x + m.right, top: o.y - m.asc, bottom: o.y + m.desc, cov };
    };
    // Words on cells: Geist Pixel Square, one font pixel per cell, set one cell tighter (TYPE-07).
    // Returns a bitmap of cells. The face draws on a 38/1000 em pixel, caps 19 pixels tall.
    self.pixelBitmap = function (text, track) {
      const fs = 1000 / 38, tr = track == null ? -1 : track;
      const cv = document.createElement('canvas'); cv.width = 400; cv.height = 40;
      const g = cv.getContext('2d', { willReadFrequently: true }); g.font = fs + 'px "Geist Pixel Square"'; g.fillStyle = '#fff'; g.textBaseline = 'alphabetic';
      let x = 2; for (const ch of text) { g.fillText(ch, x, 26); x += Math.round(g.measureText(ch).width) + tr; }
      const wd = x - tr - 2, d = g.getImageData(2, 0, wd, 40).data, bm = [];
      for (let y = 0; y < 40; y++) { const row = []; for (let xx = 0; xx < wd; xx++) row.push(d[(y * wd + xx) * 4 + 3] > 127 ? 1 : 0); bm.push(row); }
      return { w: wd, rows: bm, base: 26, cap: 19 };
    };
    // c0 is the left cell, rBase the row just under the baseline (first row below the letters)
    self.pixelText = function (o) {
      const bm = self.pixelBitmap(o.text, o.track), wave = o.wave || waves.flat(1), cells = [];
      for (let y = 0; y < 40; y++) for (let x = 0; x < bm.w; x++) if (bm.rows[y][x]) {
        const c = o.c0 + x, r = o.rBase - (bm.base - y);
        if (self.inb(c, r)) { lvl[r * cols + c] = (o.gain || 1) * wave(c, r); cells.push([c, r]); }
      }
      return { w: bm.w, cells };
    };
    // cov -> levels. Edge cells with part coverage become smaller dots, so curves stay smooth.
    self.stamp = function (cov, o) {
      const wave = o.wave || waves.flat(1), gain = o.gain == null ? 1 : o.gain, thr = o.thr == null ? 0.4 : o.thr, full = o.full || 0.8;
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const k = r * cols + c, v = cov[k];
        if (v < thr) continue;
        const e = Math.pow(clamp((v - thr * 0.5) / (full - thr * 0.5), 0, 1), 1.1);
        const L = gain * wave(c, r) * (0.42 + 0.58 * e);
        if (o.replace) lvl[k] = L; else lvl[k] = Math.max(lvl[k], L);
        if (v >= full) solid[k] = 1;
      }
    };
    // dark moat: lower ambient cells near a stamped shape so the figure reads
    self.moat = function (cov, reach, floor) {
      const R = reach || 2;
      const near = new Float32Array(cols * rows);
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        if (cov[r * cols + c] < 0.3) continue;
        for (let dr = -R; dr <= R; dr++) for (let dc = -R; dc <= R; dc++) {
          const cc = c + dc, rr = r + dr; if (!self.inb(cc, rr)) continue;
          const d = Math.max(0, 1 - Math.hypot(dc, dr) / (R + 0.5));
          near[rr * cols + cc] = Math.max(near[rr * cols + cc], d);
        }
      }
      return near;
    };
    // ambient: the wall breathing at low level. field(c,r)->0..1, kept out of shapes by moat
    self.ambient = function (field, near, cap) {
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const k = r * cols + c; if (lvl[k] > 0) continue;
        let v = field(c, r); if (near) { if (near[k] > 0.3) v = 0; else v *= 1 - near[k] * 2; }
        lvl[k] = Math.min(cap || 1, v);
      }
    };

    // ---------- draw ----------
    self.draw = function (canvas) {
      const ctx = canvas.getContext('2d');
      canvas.width = W; canvas.height = H;
      ctx.fillStyle = INK; ctx.fillRect(0, 0, W, H);
      const proj = cfg.project || ((x, y) => ({ x, y, s: 1 }));
      const calm = cfg.calm || (() => 1);         // 0..1 multiplier on everything (type zones)
      const unlitA = cfg.unlit == null ? 1 : cfg.unlit;
      const rmax = cfg.rmax || 0.5, rmin = cfg.rmin || 0.1;
      const halo = cfg.halo == null ? 1 : cfg.halo;   // near walls with fat bulbs need less, or the gaps fill with amber

      // 1. unlit bulbs. The board exists before it lights.
      if (unlitA > 0) {
        ctx.fillStyle = NIGHT;
        for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
          const k = r * cols + c; if (gone[k] >= 1) continue;
          const q = proj(ox + c * p, oy + r * p); if (q.x < -p || q.y < -p || q.x > W + p || q.y > H + p) continue;
          const a = unlitA * (1 - gone[k]) * (0.3 + 0.7 * calm(q.x, q.y));
          ctx.globalAlpha = a;
          ctx.beginPath(); ctx.arc(q.x, q.y, Math.max(1.1, p * (cfg.unlitR || 0.12) * q.s), 0, 6.2832); ctx.fill();
        }
        ctx.globalAlpha = 1;
      }
      // unlit bulbs that belong to a chart (a dark day, the rest of a dial track): larger, graphite
      ctx.fillStyle = '#2C2E33';
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const k = r * cols + c; if (!dim[k] || hot[k] || lvl[k] > 0) continue;
        const q = proj(ox + c * p, oy + r * p); ctx.beginPath(); ctx.arc(q.x, q.y, p * (cfg.dimR || 0.2) * q.s, 0, 6.2832); ctx.fill();
      }
      for (const f of free) if (f.dim && !f.hot && !(f.L > 0)) { ctx.beginPath(); ctx.arc(f.x, f.y, f.size * (cfg.dimR || 0.2), 0, 6.2832); ctx.fill(); }

      // 2. lit layer and bloom source
      const lit = document.createElement('canvas'); lit.width = W; lit.height = H;
      const g = lit.getContext('2d'); g.globalCompositeOperation = 'lighter';
      const src = document.createElement('canvas'); src.width = W; src.height = H;
      const b = src.getContext('2d');
      const Q = new Float32Array(cols * rows);
      for (let k = 0; k < Q.length; k++) Q[k] = hot[k] ? 0 : quant(clamp(lvl[k], 0, 1));
      const fuse = cfg.fuse == null ? 0.95 : cfg.fuse;
      function bulb(x, y, rad, L) {
        // halo: amber falling to ember
        const hr = rad * (1.7 + 0.7 * L) + 1.5;
        let gr = g.createRadialGradient(x, y, rad * 0.55, x, y, hr);
        gr.addColorStop(0, `rgba(255,181,71,${halo * (0.2 * L + 0.06)})`);
        gr.addColorStop(0.45, `rgba(232,130,30,${halo * (0.1 * L + 0.01)})`);
        gr.addColorStop(1, 'rgba(199,83,0,0)');
        g.fillStyle = gr; g.beginPath(); g.arc(x, y, hr, 0, 6.2832); g.fill();
        // core: white hot. Dim bulbs are small and a touch warmer, never orange.
        const heat = clamp(0.35 + 0.75 * L, 0, 1);
        const cr = Math.round(255), cg = Math.round(214 + (243 - 214) * heat), cb = Math.round(150 + (222 - 150) * heat);
        gr = g.createRadialGradient(x, y, 0, x, y, rad);
        gr.addColorStop(0, `rgba(255,${Math.min(255, cg + 8)},${Math.min(255, cb + 18)},1)`);
        gr.addColorStop(0.8, `rgba(${cr},${cg},${cb},1)`);
        gr.addColorStop(0.93, `rgba(255,${cg - 8},${cb - 26},0.75)`);
        gr.addColorStop(1, 'rgba(255,181,71,0)');
        g.fillStyle = gr; g.beginPath(); g.arc(x, y, rad, 0, 6.2832); g.fill();
        b.fillStyle = `rgba(255,181,71,${Math.pow(L, 1.25)})`;
        b.beginPath(); b.arc(x, y, rad * 1.15, 0, 6.2832); b.fill();
        return { cg, cb };
      }
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const k = r * cols + c; let L = Q[k]; if (L <= 0 || gone[k] >= 1) continue;
        const q = proj(ox + c * p, oy + r * p); if (q.x < -2 * p || q.y < -2 * p || q.x > W + 2 * p || q.y > H + 2 * p) continue;
        const cm = calm(q.x, q.y); if (cm < 1) { L = quant(L * cm); if (L <= 0) continue; }
        const rad = p * q.s * (rmin + (rmax - rmin) * Math.pow(L, 0.85));
        const { cg, cb } = bulb(q.x, q.y, rad, L);
        // fuse with the bulb below when both run hot (csms-007)
        if (fuse && L >= fuse && r + 1 < rows && Q[k + cols] >= fuse && (!cfg.fuseSolid || (solid[k] && solid[k + cols]))) {
          const q2 = proj(ox + c * p, oy + (r + 1) * p);
          // a soft neck between the two, so a hot column reads as a string of pearls, not a bar
          g.fillStyle = `rgba(255,${cg},${cb},0.92)`;
          g.beginPath(); g.ellipse(q.x, (q.y + q2.y) / 2, rad * (cfg.neck || 0.62), (q2.y - q.y) / 2, 0, 0, 6.2832); g.fill();
        }
      }
      for (const f of free) { const L = f.hot ? 0 : quant(clamp(f.L || 0, 0, 1)); if (L > 0) bulb(f.x, f.y, f.size * (rmin + (rmax - rmin) * Math.pow(L, 0.85)), L); }
      // one bloom pass, tight then wide, only where it is bright
      const bl = cfg.bloom || {};
      g.save();
      g.globalCompositeOperation = 'lighter';
      g.filter = `blur(${(bl.tight || 0.55) * p}px)`; g.globalAlpha = bl.tightA == null ? 0.3 : bl.tightA; g.drawImage(src, 0, 0);
      // wide pass, ember tinted
      const em = document.createElement('canvas'); em.width = W; em.height = H; const e = em.getContext('2d');
      e.drawImage(src, 0, 0); e.globalCompositeOperation = 'source-in'; e.fillStyle = '#D9690E'; e.fillRect(0, 0, W, H);
      g.filter = `blur(${bl.wide || 70}px)`; g.globalAlpha = bl.wideA == null ? 0.5 : bl.wideA; g.drawImage(em, 0, 0);
      g.restore();

      if (cfg.beforeLit) cfg.beforeLit(ctx, lit, self);
      ctx.globalCompositeOperation = 'lighter'; ctx.drawImage(lit, 0, 0); ctx.globalCompositeOperation = 'source-over';
      if (cfg.afterLit) cfg.afterLit(ctx, lit, self);

      // 3. the one orange cell (or cluster). Flat #FF8700, a short orange halo.
      const hots = [];
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) if (hot[r * cols + c]) { const q = proj(ox + c * p, oy + r * p); hots.push({ x: q.x, y: q.y, rad: p * q.s * (cfg.hotR || 0.42) }); }
      for (const f of free) if (f.hot) hots.push({ x: f.x, y: f.y, rad: f.size * (cfg.hotR || 0.42) });
      for (const q of hots) {
        const rad = q.rad;
        ctx.globalCompositeOperation = 'lighter';
        const gr = ctx.createRadialGradient(q.x, q.y, rad * 0.8, q.x, q.y, rad * 3.2);
        gr.addColorStop(0, 'rgba(255,135,0,0.42)'); gr.addColorStop(0.4, 'rgba(255,135,0,0.12)'); gr.addColorStop(1, 'rgba(255,135,0,0)');
        ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(q.x, q.y, rad * 3.2, 0, 6.2832); ctx.fill();
        ctx.globalCompositeOperation = 'source-over';
        ctx.fillStyle = INK; ctx.beginPath(); ctx.arc(q.x, q.y, rad + 0.5, 0, 6.2832); ctx.fill();
        ctx.fillStyle = '#FF8700'; ctx.beginPath(); ctx.arc(q.x, q.y, rad, 0, 6.2832); ctx.fill();
      }

      // 4. grain, last
      const amp = cfg.grain == null ? 9 : cfg.grain;
      if (amp) {
        const im = ctx.getImageData(0, 0, W, H), d = im.data; let s = 1234567;
        for (let k = 0; k < d.length; k += 4) {
          s = (s * 1664525 + 1013904223) >>> 0; const n1 = s / 4294967296; s = (s * 1664525 + 1013904223) >>> 0; const n2 = s / 4294967296;
          const lum = (d[k] + d[k + 1] + d[k + 2]) / 765;
          const n = (n1 + n2 - 1) * amp * (0.45 + 0.9 * Math.min(1, lum * 2.2));
          d[k] = clamp(d[k] + n, 0, 255); d[k + 1] = clamp(d[k + 1] + n, 0, 255); d[k + 2] = clamp(d[k + 2] + n, 0, 255);
        }
        ctx.putImageData(im, 0, 0);
      }
    };
    return self;
  }

  // soft rectangle: 1 outside, `inside` within, feathered
  Wall.calmRects = function (rects) {
    return (x, y) => {
      let m = 1;
      for (const q of rects) {
        const f = q.f || 60, lo = q.v == null ? 0 : q.v;
        const dx = Math.max(q.x - x, 0, x - (q.x + q.w)), dy = Math.max(q.y - y, 0, y - (q.y + q.h));
        const d = Math.hypot(dx, dy), t = Math.min(1, d / f);
        m = Math.min(m, lo + (1 - lo) * t * t * (3 - 2 * t));
      }
      return m;
    };
  };
  Wall.waves = waves;
  window.Wall = Wall;
})();
