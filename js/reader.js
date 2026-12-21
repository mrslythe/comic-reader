// The reader: page-by-page mode (swipe, tap, pinch, double-tap zoom) and vertical scroll mode.
import * as db from './db.js';

const $ = (id) => document.getElementById(id);
const MAX_ZOOM = 5;

export class Reader {
  constructor({ onClose }) {
    this.onClose = onClose;
    this.urls = new Map(); // page index -> object URL
    this.loading = new Map();
    this.comic = null;

    this.ui = $('reader-ui');
    this.paged = $('paged');
    this.track = $('track');
    this.scroller = $('scroller');
    this.strip = $('strip');
    this.slider = $('page-slider');
    this.label = $('page-label');

    $('btn-close-reader').addEventListener('click', () => { this.close(); this.onClose(); });
    $('btn-fit').addEventListener('click', () => this.setFit(this.fit === 'contain' ? 'width' : 'contain'));
    $('btn-mode').addEventListener('click', () => this.setMode(this.mode === 'paged' ? 'scroll' : 'paged'));
    this.slider.addEventListener('input', () => {
      this.label.textContent = `${this.slider.value} / ${this.comic.pageCount}`;
    });
    this.slider.addEventListener('change', () => this.goTo(Number(this.slider.value) - 1));

    // Slides for page mode: previous, current, next.
    this.slides = [0, 1, 2].map(() => {
      const el = document.createElement('div');
      el.className = 'slide';
      const img = document.createElement('img');
      img.alt = '';
      img.draggable = false;
      el.append(img);
      this.track.append(el);
      return { el, img, index: -1, w: 0, h: 0 };
    });

    this.initPagedGestures();
    this.initScrollGestures();

    window.addEventListener('resize', () => {
      if (!this.comic) return;
      if (this.mode === 'paged') this.layoutPaged(true);
      else this.restoreScroll(this.page);
    });
    // Stop iOS from zooming the whole app with its own pinch.
    document.addEventListener('gesturestart', (e) => e.preventDefault());
    document.addEventListener('keydown', (e) => {
      if (!this.comic) return;
      if (e.key === 'ArrowRight' || e.key === ' ') this.next();
      else if (e.key === 'ArrowLeft') this.prev();
      else if (e.key === 'Escape') { this.close(); this.onClose(); }
    });
  }

  async open(comic, defaults) {
    this.comic = comic;
    this.page = Math.min(comic.page || 0, comic.pageCount - 1);
    this.mode = comic.mode || defaults.mode;
    this.fit = comic.fit || defaults.fit;
    $('reader-title').textContent = comic.name;
    this.slider.max = comic.pageCount;
    this.showUI(true);
    this.applyMode();
    this.save();
  }

  close() {
    this.flushSave();
    this.comic = null;
    for (const url of this.urls.values()) URL.revokeObjectURL(url);
    this.urls.clear();
    this.loading.clear();
    this.slides.forEach((s) => { s.img.removeAttribute('src'); s.index = -1; });
    this.strip.textContent = '';
  }

  // ---------- page images ----------
  async url(index) {
    if (this.urls.has(index)) return this.urls.get(index);
    if (!this.loading.has(index)) {
      const comicId = this.comic.id;
      this.loading.set(index, db.getPage(comicId, index).then((blob) => {
        this.loading.delete(index);
        if (!blob || !this.comic || this.comic.id !== comicId) return null;
        const u = URL.createObjectURL(blob);
        this.urls.set(index, u);
        return u;
      }));
    }
    return this.loading.get(index);
  }

  // Free decoded pages far from the current one to keep memory low.
  trimUrls(keep) {
    for (const [i, u] of this.urls) {
      if (Math.abs(i - this.page) > keep) {
        URL.revokeObjectURL(u);
        this.urls.delete(i);
      }
    }
  }

  dims(index) {
    const d = this.comic.dims?.[index];
    return d && d[0] && d[1] ? d : [1000, 1500];
  }

  // ---------- shared ----------
  setMode(mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.applyMode();
    this.save();
  }

  setFit(fit) {
    this.fit = fit;
    this.updateButtons();
    if (this.mode === 'paged') this.layoutPaged(true);
    this.save();
  }

