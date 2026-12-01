'use strict';
App.setSelection = function (ids, opts) {
  opts = opts || {};
  App.state.selected = new Set(ids);
  App.syncPanelSelectionClasses();
  App.drawOutlines();
  if (App.state.selected.size) App.startFlash();
  else if (App.stopFlash) App.stopFlash();
  App.updateSelToolbar();
  if (opts.scrollPanel && ids.length === 1) {
    const l = App.findLayer(ids[0]);
    if (l) App.scrollItemToTop(l);
  }
  if (App.state.hideOthers && App.syncHideOthersSelection) App.syncHideOthersSelection();
};

App.toggleLayerSelection = function (layer) {
  const s = new Set(App.state.selected);
  if (s.has(layer.id)) s.delete(layer.id);
  else s.add(layer.id);
  App.state.selectedByTab = s.size >= 1; 
  App.setSelection(Array.from(s));
};

App.hitLayer = function (e) {
  let n = e.target;
  while (n && n !== App.svg) {
    if (n.getAttribute && n.getAttribute('data-layer')) {
      return App.findLayer(parseInt(n.getAttribute('data-layer'), 10));
    }
    n = n.parentNode;
  }
  return null;
};

App.actOnWhiteBoxLayer = function () {
  if (!App.state.layers.length) return;
  if (App.state.plusAnchorActive) return;
  App.state.selBarDismissed = true;
  const ids = App.panelLayers().map(l => l.id);
  let i;
  if (App.lastWheelIdx !== undefined) i = clamp(App.lastWheelIdx, 0, ids.length - 1);
  else if (App.state.selected.size === 1) i = ids.indexOf(Array.from(App.state.selected)[0]);
  else i = 0;
  if (i < 0) i = 0;
  App.lastWheelIdx = i;
  const layer = App.findLayer(ids[i]);
  if (!layer) return;
  const wasSelected = App.state.selected.has(layer.id);
  const legacySingle = App.state.selectedByTab && App.state.selected.size === 1;
  App.state.sweepDir = 0;
  App.state.tabAutoSel = { id: layer.id, prevSelected: wasSelected };
  if (App.state.selected.size === 1 && !wasSelected && !App.state.selectedByTab) {
    App.state.selectedByTab = false;
    App.setSelection([]);
  }
  if (legacySingle && wasSelected) {
    App.state.sweepMode = 'remove';
    App.state.selectedByTab = false;
    App.setSelection([]);
  } else if (wasSelected && App.state.selected.size === 1) {
    App.state.sweepMode = 'add';
    App.state.selectedByTab = true;
    App.setSelection(Array.from(App.state.selected));
  } else if (wasSelected) {
    App.state.sweepMode = 'remove';
    App.toggleLayerSelection(layer);
  } else {
    App.state.sweepMode = 'add';
    App.toggleLayerSelection(layer);
  }
};

App.rollbackTabAutoSel = function () {
  const t = App.state.tabAutoSel;
  if (!t) return null;
  App.state.tabAutoSel = null;
  const l = App.findLayer(t.id);
  if (!l) return t.id;
  if (t.prevSelected && !App.state.selected.has(l.id)) {
    App.state.selected.add(l.id); 
  } else if (!t.prevSelected && App.state.selected.has(l.id)) {
    App.state.selected.delete(l.id); 
  } else {
    return t.id;
  }
  App.state.selectedByTab = App.state.selected.size >= 1;
  App.setSelection(Array.from(App.state.selected));
  return t.id;
};

App.canvasAlphaAt = function (c, layer, clientX, clientY) {
  const doc = App.screenToDoc(clientX, clientY);
  const inv = App.transformChainMat ? App.transformChainMat(layer).inverse() : null;
  let lx;
  if (inv) {
    const q = new DOMPoint(doc.x, doc.y).matrixTransform(inv);
    lx = { x: q.x, y: q.y };
  } else {
    lx = new DOMPoint(clientX, clientY).matrixTransform(layer.el.getScreenCTM().inverse());
  }
  const px = Math.round(lx.x + layer.w / 2), py = Math.round(lx.y + layer.h / 2);
  if (px < 0 || py < 0 || px >= c.width || py >= c.height) return 0;
  return c.getContext('2d', { willReadFrequently: true }).getImageData(px, py, 1, 1).data[3];
};
App.hitLayerPaintedSync = function (clientX, clientY) {
  for (let i = App.state.layers.length - 1; i >= 0; i--) {
    if (App.layerVisibleAtSync(App.state.layers[i], clientX, clientY)) return App.state.layers[i];
  }
  return null;
};
App.layerVisibleAtSync = function (layer, clientX, clientY) {
  if (layer.kind === 'merged') {
    const bb = App.getItemDocBBox(layer);
    const pd = App.screenToDoc(clientX, clientY);
    if (bb.corners && bb.corners.length >= 4 && !App.pointInQuad(pd, bb.corners)) return false;
    for (let j = layer.children.length - 1; j >= 0; j--) {
      if (App.layerVisibleAtSync(layer.children[j], clientX, clientY)) return true;
    }
    return false;
  }
  const b = App.getItemDocBBox(layer);
  if (!b.corners || b.corners.length < 4) return true; 
  const pd = App.screenToDoc(clientX, clientY);
  if (!App.pointInQuad(pd, b.corners)) return false;
  if (layer.kind === 'symbol' && !layer.isMask) {
    if (App.symbolVecHit) {
      const vh = App.symbolVecHit(layer, clientX, clientY);
      if (vh !== null) return vh;
    }
    const c = App.symbolColorCanvasSync(layer.dataUri, layer.color || '#ffffff', Math.max(1, Math.round(layer.w)), Math.max(1, Math.round(layer.h)), App.symbolColorIdent ? App.symbolColorIdent(layer) : null);
    if (!c) return true; 
    return App.canvasAlphaAt(c, layer, clientX, clientY) >= 32;
  }
  return true; 
};

