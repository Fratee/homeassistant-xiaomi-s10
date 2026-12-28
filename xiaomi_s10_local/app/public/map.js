// Interactive HTML5 Canvas Floorplan Renderer for Xiaomi S10 (ijai.vacuum.v17)

// Home Assistant Material / Tile-inspired room palette
const ROOM_PALETTE = [
  [3, 169, 244],    // HA primary sky blue (#03a9f4)
  [38, 166, 154],   // teal (#26a69a)
  [92, 107, 192],   // indigo (#5c6bc0)
  [255, 167, 38],   // amber (#ffa726)
  [102, 187, 106],  // green (#66bb6a)
  [171, 71, 188],   // purple (#ab47bc)
  [236, 64, 122],   // pink (#ec407a)
  [38, 198, 218],   // cyan (#26c6da)
  [255, 112, 67],   // deep orange (#ff7043)
  [156, 204, 101],  // light green (#9ccc65)
];

function rleDecode(rle, expectedLen) {
  const out = new Uint8Array(expectedLen);
  let offset = 0;
  for (let i = 0; i < rle.length; i += 2) {
    const val = rle[i];
    const count = rle[i + 1];
    out.fill(val, offset, offset + count);
    offset += count;
  }
  return out;
}

class MapViewer {
  constructor(canvas, callbacks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.callbacks = callbacks;

    this.map = null;
    this.grid = null;
    this.offscreen = null;
    this.livePath = [];
    this.replayPath = null;
    this.latestPose = null;
    this.isCharging = false;
    this.selectedRooms = new Set();
    this.roomLabelRects = [];

    // Interactive tools:
    // Control mode: 'rooms' | 'zone' | 'goto'
    // Editor mode: 'select' | 'draw-wall' | 'draw-nogo' | 'draw-nomop' | 'room-select' | 'room-split'
    this.editorMode = !!callbacks.editorMode;
    this.tool = this.editorMode ? 'select' : 'rooms';
    this.zones = []; // [{ x1, y1, x2, y2 }] in world coordinates
    this.draftZone = null;
    this.gotoPin = null; // { x, y } in world coordinates

    // Editor state
    this.editWalls = [];
    this.editNoGo = [];
    this.editNoMop = [];
    this.selectedItem = null; // { kind: 'wall'|'nogo'|'nomop', index }
    this.undoStack = [];
    this.dirty = false;
    this.draftLine = null;
    this.draftRect = null;
    this.splitLine = null;

    // Pan & Zoom state (screen CSS pixels)
    this.scale = 1;
    this.offsetX = 0;
    this.offsetY = 0;

    // Pointer interaction state
    this.pointers = new Map();
    this.isPanning = false;
    this.isDrawingZone = false;
    this.isDrawingEditorShape = false;
    this.dragHandle = null;
    this.dragStart = null;
    this.didMove = false;
    this.lastPinchDist = null;

    this._bindEvents();
    this._bindThemeListener();
    this.resize();
  }

  _isLightTheme() {
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
  }

