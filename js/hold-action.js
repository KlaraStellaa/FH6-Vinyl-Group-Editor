'use strict';
(function () {
  const HOLD_MS = 2000;
  const RING_PAD = 4;         
  const MOVE_TOL = 22;        

  const ring = { el: null, svg: null, path: null, hideT: 0 };

  function ringEl() {
    if (ring.el && ring.el.isConnected) return ring.el;
    const d = document.createElement('div');
    d.id = 'holdRing';
    d.setAttribute('aria-hidden', 'true');
    d.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path></path></svg>';
    document.body.appendChild(d);
    ring.el = d;
    ring.svg = d.querySelector('svg');
    ring.path = d.querySelector('path');
    ring.path.setAttribute('pathLength', '1000');
    ring.path.setAttribute('stroke-dasharray', '1000');
    return d;
  }

  function ringD(w, h, r) {
    const R = Math.max(0, Math.min(r, Math.min(w, h) / 2));
    const f = n => Math.round(n * 100) / 100;
    return 'M' + f(w / 2) + ' 0' +
      'H' + f(R) +
      'A' + f(R) + ' ' + f(R) + ' 0 0 0 0 ' + f(R) +
      'V' + f(h - R) +
      'A' + f(R) + ' ' + f(R) + ' 0 0 0 ' + f(R) + ' ' + f(h) +
      'H' + f(w - R) +
      'A' + f(R) + ' ' + f(R) + ' 0 0 0 ' + f(w) + ' ' + f(h - R) +
      'V' + f(R) +
      'A' + f(R) + ' ' + f(R) + ' 0 0 0 ' + f(w - R) + ' 0' +
      'Z';
  }

  function ringSet(p) {
    if (!ring.path) return;
    const v = 1000 * Math.max(0, Math.min(1, p));
    ring.path.setAttribute('stroke-dashoffset', String(1000 - v));
  }

  function ringHide() {
    if (ring.el) ring.el.classList.remove('sve-show');
  }

  function ringShow(btn) {
    const b = btn.getBoundingClientRect();
    if (!b.width || !b.height) return false;
    const el = ringEl();
    const w = b.width + RING_PAD * 2, h = b.height + RING_PAD * 2;
    let radius = 10;
    try {
      const rr = parseFloat(getComputedStyle(btn).borderTopLeftRadius || '');
      if (isFinite(rr)) radius = rr;
    } catch (e) {   }
    el.style.left = Math.round(b.left - RING_PAD) + 'px';
    el.style.top = Math.round(b.top - RING_PAD) + 'px';
    el.style.width = Math.round(w) + 'px';
    el.style.height = Math.round(h) + 'px';
    ring.svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
    ring.path.setAttribute('d', ringD(w, h, radius + RING_PAD));
    ringSet(0);
    if (ring.hideT) { clearTimeout(ring.hideT); ring.hideT = 0; }
    el.classList.add('sve-show');
    return true;
  }

  App.holdBind = function (opts) {
    if (!opts || !opts.btn) return null;
    const btn = opts.btn;
    const host = opts.host || btn.parentNode || btn;
    const dur = Math.max(300, opts.duration || HOLD_MS);
    let st = null;         
    let fired = false;     

    function stopWatch() {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('resize', onBlur);
      const bar = document.getElementById('selToolbar');
      if (bar) bar.removeEventListener('scroll', onBlur);
    }
    function clear(fade) {
      if (!st) return;
      if (st.timer) clearTimeout(st.timer);
      if (st.raf) cancelAnimationFrame(st.raf);
      st = null;
      stopWatch();
      if (fade !== false) ringHide();
    }
    function onMove(e) {
      if (!st) return;
      if (Math.abs(e.clientX - st.x) > MOVE_TOL || Math.abs(e.clientY - st.y) > MOVE_TOL) clear();
    }
    function onUp() { clear(); }
    function onBlur() { clear(); }

    function startHold(info) {
      fired = false;                        
      if (!ringShow(btn)) return false;
      st = {
        t0: performance.now(), raf: 0, timer: 0,
        x: info.x, y: info.y, key: !!info.key, code: info.code || ''
      };
      if (!info.key) {
        window.addEventListener('pointermove', onMove, true);
        window.addEventListener('pointerup', onUp, true);
        window.addEventListener('pointercancel', onUp, true);
        const bar = document.getElementById('selToolbar');
        if (bar) bar.addEventListener('scroll', onBlur);
      }
      window.addEventListener('blur', onBlur);
      window.addEventListener('resize', onBlur);
      const tick = () => {
        if (!st) return;
        ringSet((performance.now() - st.t0) / dur);
        if (st) st.raf = requestAnimationFrame(tick);
      };
      st.raf = requestAnimationFrame(tick);
      st.timer = setTimeout(fire, dur);
      return true;
    }

    function fire() {
      if (!st) return;
      const wasKey = !!st.key;
      clear(false);
      fired = !wasKey;
      ringSet(1);
      if (ring.hideT) clearTimeout(ring.hideT);
      ring.hideT = setTimeout(ringHide, 150);
      try { if (opts.onHold) opts.onHold(); }
      catch (e) { console.warn('[hold] 长按动作失败', String(e && e.message || e)); }
    }

    host.addEventListener('pointerdown', e => {
      if (e.button !== 0 || st) return;
      if (btn.disabled && !opts.allowDisabled) return;
      if (App.help && App.help.isArmed && App.help.isArmed()) return;
      startHold({ x: e.clientX, y: e.clientY });
    });

    btn.addEventListener('click', e => {
      if (fired && e.detail !== 0) { fired = false; return; }
      fired = false;
      if (btn.disabled) return;
      if (opts.onClick) opts.onClick();
    });

    function boundCombos() {
      const KM = window.SVE_KEYMAP;
      const out = [];
      if (!KM || !App.keymap) return out;
      const act = App.xbind && App.xbind.ACT && App.xbind.ACT[btn.id];
      if (act) (App.keymap.combos(act) || []).forEach(c => out.push(c));
      const extra = (App.xbind && App.xbind.map && App.xbind.map[btn.id]) || [];
      extra.forEach(c => out.push(c));
      return out.filter(c => !KM.isMouseCombo(c));
    }
    function keyHit(e) {
      const KM = window.SVE_KEYMAP;
      if (!KM) return false;
      return boundCombos().some(c => KM.matchesEvent(c, e));
    }
    function keyAllowed(e) {
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return false;
      if (t && t.closest && t.closest('#speedPanel')) return false;
      if (App.keymapUI && (App.keymapUI.isOpen() || App.keymapUI.capturing)) return false;
      if (App.xbind && App.xbind.picking) return false;
      if (App.help && App.help.isArmed && App.help.isArmed()) return false;
      if (App.Home && App.Home.shown) return false;
      if (App.state && App.state.edit) return false;
      if (btn.disabled && !opts.allowDisabled) return false;
      return true;
    }
    function swallow(e) {
      e.preventDefault();
      e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    }
    function onKeyDown(e) {
      if (!opts.keyHold) return;
      if (e.repeat) {
        if (st && st.key && e.code === st.code) swallow(e);
        return;
      }
      if (st) return;
      if (!keyHit(e)) return;
      if (!keyAllowed(e)) return;
      if (!startHold({ key: true, code: e.code })) return;    
      swallow(e);
    }
    function onKeyUp(e) {
      if (!opts.keyHold || !st || !st.key) return;
      if (e.code !== st.code) return;
      clear();
      if (!btn.disabled && opts.onClick) {
        try { opts.onClick(); }
        catch (err) { console.warn('[hold] 单击动作失败', String(err && err.message || err)); }
      }
    }

    if (App.siTipBind && host !== btn) {
      App.siTipBind(host, () => btn.getAttribute('data-orig-text') || '');
    }

    if (opts.keyHold) {
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('keyup', onKeyUp, true);
    }

    if (App.i18n && typeof App.i18n.onApply === 'function') App.i18n.onApply(() => clear());

    return { cancel: () => clear() };
  };
})();