App.onCanvasPointerDown = function (e) {
  if (App.state.spaceDown) return; 
  let rolledId = e && e._rolledId;
  if (App.state.tabDown && rolledId === undefined) rolledId = App.rollbackTabAutoSel();
  let layer = (e.clientX === 0 && e.clientY === 0 && e.target)
    ? App.hitLayer(e)
    : App.hitLayerPaintedSync(e.clientX, e.clientY);
  if (!App.inGroupEditScope(layer)) layer = null;
  if (layer) {
    const top = App.topOf(layer);
    if (App.state.tabDown) {
      App.state.tabGestureUsed = true;
      App.toggleLayerSelection(top);
      const ids = App.panelLayers().map(l => l.id);
      const bi = ids.indexOf(top.id);
      if (bi >= 0) { App.lastWheelIdx = bi; App.syncPanelSelectionClasses(); }
      App.scrollItemToTop(top);
      App.requestFlashRefresh(false);
    } else if (App.state.selected.size > 1 || (App.state.selectedByTab && App.state.selected.size >= 1)) {
      App.state.selBarDismissed = false;
      const ids = App.panelLayers().map(l => l.id);
      const i = ids.indexOf(top.id);
      if (i >= 0) App.lastWheelIdx = i;
      App.syncPanelSelectionClasses();
      App.updateSelToolbar();
      App.requestFlashRefresh();
      App.scrollItemToTop(top);
    } else {
      App.state.selectedByTab = false;
      App.lastWheelIdx = undefined;
      App.state.selBarDismissed = false;
      App.setSelection([top.id], { scrollPanel: true });
    }
  } else {
    if (App.state.replacing || App.state.tabDown) return;
    if (App.state.selected.size > 1 || (App.state.selectedByTab && App.state.selected.size >= 1)) {
      App.state.selBarDismissed = true;
      App.updateSelToolbar();
    } else {
      App.state.selectedByTab = false;
      App.setSelection([]);
    }
  }
};

App.boxSelect = null;
App.startBoxSelect = function (e, mode) {
  if (App.state.tabDown) App.rollbackTabAutoSel();
  const p = App.screenToDoc(e.clientX, e.clientY);
  App.boxSelect = { mode, x0: p.x, y0: p.y, x1: p.x, y1: p.y, startCX: e.clientX, startCY: e.clientY };
  if (!App.boxSelG) {
    App.boxSelG = svgEl('g', { 'pointer-events': 'none' });
    App.overlayG.appendChild(App.boxSelG);
  }
  App.drawBoxSelect();
  try { App.svg.setPointerCapture(e.pointerId); } catch (err) {   }
  if (e.preventDefault) e.preventDefault();
};
App.moveBoxSelect = function (e) {
  if (!App.boxSelect) return;
  const p = App.screenToDoc(e.clientX, e.clientY);
  App.boxSelect.x1 = p.x; App.boxSelect.y1 = p.y;
  App.drawBoxSelect();
};
App.drawBoxSelect = function () {
  const b = App.boxSelect;
  if (!b) return;
  const x = Math.min(b.x0, b.x1), y = Math.min(b.y0, b.y1);
  const w = Math.abs(b.x1 - b.x0), h = Math.abs(b.y1 - b.y0);
  const sc = App.state.view.scale || 1;
  let g = b.el;
  if (!g) {
    g = svgEl('g');
    const rect = svgEl('rect', { fill: 'rgba(78,161,255,.15)', stroke: '#4ea1ff', 'stroke-width': 1.5 / sc, class: 'sve-boxsel' });
    const mark = svgEl('text', {
      class: 'sve-boxsel-mark', 'text-anchor': 'middle', 'dominant-baseline': 'central',
      'font-size': 16 / sc, 'font-weight': 'bold', fill: '#ffffff', stroke: '#1d6fd1',
      'paint-order': 'stroke', 'stroke-width': 3 / sc
    });
    mark.textContent = b.mode === 'add' ? '+' : '−';
    g.appendChild(rect);
    g.appendChild(mark);
    App.boxSelG.appendChild(g);
    b.el = g; b.rect = rect; b.mark = mark;
  }
  b.rect.setAttribute('x', x); b.rect.setAttribute('y', y);
  b.rect.setAttribute('width', w); b.rect.setAttribute('height', h);
  b.rect.setAttribute('stroke-width', 1.5 / sc);
  b.mark.setAttribute('x', x + w); 
  b.mark.setAttribute('y', y);
  b.mark.setAttribute('font-size', 16 / sc);
  b.mark.setAttribute('stroke-width', 3 / sc);
};
App.cancelBoxSelect = function () {
  const b = App.boxSelect;
  App.boxSelect = null;
  if (b && b.el) b.el.remove();
};
App.endBoxSelect = function (e) {
  const b = App.boxSelect;
  if (!b) return;
  App.boxSelect = null;
  const x = Math.min(b.x0, b.x1), y = Math.min(b.y0, b.y1);
  const w = Math.abs(b.x1 - b.x0), h = Math.abs(b.y1 - b.y0);
  const moved = Math.hypot(e.clientX - b.startCX, e.clientY - b.startCY) > 4;
  if (b.el) b.el.remove();
  if (!moved) {
    const t = document.elementFromPoint(e.clientX, e.clientY);
    const fake = Object.assign({}, e, { target: t || App.svg });
    App.onCanvasPointerDown(fake);
    return;
  }
  if (w < 1 && h < 1) return;
  const hits = App.layersInBox(x, y, w, h);
  const s = new Set(App.state.selected);
  hits.forEach(id => {
    if (b.mode === 'add') { if (!s.has(id)) s.add(id); }
    else { if (s.has(id)) s.delete(id); }
  });
  App.state.selectedByTab = s.size >= 1;
  App.state.selBarDismissed = true; 
  App.setSelection(Array.from(s));
  if (s.size) {
    let target = null;
    for (let i = App.state.layers.length - 1; i >= 0; i--) {
      if (s.has(App.state.layers[i].id)) { target = App.state.layers[i]; break; }
    }
    if (target) {
      App.scrollItemToTop(target);
      App.syncPanelSelectionClasses();
      if (App.requestFlashRefresh) App.requestFlashRefresh(false);
    }
  }
};