  _bindThemeListener() {
    if (!window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const onThemeChange = () => {
      if (this.map) this._rebuildOffscreen();
      this.render();
    };
    if (mq.addEventListener) mq.addEventListener('change', onThemeChange);
    else if (mq.addListener) mq.addListener(onThemeChange);
  }

  zoomBy(factor) {
    if (!this.map) return;
    const rect = this.canvas.getBoundingClientRect();
    const sx = (rect.width || 600) / 2;
    const sy = (rect.height || 420) / 2;
    const before = this.screenToImage(sx, sy);
    this.scale = Math.max(0.5, Math.min(25, this.scale * factor));
    this.offsetX = sx - before.x * this.scale;
    this.offsetY = sy - before.y * this.scale;
    this.render();
  }

  setTool(tool) {
    this.tool = tool;
    this.draftZone = null;
    this.draftLine = null;
    this.draftRect = null;
    this.isDrawingZone = false;
    this.isDrawingEditorShape = false;
    if (tool === 'rooms' || tool === 'room-select' || tool === 'select') {
      this.canvas.style.cursor = 'pointer';
    } else {
      this.canvas.style.cursor = 'crosshair';
    }
    this.render();
  }

  _cloneRestrictions(src) {
    return {
      virtualWalls: (src?.virtualWalls || []).map((w) => ({ x1: w.x1, y1: w.y1, x2: w.x2, y2: w.y2 })),
      noGoAreas: (src?.noGoAreas || []).map((pts) => pts.map((p) => ({ x: p.x, y: p.y }))),
      noMopAreas: (src?.noMopAreas || []).map((pts) => pts.map((p) => ({ x: p.x, y: p.y }))),
    };
  }

  _pushUndo() {
    this.undoStack.push(this._cloneRestrictions({
      virtualWalls: this.editWalls,
      noGoAreas: this.editNoGo,
      noMopAreas: this.editNoMop,
    }));
    if (this.undoStack.length > 30) this.undoStack.shift();
  }

  _notifyEditorChange() {
    this.callbacks.onEditorChange?.({
      virtualWalls: this.editWalls,
      noGoAreas: this.editNoGo,
      noMopAreas: this.editNoMop,
      selectedItem: this.selectedItem,
      dirty: this.dirty,
      canUndo: this.undoStack.length > 0,
    });
  }

  loadEditableFromMap() {
    const cloned = this._cloneRestrictions(this.map);
    this.editWalls = cloned.virtualWalls;
    this.editNoGo = cloned.noGoAreas;
    this.editNoMop = cloned.noMopAreas;
    this.selectedItem = null;
    this.undoStack = [];
    this.dirty = false;
    this.draftLine = null;
    this.draftRect = null;
    this._notifyEditorChange();
    this.render();
  }

  revertEdits() {
    this.loadEditableFromMap();
  }

  markClean() {
    this.dirty = false;
    this.undoStack = [];
    this._notifyEditorChange();
    this.render();
  }

  getEditableRestrictions() {
    return this._cloneRestrictions({
      virtualWalls: this.editWalls,
      noGoAreas: this.editNoGo,
      noMopAreas: this.editNoMop,
    });
  }

  selectRestriction(kind, index) {
    this.selectedItem = kind !== null && index >= 0 ? { kind, index } : null;
    this._notifyEditorChange();
    this.render();
  }

  deleteRestriction(kind, index) {
    const list =
      kind === 'wall' ? this.editWalls : kind === 'nogo' ? this.editNoGo : kind === 'nomop' ? this.editNoMop : null;
    if (!list || index < 0 || index >= list.length) return;
    this._pushUndo();
    list.splice(index, 1);
    if (this.selectedItem && this.selectedItem.kind === kind) {
      if (this.selectedItem.index === index) this.selectedItem = null;
      else if (this.selectedItem.index > index) this.selectedItem.index -= 1;
    }
    this.dirty = true;
    this._notifyEditorChange();
    this.render();
  }

  deleteSelectedRestriction() {
    if (!this.selectedItem) return;
    this.deleteRestriction(this.selectedItem.kind, this.selectedItem.index);
  }

  clearAllRestrictions() {
    if (!this.editWalls.length && !this.editNoGo.length && !this.editNoMop.length) return;
    this._pushUndo();
    this.editWalls = [];
    this.editNoGo = [];
    this.editNoMop = [];
    this.selectedItem = null;
    this.dirty = true;
    this._notifyEditorChange();
    this.render();
  }

  undoRestriction() {
    const prev = this.undoStack.pop();
    if (!prev) return;
    this.editWalls = prev.virtualWalls;
    this.editNoGo = prev.noGoAreas;
    this.editNoMop = prev.noMopAreas;
    this.selectedItem = null;
    this.dirty = true;
    this._notifyEditorChange();
    this.render();
  }

  clearSplitLine() {
    this.splitLine = null;
    this.draftLine = null;
    this.callbacks.onSplitLineChange?.(null);
    this.render();
  }

  setSelectedRooms(roomSet) {
    this.selectedRooms = new Set(roomSet);
    if (this.map) {
      this._rebuildOffscreen();
      this.render();
    }
  }

  clearZones() {
    this.zones = [];
    this.draftZone = null;
    this.callbacks.onZonesChange?.(this.zones);
    this.render();
  }

  clearGoto() {
    this.gotoPin = null;
    this.callbacks.onGotoChange?.(null);
    this.render();
  }

  setMapData(map, livePath = [], latestPose = null, preserveEdits = false) {
    this.map = map;
    this.livePath = Array.isArray(livePath) ? livePath : [];
    this.latestPose = latestPose || map?.currentPose || null;
    this.zones = [];
    this.draftZone = null;
    this.gotoPin = null;
    this.callbacks.onZonesChange?.(this.zones);
    this.callbacks.onGotoChange?.(null);

    if (this.editorMode && !preserveEdits) {
      const cloned = this._cloneRestrictions(map);
      this.editWalls = cloned.virtualWalls;
      this.editNoGo = cloned.noGoAreas;
      this.editNoMop = cloned.noMopAreas;
      this.selectedItem = null;
      this.undoStack = [];
      this.dirty = false;
      this.splitLine = null;
      this.callbacks.onSplitLineChange?.(null);
      this._notifyEditorChange();
    }

    if (!map || !map.head || !map.gridRle) {
      this.grid = null;
      this.offscreen = null;
      this.render();
      return;
    }

    const { sizeX, sizeY } = map.head;
    this.grid = rleDecode(map.gridRle, sizeX * sizeY);
    this._rebuildOffscreen();
    this.fitToView();
    this.render();
  }

  setLivePath(points, latestPose = null) {
    this.livePath = Array.isArray(points) ? points : [];
    if (latestPose) this.latestPose = latestPose;
    else if (this.livePath.length > 0) this.latestPose = this.livePath[this.livePath.length - 1];
    this.render();
  }

  setReplayPath(points) {
    this.replayPath = Array.isArray(points) && points.length > 1 ? points : null;
    this.render();
  }

  setCharging(isCharging) {
    const next = !!isCharging;
    if (this.isCharging !== next) {
      this.isCharging = next;
      this.render();
    }
  }

  // Coordinate conversions matching ijai_coordinate_transforms.py & image_parser.py (bottom-up Y)
  worldToImage(wx, wy) {
    const h = this.map.head;
    const spanX = h.maxX - h.minX || 1;
    const spanY = h.maxY - h.minY || 1;
    const ix = ((wx - h.minX) * h.sizeX) / spanX;
    const iy = ((wy - h.minY) * h.sizeY) / spanY;
    // Canvas image Y is flipped (top = sizeY - 1)
    return { x: ix, y: h.sizeY - 1 - iy };
  }

  imageToWorld(imgX, canvasImgY) {
    const h = this.map.head;
    const spanX = h.maxX - h.minX || 1;
    const spanY = h.maxY - h.minY || 1;
    const iy = h.sizeY - 1 - canvasImgY;
    return {
      x: (imgX * spanX) / h.sizeX + h.minX,
      y: (iy * spanY) / h.sizeY + h.minY,
    };
  }

  screenToImage(sx, sy) {
    return {
      x: (sx - this.offsetX) / this.scale,
      y: (sy - this.offsetY) / this.scale,
    };
  }

  imageToScreen(ix, iy) {
    return {
      x: ix * this.scale + this.offsetX,
      y: iy * this.scale + this.offsetY,
    };
  }

  worldToScreen(wx, wy) {
    const img = this.worldToImage(wx, wy);
    return this.imageToScreen(img.x, img.y);
  }

  screenToWorld(sx, sy) {
    const img = this.screenToImage(sx, sy);
    return this.imageToWorld(img.x, img.y);
  }

  _rebuildOffscreen() {
    if (!this.map || !this.grid) return;
    const { sizeX: w, sizeY: h } = this.map.head;
    const off = document.createElement('canvas');
    off.width = w;
    off.height = h;
    const octx = off.getContext('2d');
    const imgData = octx.createImageData(w, h);
    const data = imgData.data;

    let minX = w, minY = h, maxX = 0, maxY = 0;
    const isLight = this._isLightTheme();

    for (let iy = 0; iy < h; iy++) {
      const cy = h - 1 - iy;
      const srcRow = iy * w;
      const dstRow = cy * w * 4;
      for (let ix = 0; ix < w; ix++) {
        const px = this.grid[srcRow + ix];
        if (px === 0x00) continue; // Outside = transparent

        if (ix < minX) minX = ix;
        if (ix > maxX) maxX = ix;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        let r = isLight ? 176 : 55;
        let g = isLight ? 190 : 71;
        let b = isLight ? 197 : 90;
        let a = isLight ? 135 : 210;
        if (px === 0xff) {
          // Wall
          r = isLight ? 84 : 144;
          g = isLight ? 110 : 164;
          b = isLight ? 122 : 174;
          a = 245;
        } else if (px === 0xf7) {
          // Obstacle
          r = 245; g = 158; b = 11; a = 240;
        } else if (px === 0xfd || px === 0xfc) {
          // Carpet
          r = 92; g = 107; b = 192; a = isLight ? 145 : 175;
        } else if (px === 0x01 || px === 0x02 || px === 0xfe) {
          // Scanned / unassigned floor
          r = isLight ? 176 : 55;
          g = isLight ? 190 : 71;
          b = isLight ? 197 : 90;
          a = isLight ? 120 : 195;
        } else if (px >= 10 && px <= 109) {
          const roomId = px >= 60 ? px - 50 : px;
          const base = ROOM_PALETTE[roomId % ROOM_PALETTE.length];
          const isSelected = this.selectedRooms.has(roomId);
          r = base[0];
          g = base[1];
          b = base[2];
          a = isSelected ? 225 : isLight ? 145 : 135;
        }

        const idx = dstRow + ix * 4;
        data[idx] = r;
        data[idx + 1] = g;
        data[idx + 2] = b;
        data[idx + 3] = a;
      }
    }

    octx.putImageData(imgData, 0, 0);
    this.offscreen = off;
    this.contentBounds =
      maxX >= minX && maxY >= minY
        ? { minX, minY, maxX, maxY }
        : { minX: 0, minY: 0, maxX: w, maxY: h };
  }

  fitToView() {
    if (!this.map || !this.contentBounds) return;
    const rect = this.canvas.getBoundingClientRect();
    const cw = rect.width || 600;
    const ch = rect.height || 420;
    const b = this.contentBounds;
    const bw = Math.max(10, b.maxX - b.minX + 12);
    const bh = Math.max(10, b.maxY - b.minY + 12);
    const pad = 28;
    this.scale = Math.min((cw - pad * 2) / bw, (ch - pad * 2) / bh);
    this.scale = Math.max(0.5, Math.min(20, this.scale));
    const cx = (b.minX + b.maxX) / 2;
    const cy = (b.minY + b.maxY) / 2;
    this.offsetX = cw / 2 - cx * this.scale;
    this.offsetY = ch / 2 - cy * this.scale;
    this.render();
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    this.render();
  }

  render() {
    const rect = this.canvas.getBoundingClientRect();
    const cw = rect.width;
    const ch = rect.height;
    const ctx = this.ctx;
    ctx.clearRect(0, 0, cw, ch);

    if (!this.map || !this.offscreen) return;

    // 1. Draw cached pixel floorplan (crisp pixelated edges)
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(
      this.offscreen,
      this.offsetX,
      this.offsetY,
      this.offscreen.width * this.scale,
      this.offscreen.height * this.scale
    );
    ctx.restore();

    // 2. Virtual walls, No-Go, No-Mop areas
    const noGoList = this.editorMode ? this.editNoGo : this.map.noGoAreas || [];
    const noMopList = this.editorMode ? this.editNoMop : this.map.noMopAreas || [];
    const wallList = this.editorMode ? this.editWalls : this.map.virtualWalls || [];

    for (let i = 0; i < noGoList.length; i++) {
      const sel = this.editorMode && this.selectedItem?.kind === 'nogo' && this.selectedItem.index === i;
      this._drawPolygon(
        noGoList[i],
        sel ? 'rgba(239, 68, 68, 0.36)' : 'rgba(239, 68, 68, 0.22)',
        sel ? '#fbbf24' : 'rgba(239, 68, 68, 0.88)',
        sel ? 2.6 : 1.6,
        this.editorMode ? `No-Go #${i + 1}` : null,
        sel
      );
    }
    for (let i = 0; i < noMopList.length; i++) {
      const sel = this.editorMode && this.selectedItem?.kind === 'nomop' && this.selectedItem.index === i;
      this._drawPolygon(
        noMopList[i],
        sel ? 'rgba(6, 182, 212, 0.34)' : 'rgba(6, 182, 212, 0.18)',
        sel ? '#fbbf24' : 'rgba(6, 182, 212, 0.85)',
        sel ? 2.6 : 1.6,
        this.editorMode ? `No-Mop #${i + 1}` : null,
        sel
      );
    }
    for (let i = 0; i < wallList.length; i++) {
      const wall = wallList[i];
      const sel = this.editorMode && this.selectedItem?.kind === 'wall' && this.selectedItem.index === i;
      const p1 = this.worldToScreen(wall.x1, wall.y1);
      const p2 = this.worldToScreen(wall.x2, wall.y2);
      ctx.save();
      if (sel) {
        ctx.strokeStyle = 'rgba(251, 191, 36, 0.45)';
        ctx.lineWidth = 8;
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.stroke();
      }
      ctx.strokeStyle = sel ? '#fbbf24' : '#ef4444';
      ctx.lineWidth = sel ? 3.2 : 2.5;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.stroke();
      ctx.setLineDash([]);
      if (this.editorMode) {
        for (const ep of [p1, p2]) {
          ctx.beginPath();
          ctx.arc(ep.x, ep.y, sel ? 6 : 3.5, 0, Math.PI * 2);
          ctx.fillStyle = sel ? '#ffffff' : '#ef4444';
          ctx.fill();
          ctx.strokeStyle = sel ? '#f59e0b' : '#0f172a';
          ctx.lineWidth = sel ? 2.4 : 1.5;
          ctx.stroke();
        }
        if (sel) {
          const dist = Math.hypot(wall.x2 - wall.x1, wall.y2 - wall.y1).toFixed(2);
          const mx = (p1.x + p2.x) / 2;
          const my = (p1.y + p2.y) / 2 - 14;
          const label = `Wall #${i + 1} (${dist}m)`;
          ctx.font = '600 10.5px system-ui, sans-serif';
          const tw = ctx.measureText(label).width + 10;
          ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
          this._roundRect(ctx, mx - tw / 2, Math.max(4, my - 9), tw, 18, 4);
          ctx.fill();
          ctx.fillStyle = '#fde68a';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(label, mx, Math.max(13, my));
        }
      }
      ctx.restore();
    }

    // 2b. Live editor draft shapes & split line
    if (this.editorMode) {
      if (this.draftRect) {
        const r = this.draftRect;
        const p1 = this.worldToScreen(r.x1, r.y1);
        const p2 = this.worldToScreen(r.x2, r.y2);
        const rx = Math.min(p1.x, p2.x);
        const ry = Math.min(p1.y, p2.y);
        const rw = Math.abs(p2.x - p1.x);
        const rh = Math.abs(p2.y - p1.y);
        const isNoMop = this.tool === 'draw-nomop';
        ctx.save();
        ctx.fillStyle = isNoMop ? 'rgba(6, 182, 212, 0.25)' : 'rgba(239, 68, 68, 0.25)';
        ctx.strokeStyle = isNoMop ? '#22d3ee' : '#f87171';
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 4]);
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeRect(rx, ry, rw, rh);
        ctx.setLineDash([]);
        const label = `${isNoMop ? 'No-Mop' : 'No-Go'} (${Math.abs(r.x2 - r.x1).toFixed(1)}m × ${Math.abs(r.y2 - r.y1).toFixed(1)}m)`;
        ctx.font = '600 11px system-ui, sans-serif';
        const tw = ctx.measureText(label).width + 10;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
        ctx.fillRect(rx, Math.max(4, ry - 20), tw, 18);
        ctx.fillStyle = isNoMop ? '#a5f3fc' : '#fecaca';
        ctx.fillText(label, rx + 5, Math.max(16, ry - 7));
        ctx.restore();
      }

      const activeLine = this.draftLine || (this.tool === 'room-split' ? this.splitLine : null);
      if (activeLine) {
        const p1 = this.worldToScreen(activeLine.x1, activeLine.y1);
        const p2 = this.worldToScreen(activeLine.x2, activeLine.y2);
        const isSplit = this.tool === 'room-split';
        ctx.save();
        ctx.strokeStyle = isSplit ? '#fbbf24' : '#f87171';
        ctx.lineWidth = 3;
        ctx.setLineDash(isSplit ? [8, 5] : [6, 4]);
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.stroke();
        ctx.setLineDash([]);
        for (const ep of [p1, p2]) {
          ctx.beginPath();
          ctx.arc(ep.x, ep.y, 5, 0, Math.PI * 2);
          ctx.fillStyle = isSplit ? '#fbbf24' : '#ef4444';
          ctx.fill();
          ctx.strokeStyle = '#0f172a';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
        const dist = Math.hypot(activeLine.x2 - activeLine.x1, activeLine.y2 - activeLine.y1).toFixed(2);
        const mx = (p1.x + p2.x) / 2;
        const my = (p1.y + p2.y) / 2 - 14;
        const label = isSplit ? `Split Line (${dist}m)` : `Wall (${dist}m)`;
        ctx.font = '600 11px system-ui, sans-serif';
        const tw = ctx.measureText(label).width + 10;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
        ctx.fillRect(mx - tw / 2, Math.max(4, my - 9), tw, 18);
        ctx.fillStyle = isSplit ? '#fde68a' : '#fecaca';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, mx, Math.max(13, my));
        ctx.restore();
      }
    }