  applyMode() {
    this.updateButtons();
    if (this.mode === 'paged') {
      this.scroller.hidden = true;
      this.strip.textContent = '';
      this.disconnectScroll();
      this.paged.hidden = false;
      this.slides.forEach((s) => { s.index = -1; });
      this.layoutPaged(true);
    } else {
      this.paged.hidden = true;
      this.scroller.hidden = false;
      this.buildStrip();
    }
    this.updateLabel();
  }

  updateButtons() {
    $('btn-mode').textContent = this.mode === 'paged' ? 'Scroll' : 'Pages';
    $('btn-fit').hidden = this.mode !== 'paged';
    $('btn-fit').textContent = this.fit === 'contain' ? 'Fit width' : 'Whole page';
  }

  showUI(show) {
    this.uiVisible = show;
    this.ui.classList.toggle('hidden', !show);
  }

  toggleUI() { this.showUI(!this.uiVisible); }

  updateLabel() {
    if (!this.comic) return;
    this.slider.value = this.page + 1;
    this.label.textContent = `${this.page + 1} / ${this.comic.pageCount}`;
  }

  setPage(index) {
    if (index === this.page) return;
    this.page = index;
    this.updateLabel();
    this.save();
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flushSave(), 400);
  }

  flushSave() {
    clearTimeout(this.saveTimer);
    if (!this.comic) return;
    const patch = { page: this.page, mode: this.mode, fit: this.fit, lastReadAt: Date.now() };
    Object.assign(this.comic, patch);
    db.updateComic(this.comic.id, patch);
  }

  goTo(index) {
    index = Math.max(0, Math.min(this.comic.pageCount - 1, index));
    if (this.mode === 'paged') {
      this.setPage(index);
      this.slides.forEach((s) => { s.index = -1; });
      this.layoutPaged(true);
    } else {
      this.setPage(index);
      this.restoreScroll(index);
    }
  }

  next() {
    if (this.mode === 'paged') this.turn(1);
    else this.scroller.scrollBy({ top: this.scroller.clientHeight * 0.85, behavior: 'smooth' });
  }

  prev() {
    if (this.mode === 'paged') this.turn(-1);
    else this.scroller.scrollBy({ top: -this.scroller.clientHeight * 0.85, behavior: 'smooth' });
  }

  // ---------- page mode ----------
  vw() { return this.paged.clientWidth; }
  vh() { return this.paged.clientHeight; }

  baseSize(index) {
    const [iw, ih] = this.dims(index);
    const vw = this.vw();
    const vh = this.vh();
    const scale = this.fit === 'width' ? vw / iw : Math.min(vw / iw, vh / ih);
    return [iw * scale, ih * scale];
  }

  // Lay out prev / current / next slides around the current page.
  layoutPaged(resetZoom) {
    const roles = [-1, 0, 1];
    const wanted = roles.map((r) => this.page + r);
    // Reuse slides that already show a wanted page.
    const pool = [...this.slides];
    const assigned = new Array(3);
    wanted.forEach((idx, r) => {
      const k = pool.findIndex((s) => s.index === idx);
      if (k >= 0) assigned[r] = pool.splice(k, 1)[0];
    });
    for (let r = 0; r < 3; r++) if (!assigned[r]) assigned[r] = pool.shift();
    this.slides = assigned;

    this.slides.forEach((s, r) => {
      const idx = wanted[r];
      s.el.style.transform = `translateX(${roles[r] * 100}%)`;
      if (idx < 0 || idx >= this.comic.pageCount) {
        s.index = idx;
        s.img.removeAttribute('src');
        s.img.style.visibility = 'hidden';
        return;
      }
      const [w, h] = this.baseSize(idx);
      s.w = w;
      s.h = h;
      s.img.style.width = w + 'px';
      s.img.style.height = h + 'px';
      s.img.style.marginLeft = -w / 2 + 'px';
      s.img.style.marginTop = -h / 2 + 'px';
      if (s.index !== idx) {
        s.index = idx;
        s.img.removeAttribute('src');
        s.img.style.visibility = 'hidden';
        this.url(idx).then((u) => {
          if (u && s.index === idx) {
            s.img.src = u;
            s.img.style.visibility = 'visible';
          }
        });
      }
      if (r !== 1 || resetZoom) {
        // Fit-width pages start at the top.
        this.setTransform(s, 1, 0, h > this.vh() ? (h - this.vh()) / 2 : 0);
      }
    });
    this.track.style.transition = 'none';
    this.track.style.transform = 'translateX(0)';
    this.trimUrls(3);
  }

  get cur() { return this.slides[1]; }

  setTransform(s, scale, tx, ty) {
    s.scale = scale;
    s.tx = tx;
    s.ty = ty;
    s.img.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
  }

  // How far the current image can move in each direction.
  limits(s, scale = s.scale) {
    const cw = s.w * scale;
    const ch = s.h * scale;
    return {
      x: Math.max(0, (cw - this.vw()) / 2),
      y: Math.max(0, (ch - this.vh()) / 2),
    };
  }

  clamp(s, scale, tx, ty) {
    const lim = this.limits(s, scale);
    return [
      Math.max(-lim.x, Math.min(lim.x, tx)),
      Math.max(-lim.y, Math.min(lim.y, ty)),
    ];
  }

  animateTransform(s, scale, tx, ty) {
    s.img.style.transition = 'transform 0.25s ease-out';
    this.setTransform(s, scale, tx, ty);
    setTimeout(() => { s.img.style.transition = ''; }, 260);
  }

  turn(dir) {
    const target = this.page + dir;
    if (target < 0 || target >= this.comic.pageCount) {
      this.bounce(dir);
      return;
    }
    this.animating = true;
    this.track.style.transition = 'transform 0.25s ease-out';
    this.track.style.transform = `translateX(${-dir * this.vw()}px)`;
    setTimeout(() => {
      this.animating = false;
      this.setPage(target);
      this.layoutPaged(true);
    }, 250);
  }

  bounce(dir) {
    this.track.style.transition = 'transform 0.15s ease-out';
    this.track.style.transform = `translateX(${-dir * 30}px)`;
    setTimeout(() => {
      this.track.style.transform = 'translateX(0)';
    }, 150);
    if (dir > 0) this.toast?.('Last page');
  }

  initPagedGestures() {
    const el = this.paged;
    const pointers = new Map();
    let g = null; // current gesture
    let lastTap = { t: 0, x: 0, y: 0 };
    let tapTimer = null;

    const pinchInfo = () => {
      const [a, b] = [...pointers.values()];
      const rect = el.getBoundingClientRect();
      return {
        dist: Math.hypot(a.x - b.x, a.y - b.y),
        mx: (a.x + b.x) / 2 - rect.left - rect.width / 2,
        my: (a.y + b.y) / 2 - rect.top - rect.height / 2,
      };
    };

    const startGesture = () => {
      const s = this.cur;
      if (pointers.size === 2) {
        const p = pinchInfo();
        g = { type: 'pinch', s0: s.scale, tx0: s.tx, ty0: s.ty, ...p, d0: p.dist, mx0: p.mx, my0: p.my };
      } else if (pointers.size === 1) {
        const p = [...pointers.values()][0];
        const lim = this.limits(s);
        g = {
          type: 'pending', x0: p.x, y0: p.y, t0: performance.now(), tx0: s.tx, ty0: s.ty,
          atLeft: s.tx >= lim.x - 1, atRight: s.tx <= -lim.x + 1, moved: false,
        };
      }
    };

    el.addEventListener('pointerdown', (e) => {
      if (this.animating) return;
      el.setPointerCapture?.(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this.cur.img.style.transition = '';
      if (pointers.size > 2) return;
      if (g && g.type === 'swipe') this.track.style.transform = 'translateX(0)';
      startGesture();
    });

    el.addEventListener('pointermove', (e) => {
      if (!pointers.has(e.pointerId) || !g) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const s = this.cur;

      if (g.type === 'pinch' && pointers.size >= 2) {
        const p = pinchInfo();
        const scale = Math.max(0.8, Math.min(MAX_ZOOM * 1.2, g.s0 * (p.dist / g.d0)));
        // Keep the point under the fingers fixed.
        const qx = (g.mx0 - g.tx0) / g.s0;
        const qy = (g.my0 - g.ty0) / g.s0;
        this.setTransform(s, scale, p.mx - qx * scale, p.my - qy * scale);
        return;
      }

      const p = [...pointers.values()][0];
      const dx = p.x - g.x0;
      const dy = p.y - g.y0;
      if (g.type === 'pending') {
        if (Math.hypot(dx, dy) < 8) return;
        g.moved = true;
        const lim = this.limits(s);
        const horizontal = Math.abs(dx) > Math.abs(dy);
        const canSwipe = horizontal && ((dx > 0 && g.atLeft) || (dx < 0 && g.atRight));
        if (canSwipe && (lim.x < 1 || Math.abs(dx) > Math.abs(dy) * 1.2)) {
          g.type = 'swipe';
        } else {
          g.type = 'pan';
        }
        g.x0 = p.x;
        g.y0 = p.y;
        return;
      }
      if (g.type === 'swipe') {
        this.track.style.transition = 'none';
        // Resist at the first and last page.
        const atEnd = (dx > 0 && this.page === 0) || (dx < 0 && this.page === this.comic.pageCount - 1);
        this.track.style.transform = `translateX(${atEnd ? dx / 4 : dx}px)`;
        g.dx = dx;
        g.vt = performance.now();
      } else if (g.type === 'pan') {
        const [tx, ty] = this.clamp(s, s.scale, g.tx0 + dx, g.ty0 + dy);
        this.setTransform(s, s.scale, tx, ty);
      }
    });

    const end = (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.delete(e.pointerId);
      if (!g) return;
      const s = this.cur;

      if (g.type === 'pinch') {
        if (pointers.size === 1) {
          // Settle the zoom, then continue as a pan with the remaining finger.
          this.settleZoom(s);
          startGesture();
          if (g) g.moved = true;
          return;
        }
        this.settleZoom(s);
        g = null;
        return;
      }
      if (pointers.size > 0) return;

      if (g.type === 'swipe') {
        const dx = g.dx || 0;
        const elapsed = performance.now() - g.t0;
        const fast = Math.abs(dx) / Math.max(elapsed, 1) > 0.35;
        if (Math.abs(dx) > this.vw() * 0.2 || (fast && Math.abs(dx) > 30)) {
          const dir = dx < 0 ? 1 : -1;
          const target = this.page + dir;
          if (target >= 0 && target < this.comic.pageCount) {
            this.animating = true;
            this.track.style.transition = 'transform 0.22s ease-out';
            this.track.style.transform = `translateX(${-dir * this.vw()}px)`;
            setTimeout(() => {
              this.animating = false;
              this.setPage(target);
              this.layoutPaged(true);
            }, 220);
            g = null;
            return;
          }
          if (dir > 0) this.toast?.('Last page');
        }
        this.track.style.transition = 'transform 0.2s ease-out';
        this.track.style.transform = 'translateX(0)';
        g = null;
        return;
      }

      if (!g.moved && e.type === 'pointerup' && performance.now() - g.t0 < 350) {
        const rect = el.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        const now = performance.now();
        if (now - lastTap.t < 300 && Math.hypot(x - lastTap.x, y - lastTap.y) < 40) {
          clearTimeout(tapTimer);
          lastTap.t = 0;
          this.doubleTap(x - rect.width / 2, y - rect.height / 2);
        } else {
          lastTap = { t: now, x, y };
          clearTimeout(tapTimer);
          tapTimer = setTimeout(() => this.singleTap(x / rect.width), 260);
        }
      }
      g = null;
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  settleZoom(s) {
    let scale = Math.max(1, Math.min(MAX_ZOOM, s.scale));
    if (scale < 1.05) scale = 1;
    let [tx, ty] = this.clamp(s, scale, s.tx, s.ty);
    if (scale === 1 && this.fit === 'contain') { tx = 0; ty = 0; }
    this.animateTransform(s, scale, tx, ty);
  }

  doubleTap(cx, cy) {
    const s = this.cur;
    if (s.scale > 1.05) {
      const h = s.h;
      this.animateTransform(s, 1, 0, this.fit === 'width' && h > this.vh() ? this.clamp(s, 1, 0, s.ty / s.scale)[1] : 0);
    } else {
      const scale = 2.5;
      const qx = (cx - s.tx) / s.scale;
      const qy = (cy - s.ty) / s.scale;
      const [tx, ty] = this.clamp(s, scale, cx - qx * scale, cy - qy * scale);
      this.animateTransform(s, scale, tx, ty);
    }
  }

  singleTap(fx) {
    if (this.uiVisible) { this.showUI(false); return; }
    if (fx < 0.3) this.turn(-1);
    else if (fx > 0.7) this.turn(1);
    else this.showUI(true);
  }

  // ---------- scroll mode ----------
  buildStrip() {
    this.disconnectScroll();
    this.zoom = 1;
    this.strip.style.width = '100%';
    this.strip.textContent = '';
    this.pageEls = [];
    for (let i = 0; i < this.comic.pageCount; i++) {
      const [w, h] = this.dims(i);
      const div = document.createElement('div');
      div.className = 'pg';
      div.dataset.index = i;
      div.style.aspectRatio = `${w} / ${h}`;
      this.strip.append(div);
      this.pageEls.push(div);
    }

    // Load images close to the screen, unload far ones.
    this.loadObserver = new IntersectionObserver((entries) => {
      for (const en of entries) {
        const div = en.target;
        const i = Number(div.dataset.index);
        if (en.isIntersecting) {
          if (div.firstChild) continue;
          const img = document.createElement('img');
          img.alt = '';
          img.draggable = false;
          div.append(img);
          this.url(i).then((u) => { if (u && img.isConnected) img.src = u; });
        } else if (div.firstChild) {
          div.textContent = '';
          const u = this.urls.get(i);
          if (u) { URL.revokeObjectURL(u); this.urls.delete(i); }
        }
      }
    }, { root: this.scroller, rootMargin: '150% 0px 150% 0px' });
    this.pageEls.forEach((d) => this.loadObserver.observe(d));

    this.onScroll = () => {
      if (this.scrollRaf) return;
      this.scrollRaf = requestAnimationFrame(() => {
        this.scrollRaf = 0;
        const mid = this.scroller.scrollTop + this.scroller.clientHeight / 3;
        // Binary search for the page at the top third of the screen.
        let lo = 0;
        let hi = this.pageEls.length - 1;
        while (lo < hi) {
          const m = (lo + hi + 1) >> 1;
          if (this.pageEls[m].offsetTop <= mid) lo = m; else hi = m - 1;
        }
        this.setPage(lo);
      });
    };
    this.scroller.addEventListener('scroll', this.onScroll, { passive: true });
    requestAnimationFrame(() => this.restoreScroll(this.page));
  }

  restoreScroll(index) {
    const el = this.pageEls?.[index];
    if (el) this.scroller.scrollTop = el.offsetTop;
  }

  disconnectScroll() {
    this.loadObserver?.disconnect();
    this.loadObserver = null;
    if (this.onScroll) this.scroller.removeEventListener('scroll', this.onScroll);
    this.onScroll = null;
  }

  initScrollGestures() {
    const sc = this.scroller;
    let pinch = null;
    let tap = null;
    let lastTouch = 0;

    const info = (t) => {
      const rect = sc.getBoundingClientRect();
      return {
        dist: Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY),
        fx: (t[0].clientX + t[1].clientX) / 2 - rect.left,
        fy: (t[0].clientY + t[1].clientY) / 2 - rect.top,
      };
    };

    sc.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        const p = info(e.touches);
        pinch = {
          d0: p.dist, z0: this.zoom,
          cx: (sc.scrollLeft + p.fx) / this.zoom, cy: (sc.scrollTop + p.fy) / this.zoom,
        };
        tap = null;
      } else if (e.touches.length === 1) {
        tap = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: performance.now(), top: sc.scrollTop };
      }
    }, { passive: true });

    sc.addEventListener('touchmove', (e) => {
      if (tap && e.touches[0] && Math.hypot(e.touches[0].clientX - tap.x, e.touches[0].clientY - tap.y) > 10) tap = null;
      if (!pinch || e.touches.length < 2) return;
      e.preventDefault();
      const p = info(e.touches);
      const z = Math.max(1, Math.min(4, pinch.z0 * (p.dist / pinch.d0)));
      this.zoom = z;
      this.strip.style.width = z * 100 + '%';
      // Keep the point between the fingers in place. Offsets scale with the strip width.
      sc.scrollLeft = pinch.cx * z - p.fx;
      sc.scrollTop = pinch.cy * z - p.fy;
    }, { passive: false });

    sc.addEventListener('touchend', (e) => {
      lastTouch = performance.now();
      if (e.touches.length < 2) pinch = null;
      if (tap && e.touches.length === 0 && performance.now() - tap.t < 300 && Math.abs(sc.scrollTop - tap.top) < 5) {
        this.toggleUI();
      }
      tap = null;
    });

    // Mouse / desktop: click toggles the toolbar (touch taps are handled above).
    sc.addEventListener('click', () => {
      if (performance.now() - lastTouch > 800) this.toggleUI();
    });
  }
}