App.pointInPoly = function (p, poly) {
  let sign = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const cr = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
    if (cr !== 0) {
      const s = cr > 0 ? 1 : -1;
      if (sign === 0) sign = s;
      else if (s !== sign) return false;
    }
  }
  return true;
};
App.segIntersect = function (p1, p2, p3, p4) {
  const d = (p2.x - p1.x) * (p4.y - p3.y) - (p2.y - p1.y) * (p4.x - p3.x);
  if (d === 0) return false;
  const t = ((p3.x - p1.x) * (p4.y - p3.y) - (p3.y - p1.y) * (p4.x - p3.x)) / d;
  const u = ((p3.x - p1.x) * (p2.y - p1.y) - (p3.y - p1.y) * (p2.x - p1.x)) / d;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1;
};
App.layerPolyHitBox = function (layer, x, y, w, h) {
  const bb = App.getItemDocBBox(layer);
  const poly = (bb.corners && bb.corners.length === 4) ? bb.corners
    : [{ x: bb.x, y: bb.y }, { x: bb.x + bb.w, y: bb.y }, { x: bb.x + bb.w, y: bb.y + bb.h }, { x: bb.x, y: bb.y + bb.h }];
  const rect = [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }];
  if (poly.some(p => p.x >= x && p.x <= x + w && p.y >= y && p.y <= y + h)) return true;
  if (rect.some(p => App.pointInPoly(p, poly))) return true;
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      if (App.segIntersect(poly[i], poly[(i + 1) % 4], rect[j], rect[(j + 1) % 4])) return true;
    }
  }
  return false;
};
App.layersInBox = function (x, y, w, h) {
  const out = [];
  App.state.layers.forEach(top => {
    if (!App.inGroupEditScope(top)) return;
    if (top.kind === 'merged') {
      const leaves = [];
      const walk = l => { if (l.kind === 'merged') l.children.forEach(walk); else leaves.push(l); };
      walk(top);
      if (leaves.some(l => App.layerPolyHitBox(l, x, y, w, h))) out.push(top.id);
    } else if (App.layerPolyHitBox(top, x, y, w, h)) {
      out.push(top.id);
    }
  });
  return out;
};

App.setSelToolbarVisible = function (show) {
  const bar = $('#selToolbar');
  if (!bar) return;
  if (show) {
    if (!bar.classList.contains('hidden')) return;
    bar.classList.remove('hidden', 'sve-bar-out');
    bar.classList.add('sve-bar-in');
    setTimeout(() => bar.classList.remove('sve-bar-in'), 260);
  } else {
    if (bar.classList.contains('hidden')) return;
    bar.classList.add('sve-bar-out');
    setTimeout(() => { bar.classList.add('hidden'); bar.classList.remove('sve-bar-out'); }, 180);
  }
};
App.syncGroupBackBtn = function () {
  const btn = $('#btnGroupBack');
  if (!btn) return;
  const active = App.groupEditActive();
  btn.disabled = !active;
  btn.classList.toggle('hidden', !active);
};
App.updateSelToolbar = function () {
  const bar = $('#selToolbar');
  const inEdit = !!App.state.edit;
  const locateBtn = $('#btnLocateLayer');
  if (locateBtn) locateBtn.disabled = !App.whiteBoxLayer();
  const geBtn = $('#btnGroupEdit');
  if (geBtn) {
    const one = App.operationTargets();
    geBtn.disabled = !(one.length === 1 && one[0].kind === 'merged');
  }
  App.syncGroupBackBtn();
  if (App.syncColorPanelToTargets) App.syncColorPanelToTargets();
  const items = App.operationTargets() || [];
  const single = items.length === 1;
  const canReplace = single && items[0].kind !== 'merged';
  $('#btnReplace').disabled = !canReplace;
  $('#btnMerge').disabled = items.length < 2;
  $('#btnSplit').disabled = !App.splitTarget();
  const allMask = items.length > 0 && items.every(l => !!l.isMask);
  const anyMask = items.some(l => !!l.isMask);
  $('#btnToMask').disabled = allMask;
  $('#btnToLayer').disabled = !anyMask;
  if (!App.state.selected.size || inEdit || App.state.plusAnchorActive) { App.setSelToolbarVisible(false); return; }
  const show = !App.state.selBarDismissed;
  App.setSelToolbarVisible(!!show);
};