    // 3. Saved history path (subtle, Control mode only)
    if (!this.editorMode && this.map.historyPath && this.map.historyPath.length > 1 && this.livePath.length === 0) {
      this._drawPath(this.map.historyPath, 'rgba(148, 163, 184, 0.45)', 1.5);
    }

    // 4. Live LAN path from A10.12 or replayed historical path (Control mode only)
    const isLight = this._isLightTheme();
    const isReplay = !this.editorMode && this.replayPath && this.replayPath.length > 1;
    const activeTrail = this.editorMode ? null : isReplay ? this.replayPath : this.livePath;
    if (activeTrail && activeTrail.length > 1) {
      const cleanColor = isReplay ? (isLight ? '#8e24aa' : '#ce93d8') : (isLight ? '#0288d1' : '#29b6f6');
      const navColor = isLight ? 'rgba(245, 124, 0, 0.9)' : 'rgba(255, 179, 0, 0.88)';
      this._drawSegmentedPath(activeTrail, {
        cleanColor,
        navColor,
        cleanWidth: isReplay ? 2.4 : 2.3,
        navWidth: 1.8,
      });
      this._drawPathLegend(cw, ch, cleanColor, navColor, isReplay);
    }

    // 5. Drawn cleaning zones
    const allZones = this.draftZone ? [...this.zones, this.draftZone] : this.zones;
    for (let i = 0; i < allZones.length; i++) {
      const z = allZones[i];
      const p1 = this.worldToScreen(z.x1, z.y1);
      const p2 = this.worldToScreen(z.x2, z.y2);
      const rx = Math.min(p1.x, p2.x);
      const ry = Math.min(p1.y, p2.y);
      const rw = Math.abs(p2.x - p1.x);
      const rh = Math.abs(p2.y - p1.y);

      ctx.save();
      ctx.fillStyle = isLight ? 'rgba(3, 169, 244, 0.18)' : 'rgba(3, 169, 244, 0.22)';
      ctx.strokeStyle = isLight ? '#0288d1' : '#29b6f6';
      ctx.lineWidth = 2;
      ctx.setLineDash(z === this.draftZone ? [5, 4] : []);
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeRect(rx, ry, rw, rh);

      const wm = Math.abs(z.x2 - z.x1).toFixed(1);
      const hm = Math.abs(z.y2 - z.y1).toFixed(1);
      ctx.setLineDash([]);
      ctx.font = '600 11px system-ui, sans-serif';
      const label = `Zone ${i + 1} (${wm}m × ${hm}m)`;
      const tw = ctx.measureText(label).width + 10;
      ctx.fillStyle = isLight ? 'rgba(255, 255, 255, 0.92)' : 'rgba(28, 32, 40, 0.9)';
      ctx.fillRect(rx, Math.max(4, ry - 20), tw, 18);
      ctx.fillStyle = isLight ? '#01579b' : '#b3e5fc';
      ctx.fillText(label, rx + 5, Math.max(16, ry - 7));
      ctx.restore();
    }

