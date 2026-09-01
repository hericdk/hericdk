/* PixelOLED Studio Web — editor de bitmaps/animações para displays OLED (SSD1306) em ESP32/Arduino.
   100% client-side: nada é enviado para servidores.

   Modelo de dados: cada quadro (frame) tem uma camada raster (pixels soltos, pintados com
   lápis/borracha/balde) e uma camada vetorial de "elementos" (linha, retângulo, círculo,
   triângulo, texto) organizados em grupos. Elementos continuam editáveis depois de criados
   (mover, girar, redimensionar, raio de borda, espessura, preenchido). Para pré-visualização
   e exportação, tudo é "achatado" (flatten) num bitmap 1-bit. */
(function () {
  "use strict";

  // ---------------------------------------------------------------------
  // Estado
  // ---------------------------------------------------------------------
  const state = {
    width: 128,
    height: 64,
    frames: [],          // array de { pixels:Uint8Array, elements:[Element], groups:[{id,name}], activeGroupId }
    durations: [],        // ms por quadro
    currentFrame: 0,
    zoom: 6,
    showGrid: true,
    onionSkin: true,
    tool: "pencil",
    brushSize: 1,          // espessura: brush raster E stroke width vetorial
    filled: false,
    cornerRadius: 0,
    drawValue: 1,
    selection: null,       // { type:'group', groupId } | { type:'element', elementId }
    elementClipboard: null,
    hover: null,            // { x, y } em coordenadas de pixel — usado para prévia antes de clicar
    previewVisible: false,
    previewPlaying: false,
    previewFrame: 0,
    previewTimer: null,
  };

  const history = { stack: [], index: -1, limit: 60 };

  let drag = null; // estado transitório de arraste do ponteiro
  let idCounter = 1;
  function genId() { return "e" + (idCounter++) + "_" + Math.random().toString(36).slice(2, 7); }

  // ---------------------------------------------------------------------
  // DOM helpers
  // ---------------------------------------------------------------------
  function $(sel) { return document.querySelector(sel); }
  function $all(sel) { return Array.from(document.querySelectorAll(sel)); }
  function escapeHtml(s) { const d = document.createElement("div"); d.textContent = s; return d.innerHTML; }

  const pixelCanvas = () => $("#pixelCanvas");
  const bufferCanvas = document.createElement("canvas");

  // ---------------------------------------------------------------------
  // Frames / grupos / elementos — estrutura de dados
  // ---------------------------------------------------------------------
  function newFrame(w, h) {
    return { pixels: new Uint8Array(w * h), elements: [], groups: [], activeGroupId: null };
  }
  function cloneFrame(f) {
    return {
      pixels: new Uint8Array(f.pixels),
      elements: f.elements.map((e) => ({ ...e })),
      groups: f.groups.map((g) => ({ ...g })),
      activeGroupId: f.activeGroupId,
    };
  }
  function currentFrame() { return state.frames[state.currentFrame]; }
  function getElementById(frame, id) { return frame.elements.find((e) => e.id === id); }

  function ensureActiveGroup(frame) {
    if (frame.activeGroupId && frame.groups.find((g) => g.id === frame.activeGroupId)) return frame.activeGroupId;
    const g = { id: genId(), name: `Layer ${frame.groups.length + 1}`, visible: true, locked: false };
    frame.groups.push(g);
    frame.activeGroupId = g.id;
    return g.id;
  }
  function createNewGroup() {
    const frame = currentFrame();
    const g = { id: genId(), name: `Layer ${frame.groups.length + 1}`, visible: true, locked: false };
    frame.groups.push(g);
    frame.activeGroupId = g.id;
    renderGroupsList();
  }
  function deleteGroup(groupId) {
    const frame = currentFrame();
    frame.elements = frame.elements.filter((e) => e.groupId !== groupId);
    frame.groups = frame.groups.filter((g) => g.id !== groupId);
    if (frame.activeGroupId === groupId) frame.activeGroupId = frame.groups[0] ? frame.groups[0].id : null;
    if (state.selection && state.selection.groupId === groupId) state.selection = null;
    pushHistory();
    renderGroupsList(); render(); updateStatusBar(); syncStyleControlsFromSelection();
  }

  // ---------------------------------------------------------------------
  // Raster (pixels soltos): utilidades pixel a pixel
  // ---------------------------------------------------------------------
  function setPixel(pixels, x, y, v) {
    if (x < 0 || y < 0 || x >= state.width || y >= state.height) return;
    pixels[y * state.width + x] = v ? 1 : 0;
  }
  function stampBrush(pixels, cx, cy, size, v) {
    const half = Math.floor((size - 1) / 2);
    for (let dy = 0; dy < size; dy++) {
      for (let dx = 0; dx < size; dx++) setPixel(pixels, cx - half + dx, cy - half + dy, v);
    }
  }
  function bresenhamLine(x0, y0, x1, y1, cb) {
    x0 = Math.round(x0); y0 = Math.round(y0); x1 = Math.round(x1); y1 = Math.round(y1);
    let dx = Math.abs(x1 - x0), sx = x0 < x1 ? 1 : -1;
    let dy = -Math.abs(y1 - y0), sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    while (true) {
      cb(x0, y0);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 >= dy) { err += dy; x0 += sx; }
      if (e2 <= dx) { err += dx; y0 += sy; }
    }
  }
  function strokeLine(pixels, x0, y0, x1, y1, size, v) {
    bresenhamLine(x0, y0, x1, y1, (x, y) => stampBrush(pixels, x, y, size, v));
  }
  // Lápis e borracha criam elementos vetoriais "à mão livre" (mesmo modelo dos
  // outros elementos: entram no grupo ativo, ficam movíveis/giráveis/redimensionáveis).
  function updateFreehandElementFromScratch(el, scratch) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let y = 0; y < state.height; y++) {
      for (let x = 0; x < state.width; x++) {
        if (scratch[y * state.width + x]) {
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
      }
    }
    if (minX === Infinity) { el.x = 0; el.y = 0; el.w = 1; el.h = 1; el.mask = new Uint8Array(1); return; }
    const w = maxX - minX + 1, h = maxY - minY + 1;
    const mask = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) mask[y * w + x] = scratch[(minY + y) * state.width + (minX + x)];
    }
    el.x = minX; el.y = minY; el.w = w; el.h = h; el.mask = mask;
  }
  function startFreehandStroke(p, val) {
    const frame = currentFrame();
    ensureActiveGroup(frame);
    const scratch = new Uint8Array(state.width * state.height);
    stampBrush(scratch, p.ix, p.iy, state.brushSize, 1);
    const el = {
      id: genId(), type: "freehand", x: 0, y: 0, w: 1, h: 1, rotation: 0,
      mask: null, value: val, strokeWidth: state.brushSize, groupId: frame.activeGroupId,
    };
    frame.elements.push(el);
    updateFreehandElementFromScratch(el, scratch);
    drag = { mode: "paintElement", elId: el.id, last: { x: p.ix, y: p.iy }, scratch };
  }

  function bucketFill(px, py, value) {
    const frame = currentFrame();
    const flat = flattenFrame(frame);
    const target = flat[py * state.width + px];
    if (target === value) return;
    const w = state.width, h = state.height;
    const stack = [[px, py]];
    const visited = new Uint8Array(w * h);
    const region = [];
    while (stack.length) {
      const [cx, cy] = stack.pop();
      if (cx < 0 || cy < 0 || cx >= w || cy >= h) continue;
      const idx = cy * w + cx;
      if (visited[idx]) continue;
      if (flat[idx] !== target) continue;
      visited[idx] = 1;
      region.push(idx);
      stack.push([cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]);
    }
    region.forEach((i) => { frame.pixels[i] = value; });
  }

  // ---------------------------------------------------------------------
  // Geometria vetorial (rotação, hit-test, handles)
  // ---------------------------------------------------------------------
  function rotatePoint(px, py, angle) {
    const c = Math.cos(angle), s = Math.sin(angle);
    return { x: px * c - py * s, y: px * s + py * c };
  }
  function elementCorners(el) {
    const cx = el.x + el.w / 2, cy = el.y + el.h / 2;
    const hw = el.w / 2, hh = el.h / 2;
    return [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([lx, ly]) => {
      const r = rotatePoint(lx, ly, el.rotation || 0);
      return { x: cx + r.x, y: cy + r.y };
    });
  }
  function hitTestElement(el, px, py) {
    const cx = el.x + el.w / 2, cy = el.y + el.h / 2;
    const rel = rotatePoint(px - cx, py - cy, -(el.rotation || 0));
    const hw = el.w / 2, hh = el.h / 2;
    if (el.type === "circle") {
      const nx = hw ? rel.x / hw : 0, ny = hh ? rel.y / hh : 0;
      return nx * nx + ny * ny <= 1.15;
    }
    return Math.abs(rel.x) <= hw + 1.5 && Math.abs(rel.y) <= hh + 1.5;
  }
  function hitTestTopElement(frame, px, py) {
    const lockedGroupIds = new Set(frame.groups.filter((g) => g.locked).map((g) => g.id));
    for (let i = frame.elements.length - 1; i >= 0; i--) {
      const el = frame.elements[i];
      if (lockedGroupIds.has(el.groupId)) continue;
      if (hitTestElement(el, px, py)) return el;
    }
    return null;
  }

  const HANDLE_TABLE = {
    default: {
      nw: (hw, hh) => ({ x: -hw, y: -hh }), n: (hw, hh) => ({ x: 0, y: -hh }), ne: (hw, hh) => ({ x: hw, y: -hh }),
      e: (hw, hh) => ({ x: hw, y: 0 }), se: (hw, hh) => ({ x: hw, y: hh }), s: (hw, hh) => ({ x: 0, y: hh }),
      sw: (hw, hh) => ({ x: -hw, y: hh }), w: (hw, hh) => ({ x: -hw, y: 0 }),
      rotate: (hw, hh, zoom) => ({ x: 0, y: -hh - 18 / zoom }),
    },
    line: {
      w: (hw) => ({ x: -hw, y: 0 }), e: (hw) => ({ x: hw, y: 0 }),
      rotate: (hw, hh, zoom) => ({ x: 0, y: -18 / zoom }),
    },
  };
  function handleTableFor(el) { return HANDLE_TABLE[el.type === "line" ? "line" : "default"]; }
  function getHandlePositionsWorld(el) {
    const table = handleTableFor(el);
    const cx = el.x + el.w / 2, cy = el.y + el.h / 2;
    const out = {};
    Object.keys(table).forEach((name) => {
      const local = table[name](el.w / 2, el.h / 2, state.zoom);
      const r = rotatePoint(local.x, local.y, el.rotation || 0);
      out[name] = { x: cx + r.x, y: cy + r.y };
    });
    return out;
  }
  function hitTestHandle(el, px, py, onlyRotate) {
    if (!el) return null;
    const handles = getHandlePositionsWorld(el);
    const tol = 6.5 / state.zoom;
    for (const name in handles) {
      if (onlyRotate && name !== "rotate") continue;
      if (Math.hypot(px - handles[name].x, py - handles[name].y) <= tol) return name;
    }
    return null;
  }

  // ---------------------------------------------------------------------
  // Histórico (undo/redo) — snapshot completo do projeto
  // ---------------------------------------------------------------------
  function snapshot() {
    return {
      width: state.width,
      height: state.height,
      frames: state.frames.map(cloneFrame),
      durations: state.durations.slice(),
      currentFrame: state.currentFrame,
    };
  }
  function pushHistory() {
    history.stack.length = history.index + 1;
    history.stack.push(snapshot());
    if (history.stack.length > history.limit) history.stack.shift();
    history.index = history.stack.length - 1;
    updateUndoRedoButtons();
  }
  function restoreSnapshot(s) {
    state.width = s.width; state.height = s.height;
    state.frames = s.frames.map(cloneFrame);
    state.durations = s.durations.slice();
    state.currentFrame = Math.min(s.currentFrame, state.frames.length - 1);
    state.selection = null;
    resizeCanvases();
    renderFramesList();
    renderGroupsList();
    render();
    updateStatusBar();
    syncStyleControlsFromSelection();
  }
  function undo() {
    if (history.index <= 0) return;
    history.index--;
    restoreSnapshot(history.stack[history.index]);
    updateUndoRedoButtons();
  }
  function redo() {
    if (history.index >= history.stack.length - 1) return;
    history.index++;
    restoreSnapshot(history.stack[history.index]);
    updateUndoRedoButtons();
  }
  function updateUndoRedoButtons() {
    $("#btnUndo").disabled = history.index <= 0;
    $("#btnRedo").disabled = history.index >= history.stack.length - 1;
  }

  // ---------------------------------------------------------------------
  // Projeto / redimensionamento
  // ---------------------------------------------------------------------
  function newProject(w, h, keepHistory) {
    state.width = w; state.height = h;
    state.frames = [newFrame(w, h)];
    state.durations = [200];
    state.currentFrame = 0;
    state.selection = null; state.elementClipboard = null;
    resizeCanvases();
    renderFramesList();
    renderGroupsList();
    render();
    updateStatusBar();
    syncStyleControlsFromSelection();
    if (!keepHistory) { history.stack = []; history.index = -1; pushHistory(); }
  }

  function resizeProjectTo(w, h) {
    const newFrames = state.frames.map((f) => {
      const nf = newFrame(w, h);
      const cw = Math.min(w, state.width), ch = Math.min(h, state.height);
      for (let y = 0; y < ch; y++) {
        for (let x = 0; x < cw; x++) nf.pixels[y * w + x] = f.pixels[y * state.width + x];
      }
      nf.elements = f.elements.map((e) => ({ ...e }));
      nf.groups = f.groups.map((g) => ({ ...g }));
      nf.activeGroupId = f.activeGroupId;
      return nf;
    });
    state.width = w; state.height = h;
    state.frames = newFrames;
    state.selection = null;
    resizeCanvases();
    renderFramesList();
    renderGroupsList();
    render();
    updateStatusBar();
    pushHistory();
  }

  function resizeCanvases() {
    bufferCanvas.width = state.width;
    bufferCanvas.height = state.height;
    const c = pixelCanvas();
    c.width = state.width * state.zoom;
    c.height = state.height * state.zoom;
  }

  // ---------------------------------------------------------------------
  // Rasterização de elementos vetoriais (para preview e exportação)
  // ---------------------------------------------------------------------
  function roundRectPath(ctx, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.arcTo(x + w, y, x + w, y + r, r);
    ctx.lineTo(x + w, y + h - r);
    ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
    ctx.lineTo(x + r, y + h);
    ctx.arcTo(x, y + h, x, y + h - r, r);
    ctx.lineTo(x, y + r);
    ctx.arcTo(x, y, x + r, y, r);
    ctx.closePath();
  }
  function drawElementOnCtx(ctx, el) {
    ctx.save();
    const cx = el.x + el.w / 2, cy = el.y + el.h / 2;
    ctx.translate(cx, cy);
    ctx.rotate(el.rotation || 0);
    ctx.globalCompositeOperation = el.value ? "source-over" : "destination-out";
    ctx.fillStyle = "#fff";
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = Math.max(1, el.strokeWidth || 1);
    ctx.lineJoin = "round";
    const hw = el.w / 2, hh = el.h / 2;
    switch (el.type) {
      case "rect": {
        const r = Math.max(0, Math.min(el.radius || 0, hw, hh));
        roundRectPath(ctx, -hw, -hh, el.w, el.h, r);
        if (el.filled) ctx.fill(); else ctx.stroke();
        break;
      }
      case "circle": {
        ctx.beginPath();
        ctx.ellipse(0, 0, Math.max(hw, 0.1), Math.max(hh, 0.1), 0, 0, Math.PI * 2);
        if (el.filled) ctx.fill(); else ctx.stroke();
        break;
      }
      case "triangle": {
        ctx.beginPath();
        ctx.moveTo(0, -hh); ctx.lineTo(-hw, hh); ctx.lineTo(hw, hh); ctx.closePath();
        if (el.filled) ctx.fill(); else ctx.stroke();
        break;
      }
      case "line": {
        ctx.beginPath();
        ctx.moveTo(-hw, 0); ctx.lineTo(hw, 0);
        ctx.stroke();
        break;
      }
      case "text": {
        ctx.font = `${el.fontSize}px monospace`;
        ctx.textBaseline = "top";
        ctx.fillText(el.text, -hw, -hh);
        break;
      }
      case "freehand":
      case "image": {
        if (el.mask && el.w > 0 && el.h > 0) {
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(buildMaskCanvas(el), -hw, -hh, el.w, el.h);
        }
        break;
      }
    }
    ctx.restore();
  }
  function buildMaskCanvas(el) {
    const c = document.createElement("canvas");
    c.width = el.w; c.height = el.h;
    const cctx = c.getContext("2d");
    const img = cctx.createImageData(el.w, el.h);
    for (let i = 0; i < el.mask.length; i++) {
      const o = i * 4;
      img.data[o] = 255; img.data[o + 1] = 255; img.data[o + 2] = 255;
      img.data[o + 3] = el.mask[i] ? 255 : 0;
    }
    cctx.putImageData(img, 0, 0);
    return c;
  }
  function flattenFrame(frame) {
    const off = document.createElement("canvas");
    off.width = state.width; off.height = state.height;
    const ctx = off.getContext("2d");
    const img = ctx.createImageData(state.width, state.height);
    for (let i = 0; i < frame.pixels.length; i++) {
      const o = i * 4;
      img.data[o] = 255; img.data[o + 1] = 255; img.data[o + 2] = 255;
      img.data[o + 3] = frame.pixels[i] ? 255 : 0;
    }
    ctx.putImageData(img, 0, 0);
    const hiddenGroupIds = new Set(frame.groups.filter((g) => g.visible === false).map((g) => g.id));
    frame.elements.forEach((el) => { if (!hiddenGroupIds.has(el.groupId)) drawElementOnCtx(ctx, el); });
    const outImg = ctx.getImageData(0, 0, state.width, state.height);
    const out = new Uint8Array(state.width * state.height);
    for (let i = 0; i < out.length; i++) out[i] = outImg.data[i * 4 + 3] > 127 ? 1 : 0;
    return out;
  }

  // ---------------------------------------------------------------------
  // Renderização da tela principal
  // ---------------------------------------------------------------------
  function render() {
    const frame = currentFrame();
    const flat = flattenFrame(frame);
    const bctx = bufferCanvas.getContext("2d");
    const img = bctx.createImageData(state.width, state.height);
    const onionPrev = state.onionSkin && state.currentFrame > 0 ? flattenFrame(state.frames[state.currentFrame - 1]) : null;

    for (let i = 0; i < flat.length; i++) {
      let r, g, b, a = 255;
      if (flat[i]) { r = 234; g = 247; b = 255; }
      else if (onionPrev && onionPrev[i]) { r = 255; g = 167; b = 38; a = 100; }
      else { r = 5; g = 7; b = 10; }
      const o = i * 4;
      img.data[o] = r; img.data[o + 1] = g; img.data[o + 2] = b; img.data[o + 3] = a;
    }
    bctx.putImageData(img, 0, 0);

    const c = pixelCanvas();
    const ctx = c.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.fillStyle = "#05070a";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(bufferCanvas, 0, 0, c.width, c.height);

    if (state.showGrid && state.zoom >= 4) drawGrid(ctx);
    drawSelectionOverlay(ctx);
    drawHoverPreview(ctx);
    if (state.previewVisible && !state.previewPlaying) renderMiniPreview();
  }

  function drawHoverPreview(ctx) {
    if (drag || !state.hover) return;
    const frame = currentFrame();
    if (state.tool === "pencil" || state.tool === "eraser") {
      const size = state.brushSize;
      const half = Math.floor((size - 1) / 2);
      const gx = Math.round(state.hover.x) - half, gy = Math.round(state.hover.y) - half;
      ctx.save();
      ctx.strokeStyle = state.tool === "eraser" ? "#ff6b6b" : "#4fd1ff";
      ctx.lineWidth = 1;
      ctx.strokeRect(gx * state.zoom + 0.5, gy * state.zoom + 0.5, size * state.zoom - 1, size * state.zoom - 1);
      ctx.restore();
    } else if (state.tool === "select" || state.tool === "cursor") {
      const hitEl = hitTestTopElement(frame, state.hover.x, state.hover.y);
      const already = state.selection && state.selection.type === "element" && hitEl && state.selection.elementId === hitEl.id;
      if (hitEl && !already) {
        const corners = elementCorners(hitEl);
        ctx.save();
        ctx.strokeStyle = "rgba(255,255,255,0.55)";
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 2]);
        ctx.beginPath();
        corners.forEach((c, i) => { const X = c.x * state.zoom, Y = c.y * state.zoom; if (i === 0) ctx.moveTo(X, Y); else ctx.lineTo(X, Y); });
        ctx.closePath(); ctx.stroke();
        ctx.restore();
      }
    }
  }

  function drawGrid(ctx) {
    ctx.strokeStyle = "rgba(255,255,255,0.08)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= state.width; x++) { ctx.moveTo(x * state.zoom + 0.5, 0); ctx.lineTo(x * state.zoom + 0.5, state.height * state.zoom); }
    for (let y = 0; y <= state.height; y++) { ctx.moveTo(0, y * state.zoom + 0.5); ctx.lineTo(state.width * state.zoom, y * state.zoom + 0.5); }
    ctx.stroke();
    ctx.strokeStyle = "rgba(79,209,255,0.25)";
    ctx.beginPath();
    for (let y = 0; y <= state.height; y += 8) { ctx.moveTo(0, y * state.zoom + 0.5); ctx.lineTo(state.width * state.zoom, y * state.zoom + 0.5); }
    ctx.stroke();
  }

  function drawSelectionOverlay(ctx) {
    if (!state.selection) return;
    const frame = currentFrame();
    if (state.selection.type === "group") {
      const els = frame.elements.filter((e) => e.groupId === state.selection.groupId);
      if (!els.length) return;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      els.forEach((el) => elementCorners(el).forEach((c) => {
        minX = Math.min(minX, c.x); minY = Math.min(minY, c.y);
        maxX = Math.max(maxX, c.x); maxY = Math.max(maxY, c.y);
      }));
      ctx.save();
      ctx.strokeStyle = "#3ecf8e"; ctx.lineWidth = 2; ctx.setLineDash([5, 3]);
      ctx.strokeRect(minX * state.zoom, minY * state.zoom, (maxX - minX) * state.zoom, (maxY - minY) * state.zoom);
      ctx.restore();
    } else if (state.selection.type === "element") {
      const el = getElementById(frame, state.selection.elementId);
      if (!el) return;
      const corners = elementCorners(el);
      ctx.save();
      ctx.strokeStyle = "#4fd1ff"; ctx.lineWidth = 2; ctx.setLineDash([4, 3]);
      ctx.beginPath();
      corners.forEach((c, i) => { const X = c.x * state.zoom, Y = c.y * state.zoom; if (i === 0) ctx.moveTo(X, Y); else ctx.lineTo(X, Y); });
      ctx.closePath(); ctx.stroke();
      ctx.setLineDash([]);
      const handles = getHandlePositionsWorld(el);
      const visibleHandles = state.tool === "cursor" ? ["rotate"] : Object.keys(handles);
      visibleHandles.forEach((name) => {
        const sx = handles[name].x * state.zoom, sy = handles[name].y * state.zoom;
        ctx.beginPath();
        if (name === "rotate") {
          ctx.fillStyle = "#3ecf8e";
          ctx.arc(sx, sy, 5, 0, Math.PI * 2); ctx.fill();
        } else {
          ctx.fillStyle = "#0e1116"; ctx.strokeStyle = "#4fd1ff"; ctx.lineWidth = 1.5;
          ctx.rect(sx - 4, sy - 4, 8, 8); ctx.fill(); ctx.stroke();
        }
      });
      ctx.restore();
    }
  }

  function updateStatusBar() {
    $("#statusSize").textContent = `${state.width}×${state.height}px`;
    const bytesPerFrame = Math.ceil(state.width / 8) * state.height;
    $("#statusBytes").textContent = `${bytesPerFrame} bytes/quadro`;
    $("#statusFrame").textContent = `Quadro ${state.currentFrame + 1}/${state.frames.length}`;
    const frame = currentFrame();
    let selTxt = "";
    if (state.selection && state.selection.type === "group") {
      const g = frame.groups.find((gr) => gr.id === state.selection.groupId);
      const count = frame.elements.filter((e) => e.groupId === state.selection.groupId).length;
      selTxt = g ? `Layer: ${g.name} (${count} elemento${count === 1 ? "" : "s"})` : "";
    } else if (state.selection && state.selection.type === "element") {
      const el = getElementById(frame, state.selection.elementId);
      selTxt = el ? `Elemento: ${el.type}` : "";
    }
    $("#statusSelection").textContent = selTxt;
  }

  // ---------------------------------------------------------------------
  // Ponteiro / interação no canvas
  // ---------------------------------------------------------------------
  function canvasToPixel(evt) {
    const c = pixelCanvas();
    const rect = c.getBoundingClientRect();
    const scaleX = c.width / rect.width, scaleY = c.height / rect.height;
    const px = ((evt.clientX - rect.left) * scaleX) / state.zoom;
    const py = ((evt.clientY - rect.top) * scaleY) / state.zoom;
    return { x: px, y: py, ix: Math.floor(px), iy: Math.floor(py) };
  }

  function onPointerDown(evt) {
    if (evt.button === 2) return;
    const p = canvasToPixel(evt);
    const tool = state.tool;
    const frame = currentFrame();

    if (tool === "text") {
      const hitEl = hitTestTopElement(frame, p.x, p.y);
      if (hitEl && hitEl.type === "text") openTextEditor(hitEl);
      else openTextCreator(p.ix, p.iy, evt.clientX, evt.clientY);
      return;
    }

    if (tool === "select" || tool === "cursor") { handleSelectPointerDown(p, evt, tool === "cursor"); return; }

    if (tool === "pencil" || tool === "eraser") {
      startFreehandStroke(p, tool === "eraser" ? 0 : state.drawValue);
    } else if (tool === "bucket") {
      bucketFill(p.ix, p.iy, state.drawValue);
      drag = null;
      pushHistory();
    } else if (["line", "rect", "circle", "triangle"].includes(tool)) {
      ensureActiveGroup(frame);
      const el = {
        id: genId(), type: tool, x: p.x, y: p.y, w: 0, h: 0, rotation: 0,
        filled: state.filled, strokeWidth: state.brushSize,
        radius: tool === "rect" ? state.cornerRadius : 0,
        value: state.drawValue, groupId: frame.activeGroupId,
      };
      if (tool === "line") el.h = Math.max(state.brushSize, 6);
      frame.elements.push(el);
      state.selection = { type: "element", elementId: el.id };
      drag = { mode: "createElement", elType: tool, start: { x: p.x, y: p.y }, elId: el.id };
    }
    render();
  }

  function onPointerMove(evt) {
    const p = canvasToPixel(evt);
    $("#statusCoords").textContent = `x: ${Math.max(0, Math.floor(p.x))} y: ${Math.max(0, Math.floor(p.y))}`;
    state.hover = { x: p.x, y: p.y };
    if (!drag) {
      if (["pencil", "eraser", "select", "cursor"].includes(state.tool)) render();
      return;
    }
    const frame = currentFrame();

    if (drag.mode === "paintElement") {
      const el = getElementById(frame, drag.elId);
      if (el) {
        strokeLine(drag.scratch, drag.last.x, drag.last.y, p.ix, p.iy, state.brushSize, 1);
        drag.last = { x: p.ix, y: p.iy };
        updateFreehandElementFromScratch(el, drag.scratch);
        render();
      }
    } else if (drag.mode === "createElement") {
      const el = getElementById(frame, drag.elId);
      if (!el) return;
      if (drag.elType === "line") {
        const dx = p.x - drag.start.x, dy = p.y - drag.start.y;
        const len = Math.max(2, Math.hypot(dx, dy));
        const angle = Math.atan2(dy, dx);
        const thickness = el.h;
        const cx = drag.start.x + Math.cos(angle) * len / 2;
        const cy = drag.start.y + Math.sin(angle) * len / 2;
        el.w = len; el.rotation = angle;
        el.x = cx - len / 2; el.y = cy - thickness / 2;
      } else {
        let w = p.x - drag.start.x, h = p.y - drag.start.y;
        if (evt.shiftKey) {
          const s = Math.max(Math.abs(w), Math.abs(h));
          w = (w < 0 ? -1 : 1) * s; h = (h < 0 ? -1 : 1) * s;
        }
        el.x = Math.min(drag.start.x, drag.start.x + w);
        el.y = Math.min(drag.start.y, drag.start.y + h);
        el.w = Math.abs(w); el.h = Math.abs(h);
      }
      render();
    } else if (drag.mode === "moveGroup") {
      const dx = p.x - drag.pointerStart.x, dy = p.y - drag.pointerStart.y;
      drag.orig.forEach((o) => { const el = getElementById(frame, o.id); if (el) { el.x = o.x + dx; el.y = o.y + dy; } });
      render();
    } else if (drag.mode === "moveElement") {
      const el = getElementById(frame, drag.elementId);
      if (el) { el.x = drag.origX + (p.x - drag.pointerStart.x); el.y = drag.origY + (p.y - drag.pointerStart.y); render(); }
    } else if (drag.mode === "resizeElement") {
      const el = getElementById(frame, drag.elementId);
      if (el) { applyResize(el, drag, p.x, p.y, evt.shiftKey); render(); }
    } else if (drag.mode === "rotateElement") {
      const el = getElementById(frame, drag.elementId);
      if (el) {
        const cx = el.x + el.w / 2, cy = el.y + el.h / 2;
        let ang = Math.atan2(p.y - cy, p.x - cx) + Math.PI / 2;
        if (evt.shiftKey) { const step = Math.PI / 12; ang = Math.round(ang / step) * step; }
        el.rotation = ang;
        render();
      }
    }
  }

  function onPointerUp() {
    if (!drag) return;
    const frame = currentFrame();
    if (drag.mode === "createElement") {
      const el = getElementById(frame, drag.elId);
      if (el) {
        if (drag.elType === "line") { if (el.w < 3) el.w = 12; }
        else { if (el.w < 3) el.w = 12; if (el.h < 3) el.h = 12; }
      }
      setTool("select");
    } else if (drag.mode === "paintElement") {
      const el = getElementById(frame, drag.elId);
      if (el && (!el.mask || !el.mask.some((v) => v))) {
        frame.elements = frame.elements.filter((e) => e.id !== el.id);
      }
    } else if (drag.mode === "resizeElement") {
      const el = getElementById(frame, drag.elementId);
      if (el && el.type === "image") recomputeImageMask(el);
    }
    pushHistory();
    drag = null;
    renderGroupsList();
    syncStyleControlsFromSelection();
    render();
    updateStatusBar();
  }

  function applyResize(el, dragInfo, mouseX, mouseY, shiftKey) {
    const rot = el.rotation || 0;
    const d = { x: mouseX - dragInfo.anchorWorld.x, y: mouseY - dragInfo.anchorWorld.y };
    const dLocal = rotatePoint(d.x, d.y, -rot);
    const minSize = 4;
    let newW = el.w, newH = el.h;
    if (dragInfo.affectsX) newW = Math.max(minSize, Math.abs(dLocal.x));
    if (dragInfo.affectsY) newH = Math.max(minSize, Math.abs(dLocal.y));
    if (shiftKey && dragInfo.affectsX && dragInfo.affectsY && el.type !== "line" && el.type !== "text") {
      const s = Math.max(newW, newH);
      newW = s; newH = s;
    }
    const anchorLocalNew = { x: Math.sign(dragInfo.anchorLocal.x) * newW / 2, y: Math.sign(dragInfo.anchorLocal.y) * newH / 2 };
    const rotOffset = rotatePoint(anchorLocalNew.x, anchorLocalNew.y, rot);
    const centerWorld = { x: dragInfo.anchorWorld.x - rotOffset.x, y: dragInfo.anchorWorld.y - rotOffset.y };
    el.w = newW; el.h = newH;
    el.x = centerWorld.x - newW / 2;
    el.y = centerWorld.y - newH / 2;
  }

  // -- ferramenta de seleção: grupo (mover) x elemento (mover/girar/redimensionar) --
  function selectTargetFor(hitEl) {
    const sel = state.selection;
    if (sel && sel.type === "element" && sel.elementId === hitEl.id) return "moveElement";
    if (sel && sel.type === "element") {
      const frame = currentFrame();
      const curEl = getElementById(frame, sel.elementId);
      if (curEl && curEl.groupId === hitEl.groupId && hitEl.id !== curEl.id) {
        state.selection = { type: "element", elementId: hitEl.id };
        return "moveElement";
      }
    }
    // clique simples (mesmo que já estivesse selecionado) sempre atua no grupo inteiro;
    // dois cliques rápidos (dblclick) é que "entram" no elemento individual — ver onDoubleClick.
    state.selection = { type: "group", groupId: hitEl.groupId };
    return "moveGroup";
  }

  function beginHandleDrag(el, handle) {
    if (handle === "rotate") {
      drag = { mode: "rotateElement", elementId: el.id };
      return;
    }
    const table = handleTableFor(el);
    const handleLocal = table[handle](el.w / 2, el.h / 2, state.zoom);
    const anchorLocal = { x: -handleLocal.x, y: -handleLocal.y };
    const cx = el.x + el.w / 2, cy = el.y + el.h / 2;
    const rOff = rotatePoint(anchorLocal.x, anchorLocal.y, el.rotation || 0);
    drag = {
      mode: "resizeElement", elementId: el.id, handle,
      anchorLocal, anchorWorld: { x: cx + rOff.x, y: cy + rOff.y },
      affectsX: handleLocal.x !== 0, affectsY: handleLocal.y !== 0,
    };
  }
  function beginMoveGroup(groupId, x, y) {
    const frame = currentFrame();
    const orig = frame.elements.filter((e) => e.groupId === groupId).map((e) => ({ id: e.id, x: e.x, y: e.y }));
    drag = { mode: "moveGroup", groupId, pointerStart: { x, y }, orig };
  }
  function beginMoveElement(elementId, x, y) {
    const el = getElementById(currentFrame(), elementId);
    drag = { mode: "moveElement", elementId, pointerStart: { x, y }, origX: el.x, origY: el.y };
  }

  function handleSelectPointerDown(p, evt, isCursor) {
    const frame = currentFrame();
    if (state.selection && state.selection.type === "element") {
      const el = getElementById(frame, state.selection.elementId);
      const handle = el && hitTestHandle(el, p.x, p.y, isCursor);
      if (handle) { beginHandleDrag(el, handle); render(); return; }
    }
    const hitEl = hitTestTopElement(frame, p.x, p.y);
    if (hitEl) {
      if (isCursor) {
        state.selection = { type: "element", elementId: hitEl.id };
        beginMoveElement(hitEl.id, p.x, p.y);
      } else {
        const mode = selectTargetFor(hitEl);
        if (mode === "moveGroup") beginMoveGroup(state.selection.groupId, p.x, p.y);
        else beginMoveElement(state.selection.elementId, p.x, p.y);
      }
    } else {
      state.selection = null;
      drag = null;
    }
    renderGroupsList();
    syncStyleControlsFromSelection();
    render();
    updateStatusBar();
  }

  function onCanvasDoubleClick(evt) {
    if (state.tool !== "select" && state.tool !== "cursor") return;
    const p = canvasToPixel(evt);
    const frame = currentFrame();
    const hitEl = hitTestTopElement(frame, p.x, p.y);
    if (!hitEl) return;
    drag = null;
    state.selection = { type: "element", elementId: hitEl.id };
    renderGroupsList();
    syncStyleControlsFromSelection();
    render();
    updateStatusBar();
  }

  function deleteSelection() {
    const frame = currentFrame();
    if (!state.selection) return;
    if (state.selection.type === "element") {
      frame.elements = frame.elements.filter((e) => e.id !== state.selection.elementId);
    } else if (state.selection.type === "group") {
      frame.elements = frame.elements.filter((e) => e.groupId !== state.selection.groupId);
      frame.groups = frame.groups.filter((g) => g.id !== state.selection.groupId);
      if (frame.activeGroupId === state.selection.groupId) frame.activeGroupId = frame.groups[0] ? frame.groups[0].id : null;
    }
    state.selection = null;
    pushHistory();
    renderGroupsList(); render(); updateStatusBar(); syncStyleControlsFromSelection();
  }
  function duplicateSelection() {
    const frame = currentFrame();
    if (!state.selection || state.selection.type !== "element") return;
    const el = getElementById(frame, state.selection.elementId);
    if (!el) return;
    const copy = { ...el, id: genId(), x: el.x + 6, y: el.y + 6 };
    frame.elements.push(copy);
    state.selection = { type: "element", elementId: copy.id };
    pushHistory();
    renderGroupsList(); render(); syncStyleControlsFromSelection();
  }
  function copyElement() {
    if (!state.selection || state.selection.type !== "element") return;
    const el = getElementById(currentFrame(), state.selection.elementId);
    if (el) state.elementClipboard = { ...el };
  }
  function pasteElement() {
    if (!state.elementClipboard) return;
    const frame = currentFrame();
    ensureActiveGroup(frame);
    const copy = { ...state.elementClipboard, id: genId(), x: state.elementClipboard.x + 6, y: state.elementClipboard.y + 6, groupId: frame.activeGroupId };
    frame.elements.push(copy);
    state.selection = { type: "element", elementId: copy.id };
    pushHistory();
    renderGroupsList(); render(); syncStyleControlsFromSelection();
  }

  // ---------------------------------------------------------------------
  // Texto (elemento vetorial rasterizado via canvas)
  // ---------------------------------------------------------------------
  let textOrigin = null;
  let textEditingId = null;
  function positionTextOverlay(clientX, clientY) {
    const overlay = $("#textOverlay");
    overlay.hidden = false;
    const ow = overlay.offsetWidth || 240, oh = overlay.offsetHeight || 90;
    overlay.style.left = Math.min(Math.max(4, clientX), window.innerWidth - ow - 4) + "px";
    overlay.style.top = Math.min(Math.max(4, clientY), window.innerHeight - oh - 4) + "px";
  }
  function openTextCreator(x, y, clientX, clientY) {
    textOrigin = { x, y };
    textEditingId = null;
    positionTextOverlay(clientX, clientY);
    $("#textInput").value = "";
    $("#textSize").value = 8;
    $("#textInput").focus();
  }
  function openTextEditor(el) {
    textEditingId = el.id;
    textOrigin = { x: el.x, y: el.y };
    const c = pixelCanvas(); const rect = c.getBoundingClientRect();
    positionTextOverlay(rect.left + el.x * state.zoom, rect.top + el.y * state.zoom);
    $("#textInput").value = el.text;
    $("#textSize").value = el.fontSize;
    $("#textInput").focus();
    $("#textInput").select();
  }
  function closeTextOverlay() { $("#textOverlay").hidden = true; textOrigin = null; textEditingId = null; }
  function commitTextOverlay() {
    const text = $("#textInput").value;
    if (!text) { closeTextOverlay(); return; }
    const fontSize = parseInt($("#textSize").value, 10) || 8;
    const off = document.createElement("canvas");
    const octx = off.getContext("2d");
    octx.font = `${fontSize}px monospace`;
    const w = Math.max(4, Math.ceil(octx.measureText(text).width));
    const h = fontSize + 2;
    const frame = currentFrame();
    if (textEditingId) {
      const el = getElementById(frame, textEditingId);
      if (el) { el.text = text; el.fontSize = fontSize; el.w = w; el.h = h; state.selection = { type: "element", elementId: el.id }; }
    } else {
      ensureActiveGroup(frame);
      const el = { id: genId(), type: "text", x: textOrigin.x, y: textOrigin.y, w, h, rotation: 0, text, fontSize, filled: true, strokeWidth: 1, radius: 0, value: state.drawValue, groupId: frame.activeGroupId };
      frame.elements.push(el);
      state.selection = { type: "element", elementId: el.id };
    }
    pushHistory();
    closeTextOverlay();
    setTool("select");
    renderGroupsList();
    render();
    updateStatusBar();
  }

  // ---------------------------------------------------------------------
  // Quadros / Animação (barra inferior)
  // ---------------------------------------------------------------------
  function renderFramesList() {
    const list = $("#framesList");
    list.innerHTML = "";
    state.frames.forEach((frame, i) => {
      const flat = flattenFrame(frame);
      const item = document.createElement("div");
      item.className = "frame-item" + (i === state.currentFrame ? " active" : "");
      const thumb = document.createElement("canvas");
      thumb.width = state.width; thumb.height = state.height;
      const tctx = thumb.getContext("2d");
      const img = tctx.createImageData(state.width, state.height);
      for (let p = 0; p < flat.length; p++) {
        const o = p * 4, on = flat[p];
        img.data[o] = on ? 234 : 5; img.data[o + 1] = on ? 247 : 7; img.data[o + 2] = on ? 255 : 10; img.data[o + 3] = 255;
      }
      tctx.putImageData(img, 0, 0);
      const meta = document.createElement("div");
      meta.className = "frame-meta";
      meta.innerHTML = `<b>#${i + 1}</b><br>${state.durations[i]} ms`;
      item.append(thumb, meta);
      item.addEventListener("click", () => selectFrame(i));
      list.appendChild(item);
    });
  }

  function selectFrame(i) {
    state.currentFrame = i;
    state.selection = null;
    renderFramesList();
    renderGroupsList();
    render();
    updateStatusBar();
    syncStyleControlsFromSelection();
    $("#frameDuration").value = state.durations[i];
  }

  function enableOnionSkinUI() {
    state.onionSkin = true;
    $("#toggleOnion").checked = true;
  }
  function frameAdd() {
    state.frames.splice(state.currentFrame + 1, 0, newFrame(state.width, state.height));
    state.durations.splice(state.currentFrame + 1, 0, state.durations[state.currentFrame] || 200);
    enableOnionSkinUI();
    selectFrame(state.currentFrame + 1);
    pushHistory();
  }
  function frameDup() {
    state.frames.splice(state.currentFrame + 1, 0, cloneFrame(currentFrame()));
    state.durations.splice(state.currentFrame + 1, 0, state.durations[state.currentFrame]);
    enableOnionSkinUI();
    selectFrame(state.currentFrame + 1);
    pushHistory();
  }
  function frameDel() {
    if (state.frames.length <= 1) return;
    state.frames.splice(state.currentFrame, 1);
    state.durations.splice(state.currentFrame, 1);
    selectFrame(Math.max(0, state.currentFrame - 1));
    pushHistory();
  }
  function frameMove(delta) {
    const i = state.currentFrame, j = i + delta;
    if (j < 0 || j >= state.frames.length) return;
    [state.frames[i], state.frames[j]] = [state.frames[j], state.frames[i]];
    [state.durations[i], state.durations[j]] = [state.durations[j], state.durations[i]];
    selectFrame(j);
    pushHistory();
  }
  function setCurrentFrameDuration(ms) {
    state.durations[state.currentFrame] = Math.max(10, ms | 0);
    renderFramesList();
    pushHistory();
  }
  function setAllFrameDurations(ms) {
    const v = Math.max(10, ms | 0);
    state.durations = state.durations.map(() => v);
    renderFramesList();
    pushHistory();
  }

  // ---------------------------------------------------------------------
  // Telinha de preview flutuante — independente da edição: quando parada,
  // espelha ao vivo o quadro que está sendo editado; quando em "play", roda
  // a animação sozinha (sem mudar o quadro em edição), sem grade nem ghost.
  // ---------------------------------------------------------------------
  function toggleMiniPreview(forceVisible) {
    state.previewVisible = forceVisible !== undefined ? forceVisible : !state.previewVisible;
    $("#miniPreview").hidden = !state.previewVisible;
    if (state.previewVisible) renderMiniPreview();
  }
  function togglePreviewPlay() {
    state.previewPlaying = !state.previewPlaying;
    const btn = $("#previewPlayToggle");
    btn.textContent = state.previewPlaying ? "⏸ Parar" : "▶ Reproduzir";
    btn.classList.toggle("playing", state.previewPlaying);
    if (state.previewPlaying) {
      if (!state.previewVisible) toggleMiniPreview(true);
      state.previewFrame = state.currentFrame;
      playPreviewNext();
    } else if (state.previewTimer) {
      clearTimeout(state.previewTimer); state.previewTimer = null;
      renderMiniPreview();
    }
  }
  function playPreviewNext() {
    if (!state.previewPlaying) return;
    const ms = state.durations[state.previewFrame] || 200;
    renderMiniPreview();
    state.previewTimer = setTimeout(() => {
      state.previewFrame = (state.previewFrame + 1) % state.frames.length;
      playPreviewNext();
    }, ms);
  }
  function renderMiniPreview() {
    if (!state.previewVisible) return;
    const frame = state.previewPlaying ? state.frames[state.previewFrame] : currentFrame();
    if (!frame) return;
    const flat = flattenFrame(frame);
    const pz = Math.max(2, Math.floor(220 / state.width));
    const c = $("#miniPreviewCanvas");
    c.width = state.width * pz; c.height = state.height * pz;
    const off = document.createElement("canvas");
    off.width = state.width; off.height = state.height;
    const octx = off.getContext("2d");
    const img = octx.createImageData(state.width, state.height);
    for (let i = 0; i < flat.length; i++) {
      const o = i * 4, on = flat[i];
      img.data[o] = on ? 234 : 5; img.data[o + 1] = on ? 247 : 7; img.data[o + 2] = on ? 255 : 10; img.data[o + 3] = 255;
    }
    octx.putImageData(img, 0, 0);
    const ctx = c.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.drawImage(off, 0, 0, c.width, c.height);
  }
  function initFloatingPanelDrag(panelId, headerId) {
    const panel = $(panelId), header = $(headerId);
    let dragState = null;
    header.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button")) return;
      const rect = panel.getBoundingClientRect();
      dragState = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
      header.setPointerCapture(e.pointerId);
    });
    header.addEventListener("pointermove", (e) => {
      if (!dragState) return;
      const left = Math.min(Math.max(4, e.clientX - dragState.dx), window.innerWidth - panel.offsetWidth - 4);
      const top = Math.min(Math.max(4, e.clientY - dragState.dy), window.innerHeight - panel.offsetHeight - 4);
      panel.style.left = left + "px"; panel.style.top = top + "px"; panel.style.right = "auto";
    });
    header.addEventListener("pointerup", () => { dragState = null; });
  }

  // ---------------------------------------------------------------------
  // Grupos — painel lateral
  // ---------------------------------------------------------------------
  function renderGroupsList() {
    const frame = currentFrame();
    const list = $("#groupsList");
    list.innerHTML = "";
    frame.groups.forEach((g) => {
      const count = frame.elements.filter((e) => e.groupId === g.id).length;
      const item = document.createElement("div");
      item.className = "group-item" + (g.id === frame.activeGroupId ? " active" : "") + (g.locked ? " locked" : "");
      const nameSpan = document.createElement("span");
      nameSpan.className = "group-name"; nameSpan.textContent = g.name;
      nameSpan.title = "Duplo clique para renomear";
      nameSpan.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        const nv = prompt("Nome da layer:", g.name);
        if (nv) { g.name = nv; renderGroupsList(); }
      });
      const countSpan = document.createElement("span");
      countSpan.className = "group-count"; countSpan.textContent = count;
      const eyeBtn = document.createElement("button");
      eyeBtn.className = "group-icon-btn" + (g.visible !== false ? " on" : "");
      eyeBtn.textContent = g.visible !== false ? "👁" : "🙈";
      eyeBtn.title = g.visible !== false ? "Ocultar layer" : "Mostrar layer";
      eyeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        g.visible = g.visible === false ? true : false;
        pushHistory();
        renderGroupsList(); render();
      });
      const lockBtn = document.createElement("button");
      lockBtn.className = "group-icon-btn" + (g.locked ? " on" : "");
      lockBtn.textContent = g.locked ? "🔒" : "🔓";
      lockBtn.title = g.locked ? "Destravar layer" : "Travar layer (impede seleção/edição)";
      lockBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        g.locked = !g.locked;
        if (g.locked && state.selection) {
          const sel = state.selection;
          const stillValid = (sel.type === "group" && sel.groupId === g.id) ||
            (sel.type === "element" && getElementById(frame, sel.elementId) && getElementById(frame, sel.elementId).groupId === g.id);
          if (stillValid) state.selection = null;
        }
        pushHistory();
        renderGroupsList(); render(); syncStyleControlsFromSelection();
      });
      const delBtn = document.createElement("button");
      delBtn.className = "group-del"; delBtn.textContent = "✕"; delBtn.title = "Excluir layer";
      delBtn.addEventListener("click", (e) => { e.stopPropagation(); deleteGroup(g.id); });
      item.append(nameSpan, countSpan, eyeBtn, lockBtn, delBtn);
      item.addEventListener("click", () => {
        if (g.locked) return;
        frame.activeGroupId = g.id;
        if (count > 0) { state.selection = { type: "group", groupId: g.id }; setTool("select"); }
        renderGroupsList(); render(); updateStatusBar(); syncStyleControlsFromSelection();
      });
      list.appendChild(item);
    });
    if (!frame.groups.length) list.innerHTML = '<p class="hint">Nenhuma layer ainda — crie uma forma ou clique em "+ Nova layer".</p>';
  }

  // ---------------------------------------------------------------------
  // Controles de estilo (espessura / preenchido / raio / cor) — refletem
  // o elemento selecionado, ou servem de padrão para o próximo elemento.
  // ---------------------------------------------------------------------
  function withElementOrDefault(applyToElement, applyToDefault) {
    const frame = currentFrame();
    const el = state.selection && state.selection.type === "element" ? getElementById(frame, state.selection.elementId) : null;
    if (el) applyToElement(el); else applyToDefault();
  }
  function syncStyleControlsFromSelection() {
    const frame = currentFrame();
    const el = state.selection && state.selection.type === "element" ? getElementById(frame, state.selection.elementId) : null;
    if (el) {
      $("#brushSize").value = el.strokeWidth || 1;
      $("#brushSizeVal").textContent = (el.strokeWidth || 1) + "px";
      $("#toggleFilled").checked = !!el.filled;
      $("#cornerRadius").value = el.radius || 0;
      $("#cornerRadiusVal").textContent = (el.radius || 0) + "px";
      $("#radiusBlock").hidden = el.type !== "rect";
      $("#filledBlock").hidden = !["rect", "circle", "triangle"].includes(el.type);
      $("#elEditText").hidden = el.type !== "text";
      $("#elEditImage").hidden = el.type !== "image";
      $("#elementActions").hidden = false;
    } else {
      $("#brushSize").value = state.brushSize;
      $("#brushSizeVal").textContent = state.brushSize + "px";
      $("#toggleFilled").checked = state.filled;
      $("#cornerRadius").value = state.cornerRadius;
      $("#cornerRadiusVal").textContent = state.cornerRadius + "px";
      $("#radiusBlock").hidden = state.tool !== "rect";
      $("#filledBlock").hidden = !["rect", "circle", "triangle"].includes(state.tool);
      $("#elEditText").hidden = true;
      $("#elEditImage").hidden = true;
      $("#elementActions").hidden = !(state.selection && state.selection.type === "element");
    }
  }

  // ---------------------------------------------------------------------
  // Empacotamento de bitmap
  // ---------------------------------------------------------------------
  function packHorizontal(pixels, w, h) {
    const bytesPerRow = Math.ceil(w / 8);
    const out = new Uint8Array(bytesPerRow * h);
    for (let y = 0; y < h; y++) {
      for (let bi = 0; bi < bytesPerRow; bi++) {
        let b = 0;
        for (let n = 0; n < 8; n++) {
          const x = bi * 8 + n;
          const px = x < w ? pixels[y * w + x] : 0;
          b |= px << (7 - n);
        }
        out[y * bytesPerRow + bi] = b;
      }
    }
    return out;
  }
  function unpackHorizontal(bytes, w, h) {
    const bytesPerRow = Math.ceil(w / 8);
    const pixels = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let bi = 0; bi < bytesPerRow; bi++) {
        const b = bytes[y * bytesPerRow + bi] || 0;
        for (let n = 0; n < 8; n++) {
          const x = bi * 8 + n;
          if (x < w) pixels[y * w + x] = (b >> (7 - n)) & 1;
        }
      }
    }
    return pixels;
  }
  function packVertical(pixels, w, h) {
    const pages = Math.ceil(h / 8);
    const out = new Uint8Array(w * pages);
    for (let p = 0; p < pages; p++) {
      for (let x = 0; x < w; x++) {
        let b = 0;
        for (let n = 0; n < 8; n++) {
          const y = p * 8 + n;
          const px = y < h ? pixels[y * w + x] : 0;
          b |= px << n;
        }
        out[p * w + x] = b;
      }
    }
    return out;
  }
  function unpackVertical(bytes, w, h) {
    const pages = Math.ceil(h / 8);
    const pixels = new Uint8Array(w * h);
    for (let p = 0; p < pages; p++) {
      for (let x = 0; x < w; x++) {
        const b = bytes[p * w + x] || 0;
        for (let n = 0; n < 8; n++) {
          const y = p * 8 + n;
          if (y < h) pixels[y * w + x] = (b >> n) & 1;
        }
      }
    }
    return pixels;
  }
  function packXBM(pixels, w, h) {
    const bytesPerRow = Math.ceil(w / 8);
    const out = new Uint8Array(bytesPerRow * h);
    for (let y = 0; y < h; y++) {
      for (let bi = 0; bi < bytesPerRow; bi++) {
        let b = 0;
        for (let n = 0; n < 8; n++) {
          const x = bi * 8 + n;
          const px = x < w ? pixels[y * w + x] : 0;
          b |= px << n;
        }
        out[y * bytesPerRow + bi] = b;
      }
    }
    return out;
  }
  function packFrame(pixels, w, h, format) { return format === "vertical" ? packVertical(pixels, w, h) : packHorizontal(pixels, w, h); }
  function unpackFrame(bytes, w, h, format) { return format === "vertical" ? unpackVertical(bytes, w, h) : unpackHorizontal(bytes, w, h); }

  function bytesToHexArray(bytes, perLine) {
    perLine = perLine || 16;
    const lines = [];
    for (let i = 0; i < bytes.length; i += perLine) {
      const chunk = Array.from(bytes.slice(i, i + perLine)).map((b) => "0x" + b.toString(16).toUpperCase().padStart(2, "0"));
      lines.push("  " + chunk.join(", ") + (i + perLine < bytes.length ? "," : ""));
    }
    return lines.join("\n");
  }
  function safeIdent(name) {
    return (name || "pixelart").replace(/[^a-zA-Z0-9_]/g, "_").replace(/^(\d)/, "_$1") || "pixelart";
  }

  // ---------------------------------------------------------------------
  // Geradores de código
  // ---------------------------------------------------------------------
  function generateHeader(name, format, allFrames) {
    const ident = safeIdent(name);
    const frames = allFrames ? state.frames : [currentFrame()];
    const durations = allFrames ? state.durations : [state.durations[state.currentFrame]];
    const w = state.width, h = state.height;
    let out = `// Gerado por PixelOLED Studio Web\n`;
    out += `// Display: ${w}x${h}px monocromático (SSD1306) — formato de bits: ${format === "vertical" ? "vertical (páginas nativas SSD1306)" : "horizontal (Adafruit_GFX drawBitmap)"}\n`;
    out += `#pragma once\n#include <Arduino.h>\n\n`;
    out += `#define ${ident.toUpperCase()}_WIDTH  ${w}\n#define ${ident.toUpperCase()}_HEIGHT ${h}\n#define ${ident.toUpperCase()}_FRAME_COUNT ${frames.length}\n\n`;
    frames.forEach((f, i) => {
      const bytes = packFrame(flattenFrame(f), w, h, format);
      out += `const uint8_t ${ident}_frame${i}[] PROGMEM = {\n${bytesToHexArray(bytes)}\n};\n\n`;
    });
    if (frames.length > 1) {
      out += `const uint8_t* const ${ident}_frames[] PROGMEM = {\n  ${frames.map((_, i) => ident + "_frame" + i).join(", ")}\n};\n\n`;
      out += `const uint16_t ${ident}_durations_ms[] PROGMEM = {\n  ${durations.join(", ")}\n};\n`;
    }
    return out;
  }
  function generateIno(name, allFrames, i2cAddr, sda, scl) {
    const ident = safeIdent(name);
    const frames = allFrames ? state.frames : [currentFrame()];
    const durations = allFrames ? state.durations : [state.durations[state.currentFrame]];
    const w = state.width, h = state.height;
    let out = `/*
  Sketch gerado por PixelOLED Studio Web
  Display OLED SSD1306 ${w}x${h} via I2C — pronto para ESP32/Arduino.

  Bibliotecas necessárias (Gerenciador de Bibliotecas do Arduino IDE):
    - Adafruit GFX Library
    - Adafruit SSD1306

  Ligações (ESP32 padrão): SDA -> GPIO${sda}, SCL -> GPIO${scl}, VCC -> 3V3, GND -> GND
  Endereço I2C do display: ${i2cAddr}
*/
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>

#define SCREEN_WIDTH  ${w}
#define SCREEN_HEIGHT ${h}
#define OLED_RESET    -1
#define I2C_ADDRESS   ${i2cAddr}
#define PIN_SDA       ${sda}
#define PIN_SCL       ${scl}

Adafruit_SSD1306 display(SCREEN_WIDTH, SCREEN_HEIGHT, &Wire, OLED_RESET);

`;
    frames.forEach((f, i) => {
      const bytes = packFrame(flattenFrame(f), w, h, "horizontal");
      out += `const uint8_t ${ident}_frame${i}[] PROGMEM = {\n${bytesToHexArray(bytes)}\n};\n\n`;
    });
    if (frames.length > 1) {
      out += `const uint8_t* const ${ident}_frames[] PROGMEM = {\n  ${frames.map((_, i) => ident + "_frame" + i).join(", ")}\n};\n`;
      out += `const uint16_t ${ident}_durations_ms[] PROGMEM = {\n  ${durations.join(", ")}\n};\n`;
      out += `const uint8_t ${ident}_frame_count = ${frames.length};\n\n`;
    }
    out += `void setup() {\n  Wire.begin(PIN_SDA, PIN_SCL);\n  if (!display.begin(SSD1306_SWITCHCAPVCC, I2C_ADDRESS)) {\n    for (;;) {} // falha ao inicializar o display\n  }\n  display.clearDisplay();\n`;
    if (frames.length > 1) {
      out += `}\n\nvoid loop() {\n  static uint8_t frame = 0;\n  display.clearDisplay();\n  display.drawBitmap(0, 0, (const uint8_t*)pgm_read_ptr(&${ident}_frames[frame]), SCREEN_WIDTH, SCREEN_HEIGHT, SSD1306_WHITE);\n  display.display();\n  uint16_t d = pgm_read_word(&${ident}_durations_ms[frame]);\n  frame = (frame + 1) % ${ident}_frame_count;\n  delay(d);\n}\n`;
    } else {
      out += `  display.drawBitmap(0, 0, ${ident}_frame0, SCREEN_WIDTH, SCREEN_HEIGHT, SSD1306_WHITE);\n  display.display();\n}\n\nvoid loop() {\n  // imagem estática — nada a fazer aqui\n}\n`;
    }
    return out;
  }
  function generateXBM(name) {
    const ident = safeIdent(name);
    const w = state.width, h = state.height;
    const bytes = packXBM(flattenFrame(currentFrame()), w, h);
    let out = `#define ${ident}_width ${w}\n#define ${ident}_height ${h}\n`;
    out += `static unsigned char ${ident}_bits[] = {\n${bytesToHexArray(bytes)}\n};\n`;
    return out;
  }
  function exportPNG(scale, allFrames) {
    const frames = allFrames ? state.frames : [currentFrame()];
    const w = state.width, h = state.height;
    const canvas = document.createElement("canvas");
    canvas.width = w * scale * frames.length;
    canvas.height = h * scale;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    frames.forEach((f, i) => {
      const flat = flattenFrame(f);
      const off = document.createElement("canvas");
      off.width = w; off.height = h;
      const octx = off.getContext("2d");
      const img = octx.createImageData(w, h);
      for (let p = 0; p < flat.length; p++) {
        const o = p * 4, on = flat[p];
        img.data[o] = on ? 255 : 0; img.data[o + 1] = on ? 255 : 0; img.data[o + 2] = on ? 255 : 0; img.data[o + 3] = 255;
      }
      octx.putImageData(img, 0, 0);
      ctx.drawImage(off, i * w * scale, 0, w * scale, h * scale);
    });
    return canvas;
  }

  // ---------------------------------------------------------------------
  // Importação de array C
  // ---------------------------------------------------------------------
  function parseCArrayBytes(text) {
    const matches = text.match(/0[xX][0-9a-fA-F]{1,2}/g);
    if (matches && matches.length) return matches.map((h) => parseInt(h, 16));
    const dec = text.match(/\b\d{1,3}\b/g);
    if (dec) return dec.map((d) => Math.max(0, Math.min(255, parseInt(d, 10))));
    return [];
  }

  // ---------------------------------------------------------------------
  // Importação / conversão de imagem — vira um elemento "image" editável
  // (móvel, redimensionável, com dither reeditável depois), igual às outras formas.
  // ---------------------------------------------------------------------
  const imgQueue = { files: [], index: 0 };
  let currentImgEl = null;      // Image ou <canvas> (quadro de GIF) fonte atual
  let lastImportedMask = null;  // { bits, w, h } — prévia calculada
  let lastFitBox = null;        // { dw, dh, dx, dy } relativo à tela, calculado no import
  let imageEditingId = null;    // se setado, estamos reeditando um elemento image já existente
  let gifFrames = null;         // array de <canvas>, um por quadro do GIF decodificado

  function computeFitBox(iw, ih, boxW, boxH, fitMode) {
    if (fitMode === "stretch") return { dw: boxW, dh: boxH, dx: 0, dy: 0 };
    const scale = fitMode === "cover" ? Math.max(boxW / iw, boxH / ih) : Math.min(boxW / iw, boxH / ih);
    const dw = iw * scale, dh = ih * scale;
    return { dw, dh, dx: (boxW - dw) / 2, dy: (boxH - dh) / 2 };
  }

  function resetImageModalButtons() {
    imageEditingId = null;
    $("#imgApplyCurrent").textContent = "Adicionar no quadro atual";
    $("#imgApplyNewFrame").hidden = false;
  }

  function startImageImport(fileList) {
    imgQueue.files = Array.from(fileList);
    imgQueue.index = 0;
    resetImageModalButtons();
    if (!imgQueue.files.length) return;
    $("#imageModal").hidden = false;
    loadNextQueuedImage();
  }
  async function loadNextQueuedImage() {
    gifFrames = null;
    $("#imgApplyGifAll").hidden = true;
    $("#imgGifInfo").hidden = true;
    if (imgQueue.index >= imgQueue.files.length) { $("#imageModal").hidden = true; return; }
    const file = imgQueue.files[imgQueue.index];
    $("#imgQueueInfo").textContent = `Imagem ${imgQueue.index + 1} de ${imgQueue.files.length}: ${file.name}`;
    const isGif = file.type === "image/gif" || /\.gif$/i.test(file.name);
    if (isGif && "ImageDecoder" in window) {
      try {
        const buf = await file.arrayBuffer();
        const decoder = new ImageDecoder({ data: buf, type: "image/gif" });
        await decoder.tracks.ready;
        const frameCount = decoder.tracks.selectedTrack.frameCount;
        const frames = [];
        for (let i = 0; i < frameCount; i++) {
          const { image } = await decoder.decode({ frameIndex: i });
          const c = document.createElement("canvas");
          c.width = image.displayWidth; c.height = image.displayHeight;
          c.getContext("2d").drawImage(image, 0, 0);
          image.close();
          frames.push(c);
        }
        decoder.close();
        gifFrames = frames;
        $("#imgGifInfo").hidden = false;
        $("#imgGifInfo").textContent = `GIF com ${frames.length} quadro(s) — o ajuste/dither escolhido abaixo será aplicado a todos de uma vez.`;
        $("#imgApplyGifAll").hidden = frames.length <= 1;
        currentImgEl = frames[0];
        updateImagePreview();
        return;
      } catch (err) {
        $("#imgGifInfo").hidden = false;
        $("#imgGifInfo").textContent = "Não foi possível decodificar os quadros do GIF — usando só o primeiro quadro.";
      }
    } else if (isGif) {
      $("#imgGifInfo").hidden = false;
      $("#imgGifInfo").textContent = "Este navegador não decodifica todos os quadros de GIF (recurso do Chrome/Edge) — só o primeiro quadro será importado.";
    }
    const img = new Image();
    img.onload = () => { currentImgEl = img; updateImagePreview(); };
    img.src = URL.createObjectURL(file);
  }

  function imageToDataURL(img) {
    const c = document.createElement("canvas");
    c.width = img.width; c.height = img.height;
    c.getContext("2d").drawImage(img, 0, 0);
    return c.toDataURL("image/png");
  }

  function adjustBrightnessContrast(gray, w, h, brightness, contrast) {
    const c = contrast / 100;
    const factor = (259 * (c * 255 + 255)) / (255 * (259 - c * 255));
    const out = new Float32Array(w * h);
    for (let i = 0; i < gray.length; i++) out[i] = Math.max(0, Math.min(255, factor * (gray[i] - 128) + 128 + brightness));
    return out;
  }
  const BAYER4 = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];
  function orderedDither(gray, w, h, threshold) {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const t = threshold + (BAYER4[y % 4][x % 4] / 16 - 0.5) * 128;
        out[i] = gray[i] >= t ? 1 : 0;
      }
    }
    return out;
  }
  function thresholdOnly(gray, w, h, threshold) {
    const out = new Uint8Array(w * h);
    for (let i = 0; i < gray.length; i++) out[i] = gray[i] >= threshold ? 1 : 0;
    return out;
  }
  function floydSteinberg(gray, w, h, threshold) {
    const buf = Float32Array.from(gray);
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const old = buf[i];
        const newVal = old >= threshold ? 255 : 0;
        out[i] = newVal ? 1 : 0;
        const err = old - newVal;
        if (x + 1 < w) buf[i + 1] += err * 7 / 16;
        if (x - 1 >= 0 && y + 1 < h) buf[i - 1 + w] += err * 3 / 16;
        if (y + 1 < h) buf[i + w] += err * 5 / 16;
        if (x + 1 < w && y + 1 < h) buf[i + 1 + w] += err * 1 / 16;
      }
    }
    return out;
  }
  function ditherGray(gray, w, h, style, threshold) {
    if (style === "ordered") return orderedDither(gray, w, h, threshold);
    if (style === "threshold") return thresholdOnly(gray, w, h, threshold);
    return floydSteinberg(gray, w, h, threshold);
  }
  function imageToGrayBox(imgEl, w, h) {
    const off = document.createElement("canvas");
    off.width = w; off.height = h;
    const octx = off.getContext("2d");
    octx.drawImage(imgEl, 0, 0, imgEl.width, imgEl.height, 0, 0, w, h);
    const imgData = octx.getImageData(0, 0, w, h);
    const gray = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) {
      const o = i * 4;
      gray[i] = 0.299 * imgData.data[o] + 0.587 * imgData.data[o + 1] + 0.114 * imgData.data[o + 2];
    }
    return gray;
  }
  // Recalcula a máscara 1-bit de um elemento "image" a partir da imagem original
  // guardada nele (el._img), usando o tamanho ATUAL da caixa (el.w/el.h) e as
  // configurações de dither salvas no elemento — chamado ao editar dither/estilo
  // ou depois de redimensionar o elemento pelas alças.
  function recomputeImageMask(el) {
    if (!el._img) return;
    const w = Math.max(1, Math.round(el.w)), h = Math.max(1, Math.round(el.h));
    let gray = imageToGrayBox(el._img, w, h);
    gray = adjustBrightnessContrast(gray, w, h, el.brightness || 0, el.contrast || 0);
    let bits = ditherGray(gray, w, h, el.ditherStyle || "floyd", el.threshold);
    if (el.invert) for (let i = 0; i < bits.length; i++) bits[i] = bits[i] ? 0 : 1;
    el.mask = bits; el.w = w; el.h = h;
  }

  function updateImagePreview() {
    if (!currentImgEl) return;
    const srcC = $("#imgPreviewSrc");
    srcC.width = currentImgEl.width; srcC.height = currentImgEl.height;
    srcC.getContext("2d").drawImage(currentImgEl, 0, 0);

    const fitMode = $("#imgFitMode").value;
    lastFitBox = computeFitBox(currentImgEl.width, currentImgEl.height, state.width, state.height, fitMode);
    const w = Math.max(1, Math.round(lastFitBox.dw)), h = Math.max(1, Math.round(lastFitBox.dh));

    let gray = imageToGrayBox(currentImgEl, w, h);
    const brightness = parseInt($("#imgBrightness").value, 10), contrast = parseInt($("#imgContrast").value, 10);
    gray = adjustBrightnessContrast(gray, w, h, brightness, contrast);
    const threshold = parseInt($("#imgThreshold").value, 10);
    const style = $("#imgDitherStyle").value;
    let bits = ditherGray(gray, w, h, style, threshold);
    if ($("#imgInvert").checked) for (let i = 0; i < bits.length; i++) bits[i] = bits[i] ? 0 : 1;

    lastImportedMask = { bits, w, h };
    const outC = $("#imgPreviewOut");
    outC.width = w; outC.height = h;
    const octx2 = outC.getContext("2d");
    const outImg = octx2.createImageData(w, h);
    for (let i = 0; i < bits.length; i++) {
      const o = i * 4, on = bits[i];
      outImg.data[o] = on ? 255 : 0; outImg.data[o + 1] = on ? 255 : 0; outImg.data[o + 2] = on ? 255 : 0; outImg.data[o + 3] = 255;
    }
    octx2.putImageData(outImg, 0, 0);
  }

  function currentImgSettings() {
    return {
      fitMode: $("#imgFitMode").value, ditherStyle: $("#imgDitherStyle").value,
      threshold: parseInt($("#imgThreshold").value, 10), invert: $("#imgInvert").checked,
      brightness: parseInt($("#imgBrightness").value, 10), contrast: parseInt($("#imgContrast").value, 10),
    };
  }
  function makeImageElement(frame, imgEl, box, settings) {
    ensureActiveGroup(frame);
    const w = Math.max(1, Math.round(box.dw)), h = Math.max(1, Math.round(box.dh));
    const el = {
      id: genId(), type: "image", x: Math.round(box.dx), y: Math.round(box.dy), w, h, rotation: 0, value: 1,
      groupId: frame.activeGroupId, mask: null, _img: imgEl, srcData: imageToDataURL(imgEl),
      ...settings,
    };
    recomputeImageMask(el);
    frame.elements.push(el);
    return el;
  }
  function applyImportedImage(target) {
    if (imageEditingId) {
      const el = getElementById(currentFrame(), imageEditingId);
      if (el) { Object.assign(el, currentImgSettings()); recomputeImageMask(el); pushHistory(); render(); }
      $("#imageModal").hidden = true;
      resetImageModalButtons();
      return;
    }
    if (!currentImgEl) return;
    const settings = currentImgSettings();
    if (target === "current") {
      const el = makeImageElement(currentFrame(), currentImgEl, lastFitBox, settings);
      state.selection = { type: "element", elementId: el.id };
    } else if (target === "new") {
      const nf = newFrame(state.width, state.height);
      const el = makeImageElement(nf, currentImgEl, lastFitBox, settings);
      state.frames.splice(state.currentFrame + 1, 0, nf);
      state.durations.splice(state.currentFrame + 1, 0, 200);
      state.currentFrame++;
      state.selection = { type: "element", elementId: el.id };
    }
    pushHistory();
    renderFramesList(); renderGroupsList(); render(); updateStatusBar(); syncStyleControlsFromSelection();
    imgQueue.index++;
    loadNextQueuedImage();
  }
  function applyGifAllFrames() {
    if (!gifFrames || !gifFrames.length) return;
    const settings = currentImgSettings();
    const insertAt = state.currentFrame + 1;
    gifFrames.forEach((frameImg, i) => {
      const box = computeFitBox(frameImg.width, frameImg.height, state.width, state.height, settings.fitMode);
      const nf = newFrame(state.width, state.height);
      makeImageElement(nf, frameImg, box, settings);
      state.frames.splice(insertAt + i, 0, nf);
      state.durations.splice(insertAt + i, 0, 100);
    });
    state.currentFrame = insertAt;
    pushHistory();
    renderFramesList(); renderGroupsList(); render(); updateStatusBar();
    $("#imageModal").hidden = true;
    imgQueue.index++;
    loadNextQueuedImage();
  }
  function openImageEditor(el) {
    if (!el._img) { alert("A imagem original ainda está carregando — tente novamente em instantes."); return; }
    imageEditingId = el.id;
    currentImgEl = el._img;
    $("#imgFitMode").value = el.fitMode || "contain";
    $("#imgDitherStyle").value = el.ditherStyle || "floyd";
    $("#imgThreshold").value = el.threshold; $("#imgThresholdVal").textContent = el.threshold;
    $("#imgInvert").checked = !!el.invert;
    $("#imgBrightness").value = el.brightness || 0; $("#imgBrightnessVal").textContent = el.brightness || 0;
    $("#imgContrast").value = el.contrast || 0; $("#imgContrastVal").textContent = el.contrast || 0;
    $("#imgApplyCurrent").textContent = "Aplicar alterações";
    $("#imgApplyNewFrame").hidden = true;
    $("#imgApplyGifAll").hidden = true;
    $("#imgGifInfo").hidden = true;
    $("#imgQueueInfo").textContent = "Editando a imagem selecionada";
    $("#imageModal").hidden = false;
    updateImagePreview();
  }

  // ---------------------------------------------------------------------
  // Projeto: salvar / abrir (JSON)
  // ---------------------------------------------------------------------
  function sanitizeElementForSave(e) {
    const copy = { ...e };
    delete copy._img;
    if (copy.mask) copy.mask = Array.from(copy.mask);
    return copy;
  }
  function saveProjectJSON() {
    const data = {
      type: "pixeloled-studio-project",
      version: 2,
      width: state.width,
      height: state.height,
      durations: state.durations,
      frames: state.frames.map((f) => ({
        pixels: Array.from(f.pixels),
        elements: f.elements.map(sanitizeElementForSave),
        groups: f.groups,
        activeGroupId: f.activeGroupId,
      })),
    };
    downloadBlob(JSON.stringify(data), `${safeIdent("projeto")}.json`, "application/json");
  }
  function reviveElement(e) {
    const el = { ...e };
    if (el.mask) el.mask = Uint8Array.from(el.mask);
    if (el.type === "image" && el.srcData) {
      const img = new Image();
      img.onload = () => { el._img = img; render(); };
      img.src = el.srcData;
    }
    return el;
  }
  function loadProjectJSON(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(reader.result);
        if (!data.width || !data.height || !Array.isArray(data.frames)) throw new Error("formato inválido");
        state.width = data.width; state.height = data.height;
        const isV1 = data.frames.length && Array.isArray(data.frames[0]);
        state.frames = data.frames.map((f) => {
          if (isV1) return { pixels: Uint8Array.from(f), elements: [], groups: [], activeGroupId: null };
          return {
            pixels: Uint8Array.from(f.pixels || []),
            elements: (f.elements || []).map(reviveElement),
            groups: (f.groups || []).map((g) => ({ visible: true, locked: false, ...g })),
            activeGroupId: f.activeGroupId || null,
          };
        });
        state.durations = data.durations && data.durations.length === state.frames.length ? data.durations.slice() : state.frames.map(() => 200);
        state.currentFrame = 0; state.selection = null;
        resizeCanvases(); renderFramesList(); renderGroupsList(); render(); updateStatusBar(); syncStyleControlsFromSelection();
        history.stack = []; history.index = -1; pushHistory();
      } catch (e) {
        alert("Não foi possível abrir o projeto: " + e.message);
      }
    };
    reader.readAsText(file);
  }
  function downloadBlob(content, filename, mime) {
    const blob = content instanceof Blob ? content : new Blob([content], { type: mime || "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  // ---------------------------------------------------------------------
  // Exportar (modal)
  // ---------------------------------------------------------------------
  let lastPngCanvas = null;
  function updateExportModalVisibility() {
    const fmt = $("#exportFormat").value;
    $("#rowFormatBits").hidden = !(fmt === "header");
    $("#rowAllFrames").hidden = !(fmt === "ino" || fmt === "header" || fmt === "png");
    $("#rowI2c").hidden = fmt !== "ino";
    $("#rowPngScale").hidden = fmt !== "png";
  }
  function generateExport() {
    const fmt = $("#exportFormat").value;
    const name = $("#exportName").value || "pixelart";
    const allFrames = $("#exportAllFrames").checked;
    let text = "";
    if (fmt === "ino") {
      text = generateIno(name, allFrames, $("#i2cAddr").value || "0x3C", $("#pinSda").value || 21, $("#pinScl").value || 22);
    } else if (fmt === "header") {
      text = generateHeader(name, $("#exportBitFormat").value, allFrames);
    } else if (fmt === "xbm") {
      text = generateXBM(name);
    } else if (fmt === "png") {
      const scale = parseInt($("#pngScale").value, 10) || 6;
      lastPngCanvas = exportPNG(scale, allFrames);
      $("#exportOutput").value = "(pré-visualização binária — use \"Baixar arquivo\" para salvar o PNG)";
      return;
    }
    lastPngCanvas = null;
    $("#exportOutput").value = text;
  }
  function doExportDownload() {
    const fmt = $("#exportFormat").value;
    const name = safeIdent($("#exportName").value || "pixelart");
    if (fmt === "png") {
      if (!lastPngCanvas) generateExport();
      lastPngCanvas.toBlob((blob) => downloadBlob(blob, `${name}.png`));
      return;
    }
    if (!$("#exportOutput").value) generateExport();
    const ext = fmt === "ino" ? "ino" : fmt === "header" ? "h" : "xbm";
    downloadBlob($("#exportOutput").value, `${name}.${ext}`, "text/plain");
  }
  function doExportCopy() {
    if (!$("#exportOutput").value) generateExport();
    navigator.clipboard?.writeText($("#exportOutput").value).catch(() => {});
  }

  // ---------------------------------------------------------------------
  // Ferramentas / UI geral
  // ---------------------------------------------------------------------
  function setTool(tool) {
    state.tool = tool;
    syncToolButtonUI();
    if (tool !== "select" && tool !== "cursor") state.selection = null;
    syncStyleControlsFromSelection();
    render();
    updateStatusBar();
  }
  function syncToolButtonUI() {
    $all(".tool-btn").forEach((b) => b.classList.toggle("active", b.dataset.tool === state.tool));
  }

  // ---------------------------------------------------------------------
  // Wiring de UI
  // ---------------------------------------------------------------------
  function init() {
    newProject(128, 64, true);
    history.stack = []; history.index = -1; pushHistory();

    $all(".tool-btn").forEach((btn) => btn.addEventListener("click", () => setTool(btn.dataset.tool)));

    $("#brushSize").addEventListener("input", (e) => {
      const v = parseInt(e.target.value, 10);
      $("#brushSizeVal").textContent = v + "px";
      withElementOrDefault((el) => { el.strokeWidth = v; if (el.type === "line") el.h = Math.max(v, 6); render(); }, () => { state.brushSize = v; });
    });
    $("#brushSize").addEventListener("change", () => { if (state.selection && state.selection.type === "element") pushHistory(); });

    $("#toggleFilled").addEventListener("change", (e) => {
      const v = e.target.checked;
      withElementOrDefault((el) => { el.filled = v; pushHistory(); render(); }, () => { state.filled = v; });
    });

    $("#cornerRadius").addEventListener("input", (e) => {
      const v = parseInt(e.target.value, 10);
      $("#cornerRadiusVal").textContent = v + "px";
      withElementOrDefault((el) => { el.radius = v; render(); }, () => { state.cornerRadius = v; });
    });
    $("#cornerRadius").addEventListener("change", () => { if (state.selection && state.selection.type === "element") pushHistory(); });

    $("#elDuplicate").addEventListener("click", duplicateSelection);
    $("#elDelete").addEventListener("click", deleteSelection);
    $("#elEditText").addEventListener("click", () => {
      if (state.selection && state.selection.type === "element") {
        const el = getElementById(currentFrame(), state.selection.elementId);
        if (el && el.type === "text") openTextEditor(el);
      }
    });

    $("#toggleGrid").addEventListener("change", (e) => { state.showGrid = e.target.checked; render(); });
    $("#toggleOnion").addEventListener("change", (e) => { state.onionSkin = e.target.checked; render(); });

    const c = pixelCanvas();
    c.addEventListener("pointerdown", (e) => { c.setPointerCapture(e.pointerId); onPointerDown(e); });
    c.addEventListener("pointermove", onPointerMove);
    c.addEventListener("pointerup", onPointerUp);
    c.addEventListener("dblclick", onCanvasDoubleClick);
    c.addEventListener("pointerleave", () => { state.hover = null; render(); });
    c.addEventListener("contextmenu", (e) => e.preventDefault());
    c.addEventListener("mousedown", (e) => {
      if (e.button === 2 && (state.tool === "pencil" || state.tool === "eraser")) {
        const p = canvasToPixel(e);
        startFreehandStroke(p, 0);
        render();
      }
    });

    function setZoom(z) {
      state.zoom = Math.max(2, Math.min(20, Math.round(z)));
      $("#zoomSlider").value = state.zoom;
      resizeCanvases(); render();
    }
    $("#zoomSlider").addEventListener("input", (e) => setZoom(parseInt(e.target.value, 10)));
    $("#zoomIn").addEventListener("click", () => setZoom(state.zoom + 1));
    $("#zoomOut").addEventListener("click", () => setZoom(state.zoom - 1));
    $("#zoomFit").addEventListener("click", () => {
      const wrap = $("#canvasWrap");
      const availW = wrap.clientWidth - 48, availH = wrap.clientHeight - 48;
      setZoom(Math.floor(Math.min(availW / state.width, availH / state.height)));
    });

    // Zoom por pinça de trackpad / Ctrl+scroll (desktop) e pinça de dois dedos (touch/iPad),
    // direto no canvas — sem isso o navegador tenta dar zoom na página inteira.
    const canvasWrapEl = $("#canvasWrap");
    canvasWrapEl.addEventListener("wheel", (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setZoom(state.zoom - e.deltaY * 0.05);
    }, { passive: false });
    let pinchStartDist = null, pinchStartZoom = null;
    canvasWrapEl.addEventListener("touchstart", (e) => {
      if (e.touches.length === 2) {
        pinchStartDist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
        pinchStartZoom = state.zoom;
      }
    }, { passive: true });
    canvasWrapEl.addEventListener("touchmove", (e) => {
      if (e.touches.length === 2 && pinchStartDist) {
        e.preventDefault();
        const dist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
        setZoom(pinchStartZoom * (dist / pinchStartDist));
      }
    }, { passive: false });
    canvasWrapEl.addEventListener("touchend", (e) => { if (e.touches.length < 2) pinchStartDist = null; });

    $("#miniPreviewToggle").addEventListener("click", () => toggleMiniPreview());
    $("#previewPlayToggle").addEventListener("click", togglePreviewPlay);
    initFloatingPanelDrag("#miniPreview", "#miniPreviewHeader");

    $("#layersToggle").addEventListener("click", () => {
      const panel = $("#layersPanel");
      panel.classList.toggle("collapsed");
      $("#layersToggle").textContent = panel.classList.contains("collapsed") ? "▸" : "▾";
    });
    initFloatingPanelDrag("#layersPanel", "#layersPanelHeader");

    $("#btnScreenSize").addEventListener("click", () => { $("#resolutionModal").hidden = false; });
    $("#resolutionClose").addEventListener("click", () => { $("#resolutionModal").hidden = true; });

    $("#btnUndo").addEventListener("click", undo);
    $("#btnRedo").addEventListener("click", redo);

    $("#textCommit").addEventListener("click", commitTextOverlay);
    $("#textCancel").addEventListener("click", closeTextOverlay);
    $("#textInput").addEventListener("keydown", (e) => { if (e.key === "Enter") commitTextOverlay(); if (e.key === "Escape") closeTextOverlay(); });

    $all(".preset-btn").forEach((btn) => btn.addEventListener("click", () => {
      resizeProjectTo(parseInt(btn.dataset.w, 10), parseInt(btn.dataset.h, 10));
      $("#customW").value = btn.dataset.w; $("#customH").value = btn.dataset.h;
    }));
    $("#applyCustomRes").addEventListener("click", () => {
      const w = Math.max(8, Math.min(256, parseInt($("#customW").value, 10) || 128));
      const h = Math.max(8, Math.min(256, parseInt($("#customH").value, 10) || 64));
      resizeProjectTo(w, h);
    });

    $("#groupNew").addEventListener("click", createNewGroup);

    $("#frameAdd").addEventListener("click", frameAdd);
    $("#frameDup").addEventListener("click", frameDup);
    $("#frameDel").addEventListener("click", frameDel);
    $("#frameMoveUp").addEventListener("click", () => frameMove(-1));
    $("#frameMoveDown").addEventListener("click", () => frameMove(1));
    $("#frameDuration").addEventListener("change", (e) => setCurrentFrameDuration(parseInt(e.target.value, 10)));
    $all(".dur-btn").forEach((btn) => btn.addEventListener("click", () => {
      $("#frameDuration").value = btn.dataset.ms;
      setCurrentFrameDuration(parseInt(btn.dataset.ms, 10));
    }));
    $("#frameDurationAll").addEventListener("click", () => setAllFrameDurations(parseInt($("#frameDuration").value, 10)));
    $("#framesToggle").addEventListener("click", () => {
      const bar = $("#framesBar");
      bar.classList.toggle("collapsed");
      $("#framesToggle").textContent = bar.classList.contains("collapsed") ? "▸" : "▾";
    });

    $("#btnNew").addEventListener("click", () => { if (confirm("Criar novo projeto? Alterações não salvas serão perdidas.")) newProject(state.width, state.height); });
    $("#btnSaveProject").addEventListener("click", saveProjectJSON);
    $("#fileOpenProject").addEventListener("change", (e) => { if (e.target.files[0]) loadProjectJSON(e.target.files[0]); e.target.value = ""; });

    $("#fileImportImage").addEventListener("change", (e) => { if (e.target.files.length) startImageImport(e.target.files); e.target.value = ""; });
    ["imgFitMode", "imgDitherStyle", "imgInvert", "imgThreshold", "imgBrightness", "imgContrast"].forEach((id) => {
      $("#" + id).addEventListener("input", () => {
        $("#imgThresholdVal").textContent = $("#imgThreshold").value;
        $("#imgBrightnessVal").textContent = $("#imgBrightness").value;
        $("#imgContrastVal").textContent = $("#imgContrast").value;
        updateImagePreview();
      });
    });
    $("#imgApplyCurrent").addEventListener("click", () => applyImportedImage("current"));
    $("#imgApplyNewFrame").addEventListener("click", () => applyImportedImage("new"));
    $("#imgApplyGifAll").addEventListener("click", applyGifAllFrames);
    $("#imgSkip").addEventListener("click", () => { imgQueue.index++; loadNextQueuedImage(); });
    $("#imgCancel").addEventListener("click", () => { $("#imageModal").hidden = true; resetImageModalButtons(); });
    $("#elEditImage").addEventListener("click", () => {
      if (state.selection && state.selection.type === "element") {
        const el = getElementById(currentFrame(), state.selection.elementId);
        if (el && el.type === "image") openImageEditor(el);
      }
    });

    $("#btnImportCArray").addEventListener("click", () => { $("#carrayModal").hidden = false; });
    $("#carrayClose").addEventListener("click", () => { $("#carrayModal").hidden = true; });
    $("#carrayApply").addEventListener("click", () => {
      const bytes = parseCArrayBytes($("#carrayInput").value);
      const w = parseInt($("#carrayW").value, 10), h = parseInt($("#carrayH").value, 10);
      const nFrames = Math.max(1, parseInt($("#carrayFrames").value, 10) || 1);
      const format = $("#carrayFormat").value;
      const bytesPerFrame = format === "vertical" ? w * Math.ceil(h / 8) : Math.ceil(w / 8) * h;
      if (!bytes.length || bytes.length < bytesPerFrame) {
        $("#carrayInfo").textContent = `Bytes insuficientes: encontrados ${bytes.length}, necessários ${bytesPerFrame} por quadro.`;
        return;
      }
      if (w !== state.width || h !== state.height) { state.width = w; state.height = h; resizeCanvases(); }
      const framesFound = Math.min(nFrames, Math.floor(bytes.length / bytesPerFrame));
      const newFrames = [];
      for (let i = 0; i < framesFound; i++) {
        const slice = bytes.slice(i * bytesPerFrame, (i + 1) * bytesPerFrame);
        const nf = newFrame(w, h);
        nf.pixels = unpackFrame(Uint8Array.from(slice), w, h, format);
        newFrames.push(nf);
      }
      state.frames = newFrames;
      state.durations = newFrames.map(() => 200);
      state.currentFrame = 0;
      state.selection = null;
      pushHistory();
      $("#carrayInfo").textContent = `Importado(s) ${framesFound} quadro(s) de ${w}x${h}.`;
      renderFramesList(); renderGroupsList(); render(); updateStatusBar();
      setTimeout(() => { $("#carrayModal").hidden = true; }, 400);
    });

    $("#btnExport").addEventListener("click", () => { updateExportModalVisibility(); $("#exportModal").hidden = false; generateExport(); });
    $("#exportClose").addEventListener("click", () => { $("#exportModal").hidden = true; });
    $("#exportFormat").addEventListener("change", () => { updateExportModalVisibility(); generateExport(); });
    $("#exportGenerate").addEventListener("click", generateExport);
    $("#exportCopy").addEventListener("click", doExportCopy);
    $("#exportDownload").addEventListener("click", doExportDownload);

    document.addEventListener("keydown", (e) => {
      if (document.activeElement && ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName)) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") { e.preventDefault(); duplicateSelection(); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") { copyElement(); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") { pasteElement(); }
      else if (e.key === "Delete" || e.key === "Backspace") { if (state.selection) { e.preventDefault(); deleteSelection(); } }
      else if (e.key === "Escape") { state.selection = null; renderGroupsList(); syncStyleControlsFromSelection(); render(); }
      else if (e.key === "p") setTool("pencil");
      else if (e.key === "e") setTool("eraser");
      else if (e.key === "l") setTool("line");
      else if (e.key === "m") setTool("select");
      else if (e.key === "c") setTool("cursor");
    });

    updateExportModalVisibility();
    syncStyleControlsFromSelection();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