App.groupEditActive = function () {
  return !!(App.state.groupEdit && App.state.groupEdit.length);
};
App.currentExcluded = function () {
  if (!App.groupEditActive()) return null;
  return App.state.groupEdit[App.state.groupEdit.length - 1].excluded;
};
App.inGroupEditScope = function (layer) {
  if (!layer) return false;
  const ex = App.currentExcluded();
  if (!ex) return true;
  return !ex.has(layer);
};
App.groupEditInsertIndex = function () {
  const ex = App.currentExcluded();
  if (!ex) return -1;
  let inTop = -1;
  App.state.layers.forEach((l, i) => { if (!ex.has(l)) inTop = i; });
  if (inTop < 0) return -1;
  for (let i = inTop + 1; i < App.state.layers.length; i++) {
    if (ex.has(App.state.layers[i])) return i;
  }
  return -1;
};
App.enterGroupEdit = function (merged) {
  if (!merged || merged.kind !== 'merged') return false;
  const children = (merged.children || []).slice();
  if (!children.length) return false;
  if (!App.state.groupEdit) App.state.groupEdit = [];
  const prev = App.currentExcluded();
  App.history.markDiscrete();
  App.splitMerged(merged);                      
  const inScope = new Set(children);
  const excluded = new Set();
  App.state.layers.forEach(l => { if (!inScope.has(l)) excluded.add(l); });
  if (prev) prev.forEach(l => excluded.add(l));
  let anchor = children[0];
  children.forEach(ch => {
    if (App.state.layers.indexOf(ch) > App.state.layers.indexOf(anchor)) anchor = ch;
  });
  App.state.groupEdit.push({ excluded: excluded, anchor: anchor });
  App.state.selBarDismissed = false;
  App.refreshPanel();
  App.refreshCount();
  App.updateSelToolbar();
  App.drawOutlines();
  if (App.requestFlashRefresh) App.requestFlashRefresh();
  try { App.log('info', '进入分组内编辑', { children: children.length }); } catch (e) {   }
  return true;
};
App.exitGroupEdit = function () {
  if (!App.groupEditActive()) return false;
  const ex = App.currentExcluded();
  const frame = App.state.groupEdit[App.state.groupEdit.length - 1];
  const scope = App.state.layers.filter(l => !ex.has(l));
  let merged = null;
  if (scope.length >= 2) {
    App.history.markDiscrete();
    if (frame && frame.anchor && scope.indexOf(frame.anchor) >= 0) {
      const ids = App.panelLayers().map(l => l.id);
      const i = ids.indexOf(frame.anchor.id);
      if (i >= 0) App.lastWheelIdx = i;
    }
    merged = App.mergeLayers(scope.map(l => l.id));
  }
  App.state.groupEdit.pop();
  App.state.selected = new Set();
  App.state.selectedByTab = false;
  App.refreshPanel();
  if (merged && App.state.layers.indexOf(merged) >= 0 && App.scrollItemToTop) {
    App.scrollItemToTop(merged, true);
  }
  App.refreshCount();
  App.updateSelToolbar();
  App.drawOutlines();
  if (App.requestFlashRefresh) App.requestFlashRefresh();
  try { App.log('info', '退出分组内编辑', { rest: scope.length }); } catch (e) {   }
  return true;
};


App.setSelectedMask = function (flag) {
  const items = App.operationTargets();
  if (!items.length) return;
  App.ensureMaskIndDef();
  App.history.markDiscrete();
  const leaves = [];
  const applyModel = l => {
    l.isMask = !!flag;
    l.thumbDirty = true;
    l.thumbCache = null;
    if (l.kind === 'merged' && l.children) l.children.forEach(applyModel);
    else leaves.push(l);
  };
  items.forEach(applyModel);
  const token = App._maskRenderToken = (App._maskRenderToken || 0) + 1;
  App._maskRenderBusy = true;
  const preserveAutoStatic = leaves.length > 400 && !!(App.autoStatic && App.autoStatic.active);

  const finish = () => {
    if (token !== App._maskRenderToken) return;
    App._maskRenderBusy = false;
    items.forEach(l => { if (App.dropEditStaticItem) App.dropEditStaticItem(l); });
    if (App.contentChanged) App.contentChanged({ preserveAutoStatic });
    items.forEach(l => { if (l.kind === 'merged' && App.markProxyDirty) App.markProxyDirty(l); });
    App.refreshPanel();
    App.updateSelToolbar();
    App.refreshLayerThumbs();
    try { App.log('info', '蒙版切换', { flag: !!flag, layers: leaves.length }); } catch (e) {   }
    showToast(flag ? App.i18n.t('toast.sel.maskOn') : App.i18n.t('toast.sel.maskOff'));
  };

  if (leaves.length <= 400) {
    leaves.forEach(l => App.rebuildLayerContent(l));
    finish();
    return;
  }

  if (App.stopFlash) App.stopFlash();
  let i = 0;
  const step = () => {
    if (token !== App._maskRenderToken) return;
    const t0 = performance.now();
    do {
      const l = leaves[i++];
      if (l && l.isMask === !!flag) {
        try { App.rebuildLayerContent(l); }
        catch (e) { console.warn('[mask] 图层显示重建失败', l.id, String(e && e.message || e).slice(0, 160)); }
      }
    } while (i < leaves.length && performance.now() - t0 < 6);
    if (i < leaves.length) { setTimeout(step, 0); return; }
    finish();
  };
  setTimeout(step, 0);
};