    // 6. Room labels (theme-adaptive HA pills with numbered cleaning order badges)
    this.roomLabelRects = [];
    const selectedOrder = Array.from(this.selectedRooms);
    for (const room of this.map.rooms || []) {
      const p = this.worldToScreen(room.labelX ?? room.centroidX, room.labelY ?? room.centroidY);
      const orderNum = selectedOrder.indexOf(room.id) + 1;
      const isSelected = orderNum > 0;
      const showOrderBadge = isSelected && (!this.editorMode || selectedOrder.length > 1);
      const text = room.name;
      ctx.save();
      ctx.font = '600 12px system-ui, sans-serif';
      const textW = ctx.measureText(text).width;
      const badgeExtra = showOrderBadge ? 20 : isSelected ? 14 : 0;
      const tw = textW + 14 + badgeExtra;
      const th = 22;
      const rx = p.x - tw / 2;
      const ry = p.y - th / 2;
      this.roomLabelRects.push({ roomId: room.id, x: rx, y: ry, w: tw, h: th });
      ctx.fillStyle = isSelected
        ? '#03a9f4'
        : isLight
        ? 'rgba(255, 255, 255, 0.92)'
        : 'rgba(28, 32, 40, 0.86)';
      ctx.strokeStyle = isSelected
        ? '#0288d1'
        : isLight
        ? 'rgba(15, 23, 42, 0.14)'
        : 'rgba(255, 255, 255, 0.18)';
      ctx.lineWidth = 1;
      this._roundRect(ctx, rx, ry, tw, th, 999);
      ctx.fill();
      ctx.stroke();

      if (showOrderBadge) {
        const bx = rx + 11;
        const by = p.y;
        ctx.beginPath();
        ctx.arc(bx, by, 7.5, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.font = '700 10.5px system-ui, sans-serif';
        ctx.fillStyle = '#0277bd';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(orderNum), bx, by + 0.5);

        ctx.font = '600 12px system-ui, sans-serif';
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'left';
        ctx.fillText(text, rx + 23, p.y + 0.5);
      } else {
        ctx.fillStyle = isSelected ? '#ffffff' : isLight ? '#1e293b' : '#f3f4f6';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(isSelected ? `✓ ${text}` : text, p.x, p.y + 0.5);
      }
      ctx.restore();
    }