App.flipSelected = function (axis) {
  const items = App.operationTargets();
  if (!items.length) return;
  const __flipBefore = App.diag ? App.diag.geoms(items) : null;
  App.history.markDiscrete();
  items.forEach(l => {
    const c = l.kind === 'merged' && App.mergedContentCenter ? App.mergedContentCenter(l) : null;
    const wantH = axis === 'h' ? !l.flipH : !!l.flipH;
    const wantV = axis === 'v' ? !l.flipV : !!l.flipV;
    App.flipSkewByParity(l, wantH, wantV);
    l.flipH = wantH;
    l.flipV = wantV;
    if (c) App.anchorToKeepCenter(l, c.x, c.y);
    l.thumbDirty = true;
    l.thumbCache = null;
    App.applyItemTransform(l);
    App.markThumbDirty(l);
  });
  App.refreshLayerThumbs();
  App.drawOutlines();
  items.forEach(l => { if (App.dropEditStaticItem) App.dropEditStaticItem(l); });
  if (App.contentChanged) App.contentChanged();
  try { App.log('info', '翻转', { axis, layers: items.length }); } catch (e) {   }
  if (App.diag) {
    const __flipAfter = App.diag.geoms(items);
    App.diag.log('select', {
      trigger: 'toolbar', axis: axis,
      before: __flipBefore, after: __flipAfter,
      diff: App.diag.diff(__flipBefore, __flipAfter)
    });
  }
  showToast(axis === 'h' ? App.i18n.t('toast.sel.flipH') : App.i18n.t('toast.sel.flipV'));
};

App.whiteBoxLayer = function () {
  if (App.state.plusAnchorActive) return null;
  if (!App.state.layers.length) return null;
  const ids = App.panelLayers().map(l => l.id); 
  let i;
  if (App.lastWheelIdx !== undefined) i = clamp(App.lastWheelIdx, 0, ids.length - 1);
  else if (App.state.selected.size === 1) i = ids.indexOf(Array.from(App.state.selected)[0]);
  else i = 0;
  if (i < 0 || i >= ids.length) i = 0;
  return App.findLayer(ids[i]);
};
App.operationTargets = function () {
  if (App.state.selectedByTab && App.state.selected.size) return App.selectedItems();
  const box = App.whiteBoxLayer();
  return box ? [box] : App.selectedItems();
};
App.whiteBoxOutsideSet = function () {
  if (!(App.state.selectedByTab && App.state.selected.size)) return false;
  const box = App.whiteBoxLayer();
  return !box || !App.state.selected.has(box.id);
};
App.activeTargetItems = function () {
  return App.operationTargets();
};

App.CLIPBOARD_HISTORY_MAX = 7;

App.clipboardEntrySig = function (items) {
  try { return JSON.stringify(items || []); }
  catch (e) { return ''; }
};

App.newClipboardEntryId = function () {
  App._clipboardEntrySeq = (App._clipboardEntrySeq || 0) + 1;
  return 'cp_' + Date.now().toString(36) + '_' + App._clipboardEntrySeq.toString(36);
};

App.makeClipboardEntry = function (raw, idOverride) {
  if (!raw) return null;
  const items = Array.isArray(raw) ? raw : raw.items;
  if (!Array.isArray(items) || !items.length) return null;
  const sig = App.clipboardEntrySig(items);
  if (!sig) return null;
  return {
    id: idOverride ? String(idOverride) : ((raw && raw.id) ? String(raw.id) : App.newClipboardEntryId()),
    sig: sig,
    items: items,
    thumbUrl: (raw && raw.thumbUrl) || null,
    bw: (raw && raw.bw) || 0,
    bh: (raw && raw.bh) || 0
  };
};

App.normalizeClipboardState = function (rawHistory, rawCurrent, activeId, rawCurrentEntry) {
  const hist = [];
  const bySig = new Map();
  (rawHistory || []).forEach(raw => {
    const entry = App.makeClipboardEntry(raw);
    if (!entry || bySig.has(entry.sig)) return;
    bySig.set(entry.sig, entry);
    hist.push(entry);
  });

  let current = null;
  const rawItems = Array.isArray(rawCurrent) ? rawCurrent : [];
  const entryItems = (rawCurrentEntry && Array.isArray(rawCurrentEntry.items)) ? rawCurrentEntry.items : [];
  if (rawItems.length) {
    const sig = App.clipboardEntrySig(rawItems);
    if (rawCurrentEntry && sig === App.clipboardEntrySig(entryItems)) {
      current = App.makeClipboardEntry(rawCurrentEntry, activeId || rawCurrentEntry.id);
    } else {
      current = { id: activeId ? String(activeId) : App.newClipboardEntryId(), sig: sig, items: rawItems, thumbUrl: null, bw: 0, bh: 0 };
    }
  } else if (rawCurrentEntry && entryItems.length) {
    current = App.makeClipboardEntry(rawCurrentEntry, activeId || rawCurrentEntry.id);
  } else if (activeId) {
    const at = hist.findIndex(e => e.id === String(activeId));
    if (at >= 0) current = hist.splice(at, 1)[0];
  }
  if (!current && hist.length) current = hist.shift();

  if (!current) return { history: [], current: null, activeId: null };
  const cleanHist = hist.filter(e => e.id !== current.id && e.sig !== current.sig)
    .slice(0, App.CLIPBOARD_HISTORY_MAX);
  return { history: cleanHist, current: current, activeId: current.id };
};

App.ensureClipboardState = function () {
  const s = App.state;
  if (!s) return [];
  const n = App.normalizeClipboardState(s.clipboardHistory, s.clipboard, s.clipboardActiveId, s.clipboardCurrent);
  s.clipboardHistory = n.history;
  s.clipboardCurrent = n.current;
  s.clipboardActiveId = n.activeId;
  s.clipboard = n.current ? n.current.items : [];
  return s.clipboardHistory;
};

App.restoreClipboardState = function (rawHistory, rawCurrent, activeId, rawCurrentEntry) {
  if (!App.state) return;
  const n = App.normalizeClipboardState(rawHistory, rawCurrent, activeId, rawCurrentEntry);
  App.state.clipboardHistory = n.history;
  App.state.clipboardCurrent = n.current;
  App.state.clipboardActiveId = n.activeId;
  App.state.clipboard = n.current ? n.current.items : [];
};

App.storeClipboardLayers = function (layers) {
  const items = (layers || []).map(l => App.serializeLayer(l, true));
  if (!items.length) return null;
  const hist = App.ensureClipboardState();
  const sig = App.clipboardEntrySig(items);
  const prev = App.state.clipboardCurrent;

  if (prev && prev.sig === sig) {
    prev.items = items;
    App.state.clipboard = prev.items;
    if (App.closeClipboardHistory) App.closeClipboardHistory(true);
    return prev;
  }

  let entry = null;
  const at = hist.findIndex(e => e.sig === sig);
  if (at >= 0) entry = hist.splice(at, 1)[0];
  if (!entry) {
    entry = { id: App.newClipboardEntryId(), sig: sig, items: items, thumbUrl: null, bw: 0, bh: 0 };
  } else {
    entry.items = items;
    entry.sig = sig;
  }

  if (prev) hist.unshift(prev);
  if (hist.length > App.CLIPBOARD_HISTORY_MAX) hist.length = App.CLIPBOARD_HISTORY_MAX;

  App.state.clipboardHistory = hist;
  App.state.clipboardCurrent = entry;
  App.state.clipboardActiveId = entry.id;
  App.state.clipboard = entry.items;
  if (App.closeClipboardHistory) App.closeClipboardHistory(true);
  return entry;
};

App.selectClipboardEntry = function (id) {
  const hist = App.ensureClipboardState();
  const at = hist.findIndex(e => e.id === String(id));
  if (at < 0) return false;
  const entry = hist.splice(at, 1)[0];
  const prev = App.state.clipboardCurrent;
  if (prev) hist.unshift(prev);
  if (hist.length > App.CLIPBOARD_HISTORY_MAX) hist.length = App.CLIPBOARD_HISTORY_MAX;
  App.state.clipboardCurrent = entry;
  App.state.clipboardActiveId = entry.id;
  App.state.clipboard = entry.items;
  if (App.closeClipboardHistory) App.closeClipboardHistory();
  if (App.refreshClipboardPanel) App.refreshClipboardPanel();
  return true;
};

App.cloneClipboardEntry = function (entry) {
  if (!entry) return null;
  return {
    id: entry.id,
    items: JSON.parse(JSON.stringify(entry.items || [])),
    thumbUrl: entry.thumbUrl || null,
    bw: entry.bw || 0,
    bh: entry.bh || 0
  };
};
App.cloneClipboardHistory = function () {
  return (App.state.clipboardHistory || []).map(e => App.cloneClipboardEntry(e));
};
App.cloneClipboardCurrent = function () {
  return App.cloneClipboardEntry(App.state.clipboardCurrent);
};

App.cutSelection = function () {
  const hadSel = App.state.selected.size > 0;
  let items;
  if (App.whiteBoxOutsideSet()) {
    const box = App.whiteBoxLayer();
    items = box ? [box] : [];
  } else {
    items = App.activeTargetItems();
  }
  if (!items.length) { showToast(App.i18n.t('toast.sel.noCut')); return; }
  const anchor = App.removeAnchorLayer(items);    
  App.history.markDiscrete();
  try { App.log('info', '剪切', { layers: items.length }); } catch (e) {   }
  App.storeClipboardLayers(items);
  items.forEach(l => App.removeTopLayer(l));
  if (hadSel) App.setSelection([]);
  App.selectAfterRemove(anchor);
  App.refreshClipboardPanel();
  showToast(App.i18n.tf('toast.sel.cut', { n: App.state.clipboard.length }));
};

App.copySelection = function () {
  const items = App.activeTargetItems();
  if (!items.length) { showToast(App.i18n.t('toast.sel.noCopy')); return; }
  App.storeClipboardLayers(items);
  App.refreshClipboardPanel();
  showToast(App.i18n.tf('toast.sel.copied', { n: items.length }));
};

App.insertLayersLikePaste = function (newLayers, anchorArg) {
  const layers = App.state.layers;
  if (!newLayers || !newLayers.length) return false;
  if (App.state.plusAnchorActive && layers.length) {
    const insertAt = layers.length;
    const topEl = layers[insertAt - 1] ? layers[insertAt - 1].el : null;
    newLayers.forEach((l) => {
      if (!l.el) App.buildLayerElement(l);
      if (topEl && topEl.parentNode) topEl.after(l.el); else App.layersRoot.appendChild(l.el);
      layers.splice(insertAt, 0, l);
      App.registerChildren(l);
      l.thumbDirty = true;
    });
  } else {
    const anchor = (anchorArg !== undefined) ? anchorArg : App.insertAnchorLayer();
    if (!anchor || !layers.includes(anchor)) return false;
    const idx = layers.indexOf(anchor);
    newLayers.forEach((l, k) => {
      if (!l.el) App.buildLayerElement(l);
      const ref = k === 0 ? anchor.el : newLayers[k - 1].el;
      ref.before(l.el);
      layers.splice(idx, 0, l);
      App.registerChildren(l);
      l.thumbDirty = true;
    });
  }
  if (!App.state.batching) {
    App.refreshPanel();
    App.refreshCount();
  }
  return true;
};