    // 7. Charger dock icon (minimal vector, theme-adaptive)
    if (this.map.charger) {
      const c = this.worldToScreen(this.map.charger.x, this.map.charger.y);
      const dockAccent = isLight ? '#2e7d32' : '#4caf50';
      ctx.save();
      ctx.translate(c.x, c.y);
      ctx.beginPath();
      ctx.arc(0, 0, 9, 0, Math.PI * 2);
      ctx.fillStyle = isLight ? '#ffffff' : '#1c2028';
      ctx.fill();
      ctx.strokeStyle = dockAccent;
      ctx.lineWidth = 1.75;
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(1.2, -5.0);
      ctx.lineTo(-3.2, 0.5);
      ctx.lineTo(0.2, 0.5);
      ctx.lineTo(-1.2, 5.0);
      ctx.lineTo(3.2, -0.5);
      ctx.lineTo(-0.2, -0.5);
      ctx.closePath();
      ctx.fillStyle = dockAccent;
      ctx.fill();
      ctx.restore();
    }

    // 8. Go-To Pin (Control mode only)
    const pin = this.editorMode ? null : this.gotoPin || this.map.gotoPoint;
    if (pin) {
      const p = this.worldToScreen(pin.x, pin.y);
      ctx.save();
      ctx.beginPath();
      ctx.arc(p.x, p.y, 8, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255, 152, 0, 0.26)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(p.x, p.y, 5, 0, Math.PI * 2);
      ctx.fillStyle = '#fb8c00';
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.restore();
    }