App.pasteClipboard = function () {
  App.ensureClipboardState();
  if (!App.state.clipboard.length) { return; }
  App.history.markDiscrete();
  try { App.log('info', '粘贴', { layers: App.state.clipboard.length }); } catch (e) {   }
  const items = App.state.clipboard;
  const newLayers = items.map(slim => App.deserializeLayer(slim));
  const hideBatch = newLayers.length > 50 && App.layersRoot.style.display !== 'none';
  if (hideBatch) App.layersRoot.style.display = 'none';
  const docked = !!(App.state.plusAnchorActive && App.state.layers.length);
  const anchorBefore = docked ? null : App.insertAnchorLayer();
  const placed = App.insertLayersLikePaste(newLayers);
  if (!placed) {
    newLayers.forEach(l => App.addLayer(l));
    App.refreshPanel();
    App.refreshCount();
  }
  if (hideBatch && !App.state.layersHidden && App.state.eyeMode !== 'bg') App.layersRoot.style.display = '';
  App.state.selectedByTab = false;
  App.state.selBarDismissed = false;
  App.setSelection([]);
  if (docked) {
    try { App.log('info', '粘贴到「+」栏下方', { layers: newLayers.length, firstId: newLayers[0] && newLayers[0].id }); } catch (e) {   }
  } else {
    try { App.log('info', '粘贴（非停靠）', { layers: newLayers.length, anchorId: anchorBefore && anchorBefore.id }); } catch (e) {   }
    if (newLayers.length && App.scrollItemToTop) App.scrollItemToTop(newLayers[newLayers.length - 1], true);
  }
  if (App.contentChanged) App.contentChanged();
};


App.insertAnchorLayer = function () {
  if (App.state.plusAnchorActive) return null;
  let anchor = App.whiteBoxLayer();
  if (!anchor) {
    const sel = App.selectedItems();
    if (sel.length === 1) anchor = sel[0];
  }
  return anchor && App.state.layers.includes(anchor) ? anchor : null;
};

App.insertNewLayer = function (layer) {
  if (App.state.insertBelow && App.insertLayersLikePaste([layer])) {
    if (App.contentChanged) App.contentChanged();
    return layer;
  }
  return App.addLayer(layer);
};

App.reinsertLayersLikePaste = function (list, anchorArg) {
  const layers = App.state.layers;
  const block = (list || []).filter(l => l && layers.includes(l));
  if (!block.length) return false;
  const ordered = block.slice().sort((a, b) => layers.indexOf(a) - layers.indexOf(b));
  ordered.forEach(l => {
    if (l.el && l.el.parentNode) l.el.parentNode.removeChild(l.el);
    const i = layers.indexOf(l);
    if (i >= 0) layers.splice(i, 1);
    App.unregisterChildren(l);
  });
  if (App.insertLayersLikePaste(ordered, anchorArg)) return true;
  ordered.forEach(l => App.addLayer(l));
  return false;
};

App.removeAnchorLayer = function (items) {
  const panel = App.panelLayers();
  const gone = new Set(items);
  let top = -1;
  panel.forEach((l, i) => { if (gone.has(l) && (top < 0 || i < top)) top = i; });
  if (top < 0) return null;
  for (let i = top - 1; i >= 0; i--) if (!gone.has(panel[i])) return panel[i];
  return null;
};
App.selectAfterRemove = function (anchor) {
  if (anchor && App.state.layers.includes(anchor)) {
    const i = App.panelLayers().findIndex(l => l === anchor);
    if (i >= 0) {
      if (App.state.plusAnchorActive) App.setPlusAnchor(false);
      App.lastWheelIdx = i;
      App.alignWheelScroll();
      App.syncPanelSelectionClasses();
      if (App.requestFlashRefresh) App.requestFlashRefresh();
      return;
    }
  }
  App.state.selectedByTab = false;
  App.setSelection([]);
  App.setPlusAnchor(true);
};

App.deleteSelection = function () {
  const hadSel = App.state.selected.size > 0;
  let items;
  if (App.whiteBoxOutsideSet()) {
    const box = App.whiteBoxLayer();
    items = box ? [box] : [];
  } else {
    items = App.activeTargetItems();
  }
  if (!items.length) return;
  const anchor = App.removeAnchorLayer(items);    
  App.history.markDiscrete();
  items.forEach(l => App.removeTopLayer(l));
  if (hadSel) App.setSelection([]);
  App.selectAfterRemove(anchor);
  showToast(App.i18n.tf('toast.sel.deleted', { n: items.length }));
};

App.deleteAllLayers = function () {
  if (!App.state.layers.length) { showToast(App.i18n.t('toast.sel.barEmpty')); return; }
  if (App.invalidateEditStatic) App.invalidateEditStatic();
  App.history.markDiscrete();
  App.state.batching = true;
  try {
    App.state.layers.slice().forEach(l => App.removeTopLayer(l));
  } finally {
    App.state.batching = false;
  }
  App.state.layersHidden = false;
  if (App.updateHideLayersButton) App.updateHideLayersButton();
  App.state.groupEdit = [];
  App.refreshPanel();
  App.refreshCount();
  App.setSelection([]);
  App.updateSelToolbar();
  App.drawOutlines();
  if (App.contentChanged) App.contentChanged({ preserveAutoStatic: false });
  showToast(App.i18n.t('toast.sel.deletedAll'));
};

App.mergeSelected = function () {
  const items = App.operationTargets();
  if (items.length < 2) { showToast(App.i18n.t('toast.sel.needTwo')); return; }
  App.history.markDiscrete();
  const merged = App.mergeLayers(items.map(l => l.id));
  if (merged) {
    App.setSelection([]);
    showToast(App.i18n.t('toast.sel.merged'));
  }
};