    // 9. Live Robot Marker with Heading Arrow (Control mode only)
    const displayPose = this.editorMode
      ? null
      : this.isCharging && this.map.charger
      ? this.map.charger
      : this.latestPose;
    if (displayPose) {
      const r = this.worldToScreen(displayPose.x, displayPose.y);
      const phi = displayPose.phi || 0;
      ctx.save();
      ctx.translate(r.x, r.y);
      // Outer halo (green tint while charging, HA sky blue otherwise)
      ctx.beginPath();
      ctx.arc(0, 0, 14, 0, Math.PI * 2);
      ctx.fillStyle = this.isCharging ? 'rgba(76, 175, 80, 0.32)' : 'rgba(3, 169, 244, 0.28)';
      ctx.fill();
      // Robot body
      ctx.beginPath();
      ctx.arc(0, 0, 8.5, 0, Math.PI * 2);
      ctx.fillStyle = '#03a9f4';
      ctx.fill();
      ctx.strokeStyle = this.isCharging ? '#4caf50' : '#ffffff';
      ctx.lineWidth = 2;
      ctx.stroke();
      // Heading arrow (Y inverted on canvas -> -phi)
      ctx.rotate(-phi);
      ctx.beginPath();
      ctx.moveTo(6, 0);
      ctx.lineTo(-2, -3.5);
      ctx.lineTo(-2, 3.5);
      ctx.closePath();
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.restore();
    }
  }

  _drawPolygon(pts, fill, stroke, lineWidth = 1.5, tag = null, showCorners = false) {
    if (!pts || pts.length < 3) return;
    const ctx = this.ctx;
    const screenPts = pts.map((pt) => this.worldToScreen(pt.x, pt.y));
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(screenPts[0].x, screenPts[0].y);
    for (let i = 1; i < screenPts.length; i++) {
      ctx.lineTo(screenPts[i].x, screenPts[i].y);
    }
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();

    if (showCorners) {
      for (const sp of screenPts) {
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, 5.5, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.strokeStyle = stroke;
        ctx.lineWidth = 2.2;
        ctx.stroke();
      }
    }

    if (tag) {
      let cx = 0, cy = 0;
      for (const sp of screenPts) {
        cx += sp.x;
        cy += sp.y;
      }
      cx /= screenPts.length;
      cy /= screenPts.length;
      ctx.font = '600 10px system-ui, sans-serif';
      const tw = ctx.measureText(tag).width + 8;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
      this._roundRect(ctx, cx - tw / 2, cy - 8, tw, 16, 4);
      ctx.fill();
      ctx.fillStyle = showCorners ? '#fde68a' : '#f1f5f9';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(tag, cx, cy + 0.5);
    }
    ctx.restore();
  }

  _drawPath(points, color, lineWidth) {
    const ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    let prev = null;
    for (const pt of points) {
      const p = this.worldToScreen(pt.x, pt.y);
      const jumped = prev && Math.hypot(pt.x - prev.x, pt.y - prev.y) > 1.5;
      if (!prev || jumped) {
        ctx.moveTo(p.x, p.y);
      } else {
        ctx.lineTo(p.x, p.y);
      }
      prev = pt;
    }
    ctx.stroke();
    ctx.restore();
  }

  // Draw path segmented by robot action: update === 1 (active cleaning) vs update === 0 (navigating/transit)
  _drawSegmentedPath(points, { cleanColor, navColor, cleanWidth = 2.3, navWidth = 1.8 }) {
    const ctx = this.ctx;
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    let segCleaning = null;
    let prev = null;

    const flush = () => {
      if (segCleaning === null) return;
      ctx.stroke();
      segCleaning = null;
    };

    for (const pt of points) {
      const isClean = pt.update !== 0;
      const p = this.worldToScreen(pt.x, pt.y);
      const jumped = prev && Math.hypot(pt.x - prev.x, pt.y - prev.y) > 1.5;

      if (!prev || jumped) {
        flush();
        prev = pt;
        continue;
      }

      if (segCleaning !== isClean) {
        flush();
        segCleaning = isClean;
        ctx.beginPath();
        ctx.strokeStyle = isClean ? cleanColor : navColor;
        ctx.lineWidth = isClean ? cleanWidth : navWidth;
        ctx.setLineDash(isClean ? [] : [5, 4]);
        const prevScreen = this.worldToScreen(prev.x, prev.y);
        ctx.moveTo(prevScreen.x, prevScreen.y);
      }
      ctx.lineTo(p.x, p.y);
      prev = pt;
    }

    flush();
    ctx.restore();
  }

  _drawPathLegend(cw, ch, cleanColor, navColor, isReplay) {
    const ctx = this.ctx;
    const isLight = this._isLightTheme();
    const x = 12;
    const y = ch - 34;
    const w = isReplay ? 216 : 196;
    const h = 24;
    ctx.save();
    ctx.fillStyle = isLight ? 'rgba(255, 255, 255, 0.9)' : 'rgba(28, 32, 40, 0.84)';
    ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.14)' : 'rgba(255, 255, 255, 0.14)';
    ctx.lineWidth = 1;
    this._roundRect(ctx, x, y, w, h, 8);
    ctx.fill();
    ctx.stroke();

    ctx.font = '600 11px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    const midY = y + h / 2;

    // Cleaning swatch
    ctx.strokeStyle = cleanColor;
    ctx.lineWidth = 2.4;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(x + 10, midY);
    ctx.lineTo(x + 26, midY);
    ctx.stroke();
    ctx.fillStyle = isLight ? '#1e293b' : '#f3f4f6';
    ctx.fillText(isReplay ? 'Replay Clean' : 'Cleaning', x + 32, midY + 0.5);

    // Navigating swatch
    const navX = isReplay ? x + 114 : x + 94;
    ctx.strokeStyle = navColor;
    ctx.lineWidth = 1.8;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(navX, midY);
    ctx.lineTo(navX + 16, midY);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = isLight ? '#475569' : '#cbd5e1';
    ctx.fillText('Navigating', navX + 22, midY + 0.5);
    ctx.restore();
  }

  _roundRect(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  _bindEvents() {
    window.addEventListener('resize', () => this.resize());

    // Wheel zoom centered at cursor
    this.canvas.addEventListener(
      'wheel',
      (e) => {
        if (!this.map) return;
        e.preventDefault();
        const rect = this.canvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const before = this.screenToImage(sx, sy);
        const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
        this.scale = Math.max(0.5, Math.min(25, this.scale * factor));
        this.offsetX = sx - before.x * this.scale;
        this.offsetY = sy - before.y * this.scale;
        this.render();
      },
      { passive: false }
    );

    this.canvas.addEventListener('pointerdown', (e) => {
      if (!this.map) return;
      this.canvas.setPointerCapture(e.pointerId);
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      this.pointers.set(e.pointerId, { sx, sy });

      if (this.pointers.size === 2) {
        // Pinch zoom start
        this.isPanning = false;
        this.isDrawingZone = false;
        this.isDrawingEditorShape = false;
        this.dragHandle = null;
        this.draftZone = null;
        this.draftLine = null;
        this.draftRect = null;
        const [a, b] = Array.from(this.pointers.values());
        this.lastPinchDist = Math.hypot(a.sx - b.sx, a.sy - b.sy);
        return;
      }

      this.dragStart = { sx, sy, offsetX: this.offsetX, offsetY: this.offsetY };
      this.didMove = false;

      if (this.tool === 'zone' && e.button === 0 && !e.shiftKey) {
        this.isDrawingZone = true;
        const w = this.screenToWorld(sx, sy);
        this.draftZone = { x1: w.x, y1: w.y, x2: w.x, y2: w.y };
      } else if (
        this.editorMode &&
        this.tool === 'select' &&
        this.selectedItem &&
        e.button === 0 &&
        !e.shiftKey
      ) {
        const hit = this._hitTestSelectedHandle(sx, sy);
        if (hit) {
          this.dragHandle = hit;
          this.canvas.style.cursor = 'grabbing';
        } else {
          this.isPanning = true;
        }
      } else if (
        this.editorMode &&
        (this.tool === 'draw-wall' || this.tool === 'room-split') &&
        e.button === 0 &&
        !e.shiftKey
      ) {
        this.isDrawingEditorShape = true;
        const w = this.screenToWorld(sx, sy);
        this.draftLine = { x1: w.x, y1: w.y, x2: w.x, y2: w.y };
      } else if (
        this.editorMode &&
        (this.tool === 'draw-nogo' || this.tool === 'draw-nomop') &&
        e.button === 0 &&
        !e.shiftKey
      ) {
        this.isDrawingEditorShape = true;
        const w = this.screenToWorld(sx, sy);
        this.draftRect = { x1: w.x, y1: w.y, x2: w.x, y2: w.y };
      } else {
        this.isPanning = true;
      }
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (!this.map) return;
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      // Update coordinate readout on hover
      const hoverWorld = this.screenToWorld(sx, sy);
      this.callbacks.onHover?.(hoverWorld);

      if (!this.pointers.has(e.pointerId)) {
        if (this.editorMode && this.tool === 'select' && this.selectedItem) {
          const hit = this._hitTestSelectedHandle(sx, sy);
          this.canvas.style.cursor = hit
            ? hit.mode === 'move'
              ? 'move'
              : 'grab'
            : 'pointer';
        }
        return;
      }
      this.pointers.set(e.pointerId, { sx, sy });

      if (this.pointers.size === 2) {
        const [a, b] = Array.from(this.pointers.values());
        const dist = Math.hypot(a.sx - b.sx, a.sy - b.sy);
        if (this.lastPinchDist) {
          const midX = (a.sx + b.sx) / 2;
          const midY = (a.sy + b.sy) / 2;
          const before = this.screenToImage(midX, midY);
          this.scale = Math.max(0.5, Math.min(25, this.scale * (dist / this.lastPinchDist)));
          this.offsetX = midX - before.x * this.scale;
          this.offsetY = midY - before.y * this.scale;
          this.render();
        }
        this.lastPinchDist = dist;
        return;
      }

      if (this.dragStart && Math.hypot(sx - this.dragStart.sx, sy - this.dragStart.sy) > 8) {
        this.didMove = true;
      }

      if (this.dragHandle) {
        const w = this.screenToWorld(sx, sy);
        this._applyHandleDrag(w);
        this.render();
      } else if (this.isDrawingZone && this.draftZone) {
        const w = this.screenToWorld(sx, sy);
        this.draftZone.x2 = w.x;
        this.draftZone.y2 = w.y;
        this.render();
      } else if (this.isDrawingEditorShape && this.draftLine) {
        const w = this.screenToWorld(sx, sy);
        this.draftLine.x2 = w.x;
        this.draftLine.y2 = w.y;
        this.render();
      } else if (this.isDrawingEditorShape && this.draftRect) {
        const w = this.screenToWorld(sx, sy);
        this.draftRect.x2 = w.x;
        this.draftRect.y2 = w.y;
        this.render();
      } else if (this.isPanning && this.dragStart) {
        this.offsetX = this.dragStart.offsetX + (sx - this.dragStart.sx);
        this.offsetY = this.dragStart.offsetY + (sy - this.dragStart.sy);
        this.render();
      }
    });

    const endPointer = (e) => {
      if (!this.pointers.has(e.pointerId)) return;
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) this.lastPinchDist = null;

      if (this.dragHandle) {
        const dh = this.dragHandle;
        this.dragHandle = null;
        this.canvas.style.cursor = 'pointer';
        if (dh.undoPushed) {
          this._notifyEditorChange();
        } else if (!this.didMove) {
          this._handleRestrictionHitTest(sx, sy);
        }
        this.render();
        return;
      }

      if (this.isDrawingZone && this.draftZone) {
        const z = this.draftZone;
        this.draftZone = null;
        this.isDrawingZone = false;
        if (Math.abs(z.x2 - z.x1) > 0.15 && Math.abs(z.y2 - z.y1) > 0.15) {
          this.zones.push(z);
          this.callbacks.onZonesChange?.(this.zones);
        }
        this.render();
        return;
      }

      if (this.isDrawingEditorShape) {
        this.isDrawingEditorShape = false;
        if (this.draftLine) {
          const ln = this.draftLine;
          this.draftLine = null;
          const dist = Math.hypot(ln.x2 - ln.x1, ln.y2 - ln.y1);
          if (this.tool === 'draw-wall' && dist >= 0.15) {
            this._pushUndo();
            this.editWalls.push({ x1: ln.x1, y1: ln.y1, x2: ln.x2, y2: ln.y2 });
            this.selectedItem = { kind: 'wall', index: this.editWalls.length - 1 };
            this.dirty = true;
            this._notifyEditorChange();
          } else if (this.tool === 'room-split') {
            if (dist >= 0.15) {
              this.splitLine = { x1: ln.x1, y1: ln.y1, x2: ln.x2, y2: ln.y2 };
              this.callbacks.onSplitLineChange?.(this.splitLine);
            } else if (!this.didMove) {
              this._handleRoomClick(sx, sy);
            }
          }
          this.render();
          return;
        }
        if (this.draftRect) {
          const r = this.draftRect;
          this.draftRect = null;
          if (Math.abs(r.x2 - r.x1) >= 0.15 && Math.abs(r.y2 - r.y1) >= 0.15) {
            const minX = Math.min(r.x1, r.x2);
            const maxX = Math.max(r.x1, r.x2);
            const minY = Math.min(r.y1, r.y2);
            const maxY = Math.max(r.y1, r.y2);
            const poly = [
              { x: minX, y: maxY },
              { x: minX, y: minY },
              { x: maxX, y: minY },
              { x: maxX, y: maxY },
            ];
            this._pushUndo();
            if (this.tool === 'draw-nogo') {
              this.editNoGo.push(poly);
              this.selectedItem = { kind: 'nogo', index: this.editNoGo.length - 1 };
            } else {
              this.editNoMop.push(poly);
              this.selectedItem = { kind: 'nomop', index: this.editNoMop.length - 1 };
            }
            this.dirty = true;
            this._notifyEditorChange();
          }
          this.render();
          return;
        }
      }

      this.isPanning = false;
      if (!this.didMove && this.map) {
        if (this.tool === 'rooms' || this.tool === 'room-select') {
          this._handleRoomClick(sx, sy);
        } else if (this.tool === 'select' && this.editorMode) {
          this._handleRestrictionHitTest(sx, sy);
        } else if (this.tool === 'goto') {
          const w = this.screenToWorld(sx, sy);
          this.gotoPin = { x: w.x, y: w.y };
          this.callbacks.onGotoChange?.(this.gotoPin);
          this.render();
        }
      }
    };

    this.canvas.addEventListener('pointerup', endPointer);
    this.canvas.addEventListener('pointercancel', endPointer);
  }

  _hitTestSelectedHandle(sx, sy) {
    const sel = this.selectedItem;
    if (!sel || !this.map) return null;
    const startWorld = this.screenToWorld(sx, sy);
    const handleRadius = 15;

    if (sel.kind === 'wall') {
      const wall = this.editWalls[sel.index];
      if (!wall) return null;
      const p1 = this.worldToScreen(wall.x1, wall.y1);
      const p2 = this.worldToScreen(wall.x2, wall.y2);
      if (Math.hypot(sx - p1.x, sy - p1.y) <= handleRadius) {
        return { kind: 'wall', index: sel.index, mode: 'p1', startWorld, origWall: { ...wall }, undoPushed: false };
      }
      if (Math.hypot(sx - p2.x, sy - p2.y) <= handleRadius) {
        return { kind: 'wall', index: sel.index, mode: 'p2', startWorld, origWall: { ...wall }, undoPushed: false };
      }
      if (this._distPointToSegment(sx, sy, p1.x, p1.y, p2.x, p2.y) <= 12) {
        return { kind: 'wall', index: sel.index, mode: 'move', startWorld, origWall: { ...wall }, undoPushed: false };
      }
      return null;
    }

    const list = sel.kind === 'nogo' ? this.editNoGo : sel.kind === 'nomop' ? this.editNoMop : null;
    const poly = list?.[sel.index];
    if (!poly || poly.length < 4) return null;
    const screenPts = poly.map((pt) => this.worldToScreen(pt.x, pt.y));
    for (let c = 0; c < 4; c++) {
      if (Math.hypot(sx - screenPts[c].x, sy - screenPts[c].y) <= handleRadius) {
        const opp = poly[(c + 2) % 4];
        return {
          kind: sel.kind,
          index: sel.index,
          mode: 'corner',
          cornerIdx: c,
          anchor: { x: opp.x, y: opp.y },
          startWorld,
          origPoly: poly.map((pt) => ({ x: pt.x, y: pt.y })),
          undoPushed: false,
        };
      }
    }
    if (this._pointInPolygon(sx, sy, screenPts)) {
      return {
        kind: sel.kind,
        index: sel.index,
        mode: 'move',
        startWorld,
        origPoly: poly.map((pt) => ({ x: pt.x, y: pt.y })),
        undoPushed: false,
      };
    }
    return null;
  }

  _applyHandleDrag(w) {
    const dh = this.dragHandle;
    if (!dh) return;
    if (!dh.undoPushed) {
      this._pushUndo();
      dh.undoPushed = true;
    }

    if (dh.kind === 'wall') {
      const wall = this.editWalls[dh.index];
      if (!wall) return;
      if (dh.mode === 'p1') {
        if (Math.hypot(wall.x2 - w.x, wall.y2 - w.y) >= 0.15) {
          wall.x1 = w.x;
          wall.y1 = w.y;
          this.dirty = true;
        }
      } else if (dh.mode === 'p2') {
        if (Math.hypot(w.x - wall.x1, w.y - wall.y1) >= 0.15) {
          wall.x2 = w.x;
          wall.y2 = w.y;
          this.dirty = true;
        }
      } else if (dh.mode === 'move') {
        const dx = w.x - dh.startWorld.x;
        const dy = w.y - dh.startWorld.y;
        wall.x1 = dh.origWall.x1 + dx;
        wall.y1 = dh.origWall.y1 + dy;
        wall.x2 = dh.origWall.x2 + dx;
        wall.y2 = dh.origWall.y2 + dy;
        this.dirty = true;
      }
      return;
    }

    const list = dh.kind === 'nogo' ? this.editNoGo : this.editNoMop;
    if (!list?.[dh.index]) return;
    if (dh.mode === 'corner') {
      const ax = dh.anchor.x;
      const ay = dh.anchor.y;
      let bx = w.x;
      let by = w.y;
      if (Math.abs(bx - ax) < 0.15) bx = ax + (bx >= ax ? 0.15 : -0.15);
      if (Math.abs(by - ay) < 0.15) by = ay + (by >= ay ? 0.15 : -0.15);
      const minX = Math.min(ax, bx);
      const maxX = Math.max(ax, bx);
      const minY = Math.min(ay, by);
      const maxY = Math.max(ay, by);
      list[dh.index] = [
        { x: minX, y: maxY },
        { x: minX, y: minY },
        { x: maxX, y: minY },
        { x: maxX, y: maxY },
      ];
      this.dirty = true;
    } else if (dh.mode === 'move') {
      const dx = w.x - dh.startWorld.x;
      const dy = w.y - dh.startWorld.y;
      list[dh.index] = dh.origPoly.map((pt) => ({ x: pt.x + dx, y: pt.y + dy }));
      this.dirty = true;
    }
  }

  _distPointToSegment(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return Math.hypot(px - ax, py - ay);
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  _pointInPolygon(px, py, screenPts) {
    let inside = false;
    for (let i = 0, j = screenPts.length - 1; i < screenPts.length; j = i++) {
      const xi = screenPts[i].x, yi = screenPts[i].y;
      const xj = screenPts[j].x, yj = screenPts[j].y;
      const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi || 1e-9) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  _handleRestrictionHitTest(sx, sy) {
    // 1. Virtual walls first (thin lines, 12px tolerance)
    let bestWall = -1;
    let bestDist = 12;
    for (let i = 0; i < this.editWalls.length; i++) {
      const w = this.editWalls[i];
      const p1 = this.worldToScreen(w.x1, w.y1);
      const p2 = this.worldToScreen(w.x2, w.y2);
      const d = this._distPointToSegment(sx, sy, p1.x, p1.y, p2.x, p2.y);
      if (d <= bestDist) {
        bestDist = d;
        bestWall = i;
      }
    }
    if (bestWall !== -1) {
      this.selectRestriction('wall', bestWall);
      return;
    }

    // 2. No-Go zones (topmost first)
    for (let i = this.editNoGo.length - 1; i >= 0; i--) {
      const sp = this.editNoGo[i].map((p) => this.worldToScreen(p.x, p.y));
      if (this._pointInPolygon(sx, sy, sp)) {
        this.selectRestriction('nogo', i);
        return;
      }
    }

    // 3. No-Mop zones (topmost first)
    for (let i = this.editNoMop.length - 1; i >= 0; i--) {
      const sp = this.editNoMop[i].map((p) => this.worldToScreen(p.x, p.y));
      if (this._pointInPolygon(sx, sy, sp)) {
        this.selectRestriction('nomop', i);
        return;
      }
    }

    // Clicked empty space -> clear selection
    this.selectRestriction(null, -1);
  }

  _handleRoomClick(sx, sy) {
    if (!this.map) return;

    // 1. Check room label pill hit-boxes first (topmost first, with 4px click/touch padding)
    const pad = 4;
    for (let i = this.roomLabelRects.length - 1; i >= 0; i--) {
      const r = this.roomLabelRects[i];
      if (sx >= r.x - pad && sx <= r.x + r.w + pad && sy >= r.y - pad && sy <= r.y + r.h + pad) {
        this.callbacks.onRoomToggle?.(r.roomId);
        return;
      }
    }

    // 2. Fallback to pixel lookup in occupancy grid
    if (!this.grid) return;
    const img = this.screenToImage(sx, sy);
    const ix = Math.floor(img.x);
    const iy = this.map.head.sizeY - 1 - Math.floor(img.y);
    if (ix < 0 || iy < 0 || ix >= this.map.head.sizeX || iy >= this.map.head.sizeY) return;
    const px = this.grid[iy * this.map.head.sizeX + ix];
    if (px >= 10 && px <= 109) {
      const roomId = px >= 60 ? px - 50 : px;
      this.callbacks.onRoomToggle?.(roomId);
    }
  }
}

window.MapViewer = MapViewer;