App.splitSelected = function () {
  const m = App.splitTarget();
  if (!m) { showToast(App.i18n.t('toast.sel.pickMerged')); return; }
  App.history.markDiscrete();
  App.splitMerged(m);
  App.setSelection([]);
  showToast(App.i18n.t('toast.sel.split'));
};
App.splitTarget = function () {
  const items = App.operationTargets();
  if (items.length === 1 && items[0].kind === 'merged') return items[0];
  const box = App.whiteBoxLayer();
  return (box && box.kind === 'merged') ? box : null;
};

App.ungroupAll = function () {
  const top = App.state.layers.filter(l => l.kind === 'merged');
  if (!top.length) { showToast(App.i18n.t('toast.sel.noGroups')); return false; }
  if (App.cancelColorPreview) App.cancelColorPreview();
  App.history.markDiscrete();
  App.state.batching = true;         
  let n = 0;
  try {
    const queue = top.slice();
    while (queue.length) {
      const g = queue.shift();
      if (!g || g.kind !== 'merged' || App.state.layers.indexOf(g) < 0) continue;
      const kids = (g.children || []).slice();    
      App.splitMerged(g);
      n++;
      kids.forEach(ch => { if (ch && ch.kind === 'merged') queue.push(ch); });
    }
  } finally {
    App.state.batching = false;
  }
  App.state.groupEdit = [];
  App.state.selected = new Set();
  App.state.selectedByTab = false;
  App.refreshPanel();
  App.refreshCount();
  App.updateSelToolbar();
  App.drawOutlines();
  if (App.contentChanged) App.contentChanged();
  showToast(App.i18n.tf('toast.sel.splitAll', { n: n }));
  try { App.log('info', '取消所有分组', { groups: n }); } catch (e) {   }
  return true;
};

App.holdUngroupAll = function () {
  if (!App.state.layers.some(l => l.kind === 'merged')) {
    showToast(App.i18n.t('toast.sel.noGroups'));
    return false;
  }
  return App.ungroupAll();
};

App.holdDeleteAll = function () {
  if (!App.state.layers.length) { showToast(App.i18n.t('toast.sel.barEmpty')); return false; }
  App.deleteAllLayers();
  return true;
};

App.initSelectionToolbar = function () {
  $('#btnEditPos').addEventListener('click', () => {
    const items = App.operationTargets();
    if (!items.length) return;
    if (items.length > 1) App.enterEdit({ type: 'multi', ids: items.map(l => l.id) });
    else App.enterEdit({ type: 'layer', id: items[0].id });
  });
  $('#btnEditColor').addEventListener('click', () => {
    if (!App.operationTargets().length) return;
    App.switchTab('color');
  });
  $('#btnReplace').addEventListener('click', () => App.setReplacing(true));
  $('#btnToMask').addEventListener('click', () => App.setSelectedMask(true));
  $('#btnToLayer').addEventListener('click', () => App.setSelectedMask(false));
  $('#btnFlipH').addEventListener('click', () => App.flipSelected('h'));
  $('#btnFlipV').addEventListener('click', () => App.flipSelected('v'));
  $('#btnMerge').addEventListener('click', App.mergeSelected);
  const splitBtn = $('#btnSplit');
  if (splitBtn) {
    App.holdBind({
      btn: splitBtn, host: splitBtn.parentNode, allowDisabled: true, keyHold: true,
      onClick: () => App.splitSelected(), onHold: () => App.holdUngroupAll()
    });
  }
  const delBtn = $('#btnDelete');
  if (delBtn) {
    App.holdBind({
      btn: delBtn, host: delBtn.parentNode, allowDisabled: true, keyHold: true,
      onClick: () => App.deleteSelection(), onHold: () => App.holdDeleteAll()
    });
  }
  $('#btnGroupEdit').addEventListener('click', () => {
    const items = App.operationTargets();
    if (items.length !== 1 || items[0].kind !== 'merged') return;
    App.enterGroupEdit(items[0]);
  });
  $('#btnGroupBack').addEventListener('click', () => App.exitGroupEdit());
  $('#btnCut').addEventListener('click', App.cutSelection);
  $('#btnCopy').addEventListener('click', App.copySelection);
  $('#btnSelectAll').addEventListener('click', App.selectAllLayers);
  $('#btnClearSel').addEventListener('click', () => {
    App.state.selectedByTab = false;
    App.setSelection([]);
  });
  $('#btnLocateLayer').addEventListener('click', App.locateWhiteBoxLayer);
};

App.locateWhiteBoxLayer = function () {
  const layer = App.whiteBoxLayer();
  if (!layer) return;                        
  const b = App.getItemDocBBox(layer);
  if (!b || !isFinite(b.x) || !isFinite(b.y) || !isFinite(b.w) || !isFinite(b.h)) return;
  const r = App.wrap.getBoundingClientRect();
  const v = App.state.view;
  const sc = v.scale || 1;
  v.x = (b.x + b.w / 2) - r.width / (2 * sc);
  v.y = (b.y + b.h / 2) - r.height / (2 * sc);
  App.updateView();
};

App.selectAllLayers = function () {
  if (!App.state.layers.length) { showToast(App.i18n.t('toast.sel.noHighlight')); return; }
  App.state.selectedByTab = true;
  App.setSelection(App.state.layers.map(l => l.id));
  showToast(App.i18n.tf('toast.sel.highlightedAll', { n: App.state.layers.length }));
};
