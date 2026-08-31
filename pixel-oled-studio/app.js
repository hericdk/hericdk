/* PixelOLED Studio Web — editor de bitmaps/animações para displays OLED (SSD1306) em ESP32/Arduino.
   100% client-side: nada é enviado para servidores. */
(function () {
  "use strict";

  // ---------------------------------------------------------------------
  // Estado
  // ---------------------------------------------------------------------
  const state = {
    width: 128,
    height: 64,
    frames: [],          // array de Uint8Array (0/1), um por quadro
    durations: [],        // ms por quadro
    currentFrame: 0,
    zoom: 6,
    showGrid: true,
    onionSkin: false,
    tool: "pencil",
    brushSize: 1,
    drawValue: 1,
    selection: null,      // {x,y,w,h} em coordenadas de pixel
    clipboard: null,      // {w,h,data:Uint8Array}
    floating: null,       // {x,y,w,h,data} — bloco de seleção em movimento
    playing: false,
    playTimer: null,
  };

  const history = { stack: [], index: -1, limit: 60 };

  let drag = null; // estado transitório de arraste do ponteiro

  // ---------------------------------------------------------------------
  // Utilidades de grade de pixels
  // ---------------------------------------------------------------------
  function newFrame(w, h) { return new Uint8Array(w * h); }
  function cloneFrame(f) { return new Uint8Array(f); }

  function getPixel(frame, x, y) {
    if (x < 0 || y < 0 || x >= state.width || y >= state.height) return 0;
    return frame[y * state.width + x];
  }
  function setPixel(frame, x, y, v) {
    if (x < 0 || y < 0 || x >= state.width || y >= state.height) return;
    frame[y * state.width + x] = v ? 1 : 0;
  }
  function currentFrameData() { return state.frames[state.currentFrame]; }

  function stampBrush(frame, cx, cy, size, v) {
    const half = Math.floor((size - 1) / 2);
    for (let dy = 0; dy < size; dy++) {
      for (let dx = 0; dx < size; dx++) {
        setPixel(frame, cx - half + dx, cy - half + dy, v);
      }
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

  function strokeLine(frame, x0, y0, x1, y1, size, v) {
    bresenhamLine(x0, y0, x1, y1, (x, y) => stampBrush(frame, x, y, size, v));
  }

  function drawRect(frame, x0, y0, x1, y1, filled, v) {
    const xa = Math.min(x0, x1), xb = Math.max(x0, x1);
    const ya = Math.min(y0, y1), yb = Math.max(y0, y1);
    if (filled) {
      for (let y = ya; y <= yb; y++) for (let x = xa; x <= xb; x++) setPixel(frame, x, y, v);
    } else {
      for (let x = xa; x <= xb; x++) { setPixel(frame, x, ya, v); setPixel(frame, x, yb, v); }
      for (let y = ya; y <= yb; y++) { setPixel(frame, xa, y, v); setPixel(frame, xb, y, v); }
    }
  }

  function drawEllipse(frame, x0, y0, x1, y1, filled, v) {
    const xa = Math.min(x0, x1), xb = Math.max(x0, x1);
    const ya = Math.min(y0, y1), yb = Math.max(y0, y1);
    const rx = Math.max(1, (xb - xa) / 2), ry = Math.max(1, (yb - ya) / 2);
    const cx = (xa + xb) / 2, cy = (ya + yb) / 2;
    if (filled) {
      for (let y = Math.floor(ya); y <= Math.ceil(yb); y++) {
        for (let x = Math.floor(xa); x <= Math.ceil(xb); x++) {
          const nx = (x - cx) / rx, ny = (y - cy) / ry;
          if (nx * nx + ny * ny <= 1) setPixel(frame, x, y, v);
        }
      }
    } else {
      const steps = Math.max(64, Math.round(Math.PI * (rx + ry)));
      let px = null, py = null;
      for (let i = 0; i <= steps; i++) {
        const t = (i / steps) * Math.PI * 2;
        const x = Math.round(cx + rx * Math.cos(t));
        const y = Math.round(cy + ry * Math.sin(t));
        if (px !== null) strokeLine(frame, px, py, x, y, 1, v); else setPixel(frame, x, y, v);
        px = x; py = y;
      }
    }
  }

  function drawTriangle(frame, x0, y0, x1, y1, filled, v) {
    const xa = Math.min(x0, x1), xb = Math.max(x0, x1);
    const ya = Math.min(y0, y1), yb = Math.max(y0, y1);
    const apex = { x: Math.round((xa + xb) / 2), y: ya };
    const bl = { x: xa, y: yb };
    const br = { x: xb, y: yb };
    if (filled) {
      const pts = [apex, bl, br].sort((a, b) => a.y - b.y);
      for (let y = pts[0].y; y <= pts[2].y; y++) {
        const xs = [];
        const edges = [[pts[0], pts[1]], [pts[1], pts[2]], [pts[0], pts[2]]];
        for (const [p0, p1] of edges) {
          if (p0.y === p1.y) continue;
          if (y >= Math.min(p0.y, p1.y) && y <= Math.max(p0.y, p1.y)) {
            const t = (y - p0.y) / (p1.y - p0.y);
            xs.push(p0.x + t * (p1.x - p0.x));
          }
        }
        if (xs.length >= 2) {
          const xmin = Math.round(Math.min(...xs)), xmax = Math.round(Math.max(...xs));
          for (let x = xmin; x <= xmax; x++) setPixel(frame, x, y, v);
        }
      }
    } else {
      strokeLine(frame, apex.x, apex.y, bl.x, bl.y, 1, v);
      strokeLine(frame, bl.x, bl.y, br.x, br.y, 1, v);
      strokeLine(frame, br.x, br.y, apex.x, apex.y, 1, v);
    }
  }

  function floodFill(frame, x, y, v) {
    const target = getPixel(frame, x, y);
    if (target === v) return;
    const w = state.width, h = state.height;
    const stack = [[x, y]];
    const visited = new Uint8Array(w * h);
    while (stack.length) {
      const [cx, cy] = stack.pop();
      if (cx < 0 || cy < 0 || cx >= w || cy >= h) continue;
      const idx = cy * w + cx;
      if (visited[idx]) continue;
      if (frame[idx] !== target) continue;
      visited[idx] = 1;
      frame[idx] = v;
      stack.push([cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]);
    }
  }

  // ---------------------------------------------------------------------
  // Histórico (undo/redo) — snapshot completo do projeto (leve o bastante)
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
    state.selection = null; state.floating = null;
    resizeCanvases();
    renderFramesList();
    render();
    updateStatusBar();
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
  // DOM helpers
  // ---------------------------------------------------------------------
  function $(sel) { return document.querySelector(sel); }
  function $all(sel) { return Array.from(document.querySelectorAll(sel)); }

  const pixelCanvas = () => $("#pixelCanvas");
  const bufferCanvas = document.createElement("canvas");

  // ---------------------------------------------------------------------
  // Projeto / redimensionamento
  // ---------------------------------------------------------------------
  function newProject(w, h, keepHistory) {
    state.width = w; state.height = h;
    state.frames = [newFrame(w, h)];
    state.durations = [200];
    state.currentFrame = 0;
    state.selection = null; state.floating = null; state.clipboard = null;
    resizeCanvases();
    renderFramesList();
    render();
    updateStatusBar();
    if (!keepHistory) { history.stack = []; history.index = -1; pushHistory(); }
  }

  function resizeProjectTo(w, h) {
    const newFrames = state.frames.map((f) => {
      const nf = newFrame(w, h);
      const cw = Math.min(w, state.width), ch = Math.min(h, state.height);
      for (let y = 0; y < ch; y++) {
        for (let x = 0; x < cw; x++) nf[y * w + x] = f[y * state.width + x];
      }
      return nf;
    });
    state.width = w; state.height = h;
    state.frames = newFrames;
    state.selection = null; state.floating = null;
    resizeCanvases();
    renderFramesList();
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
  // Renderização
  // ---------------------------------------------------------------------
  function render() {
    const frame = currentFrameData();
    const bctx = bufferCanvas.getContext("2d");
    const img = bctx.createImageData(state.width, state.height);
    const onionPrev = state.onionSkin && state.currentFrame > 0 ? state.frames[state.currentFrame - 1] : null;

    for (let i = 0; i < frame.length; i++) {
      let r, g, b, a = 255;
      const source = state.floating ? maskedValueWithFloating(i) : frame[i];
      if (source) { r = 234; g = 247; b = 255; }
      else if (onionPrev && onionPrev[i]) { r = 79; g = 209; b = 255; a = 60; }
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
    if (state.floating) drawFloatingOutline(ctx);
    if (state.selection && !state.floating) drawSelectionOutline(ctx, state.selection);
    if (drag && drag.previewShape) drawShapePreviewOutline(ctx);
  }

  function maskedValueWithFloating(idx) {
    const x = idx % state.width, y = Math.floor(idx / state.width);
    const fl = state.floating;
    if (x >= fl.x && x < fl.x + fl.w && y >= fl.y && y < fl.y + fl.h) {
      return fl.data[(y - fl.y) * fl.w + (x - fl.x)];
    }
    return currentFrameData()[idx];
  }

  function drawGrid(ctx) {
    ctx.strokeStyle = "rgba(255,255,255,0.08)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= state.width; x++) {
      ctx.moveTo(x * state.zoom + 0.5, 0);
      ctx.lineTo(x * state.zoom + 0.5, state.height * state.zoom);
    }
    for (let y = 0; y <= state.height; y++) {
      ctx.moveTo(0, y * state.zoom + 0.5);
      ctx.lineTo(state.width * state.zoom, y * state.zoom + 0.5);
    }
    ctx.stroke();
    // grade reforçada a cada 8px (referência de "página" SSD1306)
    ctx.strokeStyle = "rgba(79,209,255,0.25)";
    ctx.beginPath();
    for (let y = 0; y <= state.height; y += 8) {
      ctx.moveTo(0, y * state.zoom + 0.5);
      ctx.lineTo(state.width * state.zoom, y * state.zoom + 0.5);
    }
    ctx.stroke();
  }

  function drawSelectionOutline(ctx, sel) {
    ctx.save();
    ctx.strokeStyle = "#4fd1ff";
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 3]);
    ctx.strokeRect(sel.x * state.zoom, sel.y * state.zoom, sel.w * state.zoom, sel.h * state.zoom);
    ctx.restore();
  }
  function drawFloatingOutline(ctx) {
    const fl = state.floating;
    ctx.save();
    ctx.strokeStyle = "#3ecf8e";
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 3]);
    ctx.strokeRect(fl.x * state.zoom, fl.y * state.zoom, fl.w * state.zoom, fl.h * state.zoom);
    ctx.restore();
  }
  function drawShapePreviewOutline(ctx) {
    const { x0, y0, x1, y1 } = drag.previewShape;
    ctx.save();
    ctx.strokeStyle = "rgba(255,255,255,0.6)";
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.min(x0, x1) * state.zoom, Math.min(y0, y1) * state.zoom,
      (Math.abs(x1 - x0) + 1) * state.zoom, (Math.abs(y1 - y0) + 1) * state.zoom);
    ctx.restore();
  }

  function updateStatusBar() {
    $("#statusSize").textContent = `${state.width}×${state.height}px`;
    const bytesPerFrame = Math.ceil(state.width / 8) * state.height;
    $("#statusBytes").textContent = `${bytesPerFrame} bytes/quadro`;
    $("#statusFrame").textContent = `Quadro ${state.currentFrame + 1}/${state.frames.length}`;
  }

  // ---------------------------------------------------------------------
  // Ponteiro / interação no canvas
  // ---------------------------------------------------------------------
  function canvasToPixel(evt) {
    const c = pixelCanvas();
    const rect = c.getBoundingClientRect();
    const scaleX = c.width / rect.width, scaleY = c.height / rect.height;
    const px = Math.floor(((evt.clientX - rect.left) * scaleX) / state.zoom);
    const py = Math.floor(((evt.clientY - rect.top) * scaleY) / state.zoom);
    return { x: px, y: py };
  }

  function onPointerDown(evt) {
    if (evt.button === 2) return; // botão direito é tratado à parte (apagar rápido)
    const { x, y } = canvasToPixel(evt);
    const tool = state.tool;
    const v = state.drawValue;

    if (tool === "text") { openTextOverlay(x, y, evt.clientX, evt.clientY); return; }

    if (tool === "select") { handleSelectPointerDown(x, y); return; }

    pushHistory(); // snapshot antes de qualquer alteração de pixel
    const frame = currentFrameData();

    if (tool === "pencil" || tool === "eraser") {
      const val = tool === "eraser" ? 0 : v;
      stampBrush(frame, x, y, state.brushSize, val);
      drag = { tool, last: { x, y }, val };
    } else if (tool === "bucket") {
      floodFill(frame, x, y, v);
      drag = null;
    } else if (["line", "rect", "rectFill", "circle", "circleFill", "triangle", "triangleFill"].includes(tool)) {
      drag = { tool, start: { x, y }, val: v, previewShape: { x0: x, y0: y, x1: x, y1: y } };
    }
    render();
  }

  function onPointerMove(evt) {
    $("#statusCoords").textContent = `x: ${Math.max(0, canvasToPixel(evt).x)} y: ${Math.max(0, canvasToPixel(evt).y)}`;
    if (!drag) return;
    const { x, y } = canvasToPixel(evt);

    if (drag.tool === "pencil" || drag.tool === "eraser") {
      const frame = currentFrameData();
      strokeLine(frame, drag.last.x, drag.last.y, x, y, state.brushSize, drag.val);
      drag.last = { x, y };
      render();
    } else if (drag.previewShape) {
      drag.previewShape.x1 = x; drag.previewShape.y1 = y;
      render();
    } else if (drag.moveSelection) {
      const dx = x - drag.moveSelection.pointerStart.x, dy = y - drag.moveSelection.pointerStart.y;
      state.floating.x = drag.moveSelection.origin.x + dx;
      state.floating.y = drag.moveSelection.origin.y + dy;
      render();
    } else if (drag.rubberBand) {
      state.selection = normalizeRect(drag.rubberBand.x0, drag.rubberBand.y0, x, y);
      render();
    }
  }

  function onPointerUp(evt) {
    if (!drag) return;
    const { x, y } = canvasToPixel(evt);
    const frame = currentFrameData();

    if (drag.previewShape) {
      const { x: x0, y: y0 } = drag.start;
      commitShape(drag.tool, frame, x0, y0, x, y, drag.val);
    } else if (drag.moveSelection) {
      // posição final já refletida em state.floating; permanece flutuante até nova ação
    } else if (drag.rubberBand) {
      if (state.selection && (state.selection.w < 1 || state.selection.h < 1)) state.selection = null;
      updateSelectionUI();
    }
    drag = null;
    render();
  }

  function commitShape(tool, frame, x0, y0, x1, y1, v) {
    switch (tool) {
      case "line": strokeLine(frame, x0, y0, x1, y1, state.brushSize, v); break;
      case "rect": drawRect(frame, x0, y0, x1, y1, false, v); break;
      case "rectFill": drawRect(frame, x0, y0, x1, y1, true, v); break;
      case "circle": drawEllipse(frame, x0, y0, x1, y1, false, v); break;
      case "circleFill": drawEllipse(frame, x0, y0, x1, y1, true, v); break;
      case "triangle": drawTriangle(frame, x0, y0, x1, y1, false, v); break;
      case "triangleFill": drawTriangle(frame, x0, y0, x1, y1, true, v); break;
    }
  }

  function normalizeRect(x0, y0, x1, y1) {
    const xa = Math.max(0, Math.min(x0, x1)), xb = Math.min(state.width - 1, Math.max(x0, x1));
    const ya = Math.max(0, Math.min(y0, y1)), yb = Math.min(state.height - 1, Math.max(y0, y1));
    return { x: xa, y: ya, w: xb - xa + 1, h: yb - ya + 1 };
  }

  function handleSelectPointerDown(x, y) {
    const sel = state.selection;
    if (sel && !state.floating && x >= sel.x && x < sel.x + sel.w && y >= sel.y && y < sel.y + sel.h) {
      pushHistory();
      // levanta o bloco selecionado para mover
      const frame = currentFrameData();
      const data = new Uint8Array(sel.w * sel.h);
      for (let yy = 0; yy < sel.h; yy++) for (let xx = 0; xx < sel.w; xx++) {
        data[yy * sel.w + xx] = getPixel(frame, sel.x + xx, sel.y + yy);
        setPixel(frame, sel.x + xx, sel.y + yy, 0);
      }
      state.floating = { x: sel.x, y: sel.y, w: sel.w, h: sel.h, data };
      drag = { moveSelection: { pointerStart: { x, y }, origin: { x: sel.x, y: sel.y } } };
    } else {
      if (state.floating) commitFloating();
      drag = { rubberBand: { x0: x, y0: y } };
      state.selection = { x, y, w: 1, h: 1 };
    }
    render();
  }

  function commitFloating() {
    if (!state.floating) return;
    const fl = state.floating;
    const frame = currentFrameData();
    for (let yy = 0; yy < fl.h; yy++) {
      for (let xx = 0; xx < fl.w; xx++) {
        const v = fl.data[yy * fl.w + xx];
        if (v) setPixel(frame, fl.x + xx, fl.y + yy, v);
      }
    }
    state.selection = { x: fl.x, y: fl.y, w: fl.w, h: fl.h };
    state.floating = null;
  }

  function updateSelectionUI() {
    $("#selectionActions").hidden = !state.selection;
  }

  // ações de seleção
  function selCopy() {
    if (!state.selection) return;
    if (state.floating) commitFloating();
    const sel = state.selection, frame = currentFrameData();
    const data = new Uint8Array(sel.w * sel.h);
    for (let y = 0; y < sel.h; y++) for (let x = 0; x < sel.w; x++) data[y * sel.w + x] = getPixel(frame, sel.x + x, sel.y + y);
    state.clipboard = { w: sel.w, h: sel.h, data };
  }
  function selCut() {
    if (!state.selection) return;
    pushHistory();
    selCopy();
    const sel = state.selection, frame = currentFrameData();
    for (let y = 0; y < sel.h; y++) for (let x = 0; x < sel.w; x++) setPixel(frame, sel.x + x, sel.y + y, 0);
    render();
  }
  function selPaste() {
    if (!state.clipboard) return;
    pushHistory();
    if (state.floating) commitFloating();
    const cx = Math.max(0, Math.floor((state.width - state.clipboard.w) / 2));
    const cy = Math.max(0, Math.floor((state.height - state.clipboard.h) / 2));
    state.floating = { x: cx, y: cy, w: state.clipboard.w, h: state.clipboard.h, data: new Uint8Array(state.clipboard.data) };
    state.selection = { x: cx, y: cy, w: state.clipboard.w, h: state.clipboard.h };
    render();
    updateSelectionUI();
  }
  function selDelete() {
    if (!state.selection) return;
    pushHistory();
    if (state.floating) { state.floating = null; }
    else {
      const sel = state.selection, frame = currentFrameData();
      for (let y = 0; y < sel.h; y++) for (let x = 0; x < sel.w; x++) setPixel(frame, sel.x + x, sel.y + y, 0);
    }
    render();
  }
  function selTransform(kind) {
    if (!state.selection) return;
    pushHistory();
    if (state.floating) commitFloating();
    const sel = state.selection, frame = currentFrameData();
    const data = new Uint8Array(sel.w * sel.h);
    for (let y = 0; y < sel.h; y++) for (let x = 0; x < sel.w; x++) { data[y * sel.w + x] = getPixel(frame, sel.x + x, sel.y + y); setPixel(frame, sel.x + x, sel.y + y, 0); }

    let newW = sel.w, newH = sel.h, out;
    if (kind === "rotate") {
      newW = sel.h; newH = sel.w;
      out = new Uint8Array(newW * newH);
      for (let y = 0; y < sel.h; y++) for (let x = 0; x < sel.w; x++) {
        out[x * newW + (newW - 1 - y)] = data[y * sel.w + x];
      }
    } else if (kind === "fliph") {
      out = new Uint8Array(sel.w * sel.h);
      for (let y = 0; y < sel.h; y++) for (let x = 0; x < sel.w; x++) out[y * sel.w + (sel.w - 1 - x)] = data[y * sel.w + x];
    } else if (kind === "flipv") {
      out = new Uint8Array(sel.w * sel.h);
      for (let y = 0; y < sel.h; y++) for (let x = 0; x < sel.w; x++) out[(sel.h - 1 - y) * sel.w + x] = data[y * sel.w + x];
    }
    state.floating = { x: sel.x, y: sel.y, w: newW, h: newH, data: out };
    state.selection = { x: sel.x, y: sel.y, w: newW, h: newH };
    render();
  }

  // ---------------------------------------------------------------------
  // Texto (rasteriza via canvas para bitmap 1-bit)
  // ---------------------------------------------------------------------
  let textOrigin = null;
  function openTextOverlay(x, y, clientX, clientY) {
    textOrigin = { x, y };
    const overlay = $("#textOverlay");
    overlay.hidden = false;
    // posiciona com position:fixed a partir do ponto clicado, sem depender de scroll/zoom;
    // depois ajusta para não vazar da janela (overlay é medido só após ficar visível).
    const ow = overlay.offsetWidth || 240, oh = overlay.offsetHeight || 90;
    const left = Math.min(Math.max(4, clientX), window.innerWidth - ow - 4);
    const top = Math.min(Math.max(4, clientY), window.innerHeight - oh - 4);
    overlay.style.left = left + "px";
    overlay.style.top = top + "px";
    $("#textInput").value = "";
    $("#textInput").focus();
  }
  function closeTextOverlay() { $("#textOverlay").hidden = true; textOrigin = null; }
  function commitTextOverlay() {
    const text = $("#textInput").value;
    if (!text || !textOrigin) { closeTextOverlay(); return; }
    const size = parseInt($("#textSize").value, 10) || 8;
    stampText(text, textOrigin.x, textOrigin.y, size);
    closeTextOverlay();
  }
  function stampText(text, x, y, fontSize) {
    pushHistory();
    const off = document.createElement("canvas");
    off.width = Math.max(state.width, 512);
    off.height = fontSize * 2 + 8;
    const octx = off.getContext("2d");
    octx.fillStyle = "#000"; octx.fillRect(0, 0, off.width, off.height);
    octx.fillStyle = "#fff";
    octx.textBaseline = "top";
    octx.font = `${fontSize}px monospace`;
    octx.fillText(text, 0, 0);
    const metrics = octx.measureText(text);
    const tw = Math.max(1, Math.ceil(metrics.width));
    const th = fontSize + 2;
    const img = octx.getImageData(0, 0, tw, th);
    const frame = currentFrameData();
    for (let ty = 0; ty < th; ty++) {
      for (let tx = 0; tx < tw; tx++) {
        const lum = img.data[(ty * tw + tx) * 4]; // canal R (fundo preto/texto branco)
        if (lum > 128) setPixel(frame, x + tx, y + ty, state.drawValue);
      }
    }
    render();
  }

  // ---------------------------------------------------------------------
  // Quadros / Animação
  // ---------------------------------------------------------------------
  function renderFramesList() {
    const list = $("#framesList");
    list.innerHTML = "";
    state.frames.forEach((frame, i) => {
      const item = document.createElement("div");
      item.className = "frame-item" + (i === state.currentFrame ? " active" : "");
      const thumb = document.createElement("canvas");
      thumb.width = state.width; thumb.height = state.height;
      const tctx = thumb.getContext("2d");
      const img = tctx.createImageData(state.width, state.height);
      for (let p = 0; p < frame.length; p++) {
        const o = p * 4, on = frame[p];
        img.data[o] = on ? 234 : 5; img.data[o + 1] = on ? 247 : 7; img.data[o + 2] = on ? 255 : 10; img.data[o + 3] = 255;
      }
      tctx.putImageData(img, 0, 0);
      const meta = document.createElement("div");
      meta.className = "frame-meta";
      meta.innerHTML = `<b>#${i + 1}</b><br>${state.durations[i]} ms`;
      item.append(thumb, meta);
      item.addEventListener("click", () => { selectFrame(i); });
      list.appendChild(item);
    });
  }

  function selectFrame(i) {
    if (state.floating) commitFloating();
    state.currentFrame = i;
    state.selection = null;
    updateSelectionUI();
    renderFramesList();
    render();
    updateStatusBar();
    $("#frameDuration").value = state.durations[i];
  }

  function frameAdd() {
    pushHistory();
    state.frames.splice(state.currentFrame + 1, 0, newFrame(state.width, state.height));
    state.durations.splice(state.currentFrame + 1, 0, state.durations[state.currentFrame] || 200);
    selectFrame(state.currentFrame + 1);
  }
  function frameDup() {
    pushHistory();
    state.frames.splice(state.currentFrame + 1, 0, cloneFrame(currentFrameData()));
    state.durations.splice(state.currentFrame + 1, 0, state.durations[state.currentFrame]);
    selectFrame(state.currentFrame + 1);
  }
  function frameDel() {
    if (state.frames.length <= 1) return;
    pushHistory();
    state.frames.splice(state.currentFrame, 1);
    state.durations.splice(state.currentFrame, 1);
    selectFrame(Math.max(0, state.currentFrame - 1));
  }
  function frameMove(delta) {
    const i = state.currentFrame, j = i + delta;
    if (j < 0 || j >= state.frames.length) return;
    pushHistory();
    [state.frames[i], state.frames[j]] = [state.frames[j], state.frames[i]];
    [state.durations[i], state.durations[j]] = [state.durations[j], state.durations[i]];
    selectFrame(j);
  }
  function setCurrentFrameDuration(ms) {
    state.durations[state.currentFrame] = Math.max(20, ms | 0);
    renderFramesList();
  }

  function togglePlay() {
    state.playing = !state.playing;
    $("#playToggle").textContent = state.playing ? "⏸ Pausar" : "▶ Reproduzir";
    if (state.playing) playNextFrame();
    else if (state.playTimer) { clearTimeout(state.playTimer); state.playTimer = null; }
  }
  function playNextFrame() {
    if (!state.playing) return;
    const next = (state.currentFrame + 1) % state.frames.length;
    const ms = state.durations[state.currentFrame] || 200;
    state.playTimer = setTimeout(() => {
      state.currentFrame = next;
      renderFramesList(); render(); updateStatusBar();
      playNextFrame();
    }, ms);
  }

  // ---------------------------------------------------------------------
  // Empacotamento de bitmap
  // ---------------------------------------------------------------------
  function packHorizontal(frame, w, h) {
    const bytesPerRow = Math.ceil(w / 8);
    const out = new Uint8Array(bytesPerRow * h);
    for (let y = 0; y < h; y++) {
      for (let bi = 0; bi < bytesPerRow; bi++) {
        let b = 0;
        for (let n = 0; n < 8; n++) {
          const x = bi * 8 + n;
          const px = x < w ? frame[y * w + x] : 0;
          b |= px << (7 - n);
        }
        out[y * bytesPerRow + bi] = b;
      }
    }
    return out;
  }
  function unpackHorizontal(bytes, w, h) {
    const bytesPerRow = Math.ceil(w / 8);
    const frame = newFrame(w, h);
    for (let y = 0; y < h; y++) {
      for (let bi = 0; bi < bytesPerRow; bi++) {
        const b = bytes[y * bytesPerRow + bi] || 0;
        for (let n = 0; n < 8; n++) {
          const x = bi * 8 + n;
          if (x < w) frame[y * w + x] = (b >> (7 - n)) & 1;
        }
      }
    }
    return frame;
  }

  function packVertical(frame, w, h) {
    const pages = Math.ceil(h / 8);
    const out = new Uint8Array(w * pages);
    for (let p = 0; p < pages; p++) {
      for (let x = 0; x < w; x++) {
        let b = 0;
        for (let n = 0; n < 8; n++) {
          const y = p * 8 + n;
          const px = y < h ? frame[y * w + x] : 0;
          b |= px << n;
        }
        out[p * w + x] = b;
      }
    }
    return out;
  }
  function unpackVertical(bytes, w, h) {
    const pages = Math.ceil(h / 8);
    const frame = newFrame(w, h);
    for (let p = 0; p < pages; p++) {
      for (let x = 0; x < w; x++) {
        const b = bytes[p * w + x] || 0;
        for (let n = 0; n < 8; n++) {
          const y = p * 8 + n;
          if (y < h) frame[y * w + x] = (b >> n) & 1;
        }
      }
    }
    return frame;
  }

  function packXBM(frame, w, h) {
    const bytesPerRow = Math.ceil(w / 8);
    const out = new Uint8Array(bytesPerRow * h);
    for (let y = 0; y < h; y++) {
      for (let bi = 0; bi < bytesPerRow; bi++) {
        let b = 0;
        for (let n = 0; n < 8; n++) {
          const x = bi * 8 + n;
          const px = x < w ? frame[y * w + x] : 0;
          b |= px << n; // XBM: LSB = pixel mais à esquerda
        }
        out[y * bytesPerRow + bi] = b;
      }
    }
    return out;
  }

  function packFrame(frame, w, h, format) {
    return format === "vertical" ? packVertical(frame, w, h) : packHorizontal(frame, w, h);
  }
  function unpackFrame(bytes, w, h, format) {
    return format === "vertical" ? unpackVertical(bytes, w, h) : unpackHorizontal(bytes, w, h);
  }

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
    const frames = allFrames ? state.frames : [currentFrameData()];
    const durations = allFrames ? state.durations : [state.durations[state.currentFrame]];
    const w = state.width, h = state.height;
    let out = `// Gerado por PixelOLED Studio Web\n`;
    out += `// Display: ${w}x${h}px monocromático (SSD1306) — formato de bits: ${format === "vertical" ? "vertical (páginas nativas SSD1306)" : "horizontal (Adafruit_GFX drawBitmap)"}\n`;
    out += `#pragma once\n#include <Arduino.h>\n\n`;
    out += `#define ${ident.toUpperCase()}_WIDTH  ${w}\n#define ${ident.toUpperCase()}_HEIGHT ${h}\n#define ${ident.toUpperCase()}_FRAME_COUNT ${frames.length}\n\n`;
    frames.forEach((f, i) => {
      const bytes = packFrame(f, w, h, format);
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
    const frames = allFrames ? state.frames : [currentFrameData()];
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
      const bytes = packFrame(f, w, h, "horizontal");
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
    const bytes = packXBM(currentFrameData(), w, h);
    let out = `#define ${ident}_width ${w}\n#define ${ident}_height ${h}\n`;
    out += `static unsigned char ${ident}_bits[] = {\n${bytesToHexArray(bytes)}\n};\n`;
    return out;
  }

  function exportPNG(scale, allFrames) {
    const frames = allFrames ? state.frames : [currentFrameData()];
    const w = state.width, h = state.height;
    const canvas = document.createElement("canvas");
    canvas.width = w * scale * frames.length;
    canvas.height = h * scale;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    frames.forEach((f, i) => {
      const off = document.createElement("canvas");
      off.width = w; off.height = h;
      const octx = off.getContext("2d");
      const img = octx.createImageData(w, h);
      for (let p = 0; p < f.length; p++) {
        const o = p * 4, on = f[p];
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
  // Importação / conversão de imagem
  // ---------------------------------------------------------------------
  const imgQueue = { files: [], index: 0 };

  function startImageImport(fileList) {
    imgQueue.files = Array.from(fileList);
    imgQueue.index = 0;
    if (!imgQueue.files.length) return;
    $("#imageModal").hidden = false;
    loadNextQueuedImage();
  }
  let currentImgEl = null;
  function loadNextQueuedImage() {
    if (imgQueue.index >= imgQueue.files.length) { $("#imageModal").hidden = true; return; }
    const file = imgQueue.files[imgQueue.index];
    $("#imgQueueInfo").textContent = `Imagem ${imgQueue.index + 1} de ${imgQueue.files.length}: ${file.name}`;
    const img = new Image();
    img.onload = () => { currentImgEl = img; updateImagePreview(); };
    img.src = URL.createObjectURL(file);
  }

  function updateImagePreview() {
    if (!currentImgEl) return;
    const srcC = $("#imgPreviewSrc");
    srcC.width = currentImgEl.width; srcC.height = currentImgEl.height;
    srcC.getContext("2d").drawImage(currentImgEl, 0, 0);

    const w = state.width, h = state.height;
    const fitMode = $("#imgFitMode").value;
    const off = document.createElement("canvas");
    off.width = w; off.height = h;
    const octx = off.getContext("2d");
    octx.fillStyle = "#000"; octx.fillRect(0, 0, w, h);

    const iw = currentImgEl.width, ih = currentImgEl.height;
    let dw, dh, dx, dy, sx = 0, sy = 0, sw = iw, sh = ih;
    if (fitMode === "stretch") { dw = w; dh = h; dx = 0; dy = 0; }
    else if (fitMode === "cover") {
      const scale = Math.max(w / iw, h / ih);
      dw = iw * scale; dh = ih * scale; dx = (w - dw) / 2; dy = (h - dh) / 2;
    } else {
      const scale = Math.min(w / iw, h / ih);
      dw = iw * scale; dh = ih * scale; dx = (w - dw) / 2; dy = (h - dh) / 2;
    }
    octx.drawImage(currentImgEl, sx, sy, sw, sh, dx, dy, dw, dh);

    const imgData = octx.getImageData(0, 0, w, h);
    const gray = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) {
      const o = i * 4;
      gray[i] = 0.299 * imgData.data[o] + 0.587 * imgData.data[o + 1] + 0.114 * imgData.data[o + 2];
    }
    const invert = $("#imgInvert").checked;
    const threshold = parseInt($("#imgThreshold").value, 10);
    const dither = $("#imgDither").checked;
    let bits;
    if (dither) bits = floydSteinberg(gray, w, h, threshold);
    else bits = thresholdOnly(gray, w, h, threshold);
    if (invert) for (let i = 0; i < bits.length; i++) bits[i] = bits[i] ? 0 : 1;

    lastImportedBits = bits;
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
  let lastImportedBits = null;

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

  function applyImportedBits(target) {
    if (!lastImportedBits) return;
    pushHistory();
    if (target === "current") {
      state.frames[state.currentFrame] = Uint8Array.from(lastImportedBits);
    } else if (target === "new") {
      state.frames.splice(state.currentFrame + 1, 0, Uint8Array.from(lastImportedBits));
      state.durations.splice(state.currentFrame + 1, 0, 200);
      state.currentFrame++;
    }
    renderFramesList(); render(); updateStatusBar();
    imgQueue.index++;
    loadNextQueuedImage();
  }

  // ---------------------------------------------------------------------
  // Projeto: salvar / abrir (JSON)
  // ---------------------------------------------------------------------
  function saveProjectJSON() {
    const data = {
      type: "pixeloled-studio-project",
      version: 1,
      width: state.width,
      height: state.height,
      durations: state.durations,
      frames: state.frames.map((f) => Array.from(f)),
    };
    downloadBlob(JSON.stringify(data), `${safeIdent("projeto")}.json`, "application/json");
  }
  function loadProjectJSON(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(reader.result);
        if (!data.width || !data.height || !Array.isArray(data.frames)) throw new Error("formato inválido");
        state.width = data.width; state.height = data.height;
        state.frames = data.frames.map((arr) => Uint8Array.from(arr));
        state.durations = data.durations && data.durations.length === state.frames.length ? data.durations.slice() : state.frames.map(() => 200);
        state.currentFrame = 0; state.selection = null; state.floating = null;
        resizeCanvases(); renderFramesList(); render(); updateStatusBar();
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
      const canvas = exportPNG(scale, allFrames);
      lastPngCanvas = canvas;
      $("#exportOutput").value = "(pré-visualização binária — use \"Baixar arquivo\" para salvar o PNG)";
      return;
    }
    lastPngCanvas = null;
    $("#exportOutput").value = text;
  }
  let lastPngCanvas = null;
  function doExportDownload() {
    const fmt = $("#exportFormat").value;
    const name = safeIdent($("#exportName").value || "pixelart");
    if (fmt === "png") {
      if (!lastPngCanvas) generateExport();
      lastPngCanvas.toBlob((blob) => downloadBlob(blob, `${name}.png`));
      return;
    }
    const text = $("#exportOutput").value;
    if (!text) { generateExport(); }
    const ext = fmt === "ino" ? "ino" : fmt === "header" ? "h" : "xbm";
    downloadBlob($("#exportOutput").value, `${name}.${ext}`, "text/plain");
  }
  function doExportCopy() {
    if (!$("#exportOutput").value) generateExport();
    navigator.clipboard?.writeText($("#exportOutput").value).catch(() => {});
  }

  // ---------------------------------------------------------------------
  // Wiring de UI
  // ---------------------------------------------------------------------
  function init() {
    newProject(128, 64, true);
    history.stack = []; history.index = -1; pushHistory();

    $all(".tool-btn").forEach((btn) => btn.addEventListener("click", () => {
      $all(".tool-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.tool = btn.dataset.tool;
      $("#selectionActions").hidden = state.tool !== "select" || !state.selection;
      if (state.tool !== "select" && state.floating) commitFloating();
      render();
    }));

    $("#brushSize").addEventListener("input", (e) => {
      state.brushSize = parseInt(e.target.value, 10);
      $("#brushSizeVal").textContent = state.brushSize + "px";
    });

    $("#colorOn").addEventListener("click", () => setDrawColor(1));
    $("#colorOff").addEventListener("click", () => setDrawColor(0));
    function setDrawColor(v) {
      state.drawValue = v;
      $("#colorOn").classList.toggle("active", v === 1);
      $("#colorOff").classList.toggle("active", v === 0);
    }

    $("#toggleGrid").addEventListener("change", (e) => { state.showGrid = e.target.checked; render(); });
    $("#toggleOnion").addEventListener("change", (e) => { state.onionSkin = e.target.checked; render(); });

    const c = pixelCanvas();
    c.addEventListener("pointerdown", (e) => { c.setPointerCapture(e.pointerId); onPointerDown(e); });
    c.addEventListener("pointermove", onPointerMove);
    c.addEventListener("pointerup", onPointerUp);
    c.addEventListener("contextmenu", (e) => e.preventDefault());
    c.addEventListener("mousedown", (e) => {
      if (e.button === 2 && (state.tool === "pencil" || state.tool === "eraser")) {
        pushHistory();
        const { x, y } = canvasToPixel(e);
        stampBrush(currentFrameData(), x, y, state.brushSize, 0);
        drag = { tool: state.tool, last: { x, y }, val: 0 };
        render();
      }
    });

    $("#zoomSlider").addEventListener("input", (e) => { state.zoom = parseInt(e.target.value, 10); resizeCanvases(); render(); });
    $("#zoomIn").addEventListener("click", () => { state.zoom = Math.min(20, state.zoom + 1); $("#zoomSlider").value = state.zoom; resizeCanvases(); render(); });
    $("#zoomOut").addEventListener("click", () => { state.zoom = Math.max(2, state.zoom - 1); $("#zoomSlider").value = state.zoom; resizeCanvases(); render(); });
    $("#zoomFit").addEventListener("click", () => {
      const wrap = $("#canvasWrap");
      const availW = wrap.clientWidth - 48, availH = wrap.clientHeight - 48;
      const z = Math.max(2, Math.min(20, Math.floor(Math.min(availW / state.width, availH / state.height))));
      state.zoom = z; $("#zoomSlider").value = z; resizeCanvases(); render();
    });

    $("#playToggle").addEventListener("click", togglePlay);

    $("#btnUndo").addEventListener("click", undo);
    $("#btnRedo").addEventListener("click", redo);

    $("#selCopy").addEventListener("click", selCopy);
    $("#selCut").addEventListener("click", selCut);
    $("#selPaste").addEventListener("click", selPaste);
    $("#selDelete").addEventListener("click", selDelete);
    $("#selRotate").addEventListener("click", () => selTransform("rotate"));
    $("#selFlipH").addEventListener("click", () => selTransform("fliph"));
    $("#selFlipV").addEventListener("click", () => selTransform("flipv"));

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

    $("#btnNew").addEventListener("click", () => { if (confirm("Criar novo projeto? Alterações não salvas serão perdidas.")) newProject(state.width, state.height); });
    $("#btnSaveProject").addEventListener("click", saveProjectJSON);
    $("#fileOpenProject").addEventListener("change", (e) => { if (e.target.files[0]) loadProjectJSON(e.target.files[0]); e.target.value = ""; });

    $("#fileImportImage").addEventListener("change", (e) => { if (e.target.files.length) startImageImport(e.target.files); e.target.value = ""; });
    ["imgFitMode", "imgDither", "imgInvert", "imgThreshold"].forEach((id) => {
      $("#" + id).addEventListener("input", () => {
        $("#imgThresholdVal").textContent = $("#imgThreshold").value;
        updateImagePreview();
      });
    });
    $("#imgApplyCurrent").addEventListener("click", () => applyImportedBits("current"));
    $("#imgApplyNewFrame").addEventListener("click", () => applyImportedBits("new"));
    $("#imgSkip").addEventListener("click", () => { imgQueue.index++; loadNextQueuedImage(); });
    $("#imgCancel").addEventListener("click", () => { $("#imageModal").hidden = true; });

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
      pushHistory();
      if (w !== state.width || h !== state.height) { state.width = w; state.height = h; resizeCanvases(); }
      const framesFound = Math.min(nFrames, Math.floor(bytes.length / bytesPerFrame));
      const newFrames = [];
      for (let i = 0; i < framesFound; i++) {
        const slice = bytes.slice(i * bytesPerFrame, (i + 1) * bytesPerFrame);
        newFrames.push(unpackFrame(Uint8Array.from(slice), w, h, format));
      }
      state.frames = newFrames;
      state.durations = newFrames.map(() => 200);
      state.currentFrame = 0;
      $("#carrayInfo").textContent = `Importado(s) ${framesFound} quadro(s) de ${w}x${h}.`;
      renderFramesList(); render(); updateStatusBar();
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
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") { selCopy(); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "x") { selCut(); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") { selPaste(); }
      else if (e.key === "Delete" || e.key === "Backspace") { if (state.selection) { e.preventDefault(); selDelete(); } }
      else if (e.key === "p") setTool("pencil");
      else if (e.key === "e") setTool("eraser");
      else if (e.key === "l") setTool("line");
      else if (e.key === "m") setTool("select");
    });
    function setTool(tool) {
      const btn = document.querySelector(`.tool-btn[data-tool="${tool}"]`);
      if (btn) btn.click();
    }

    window.addEventListener("resize", () => {});
    updateSelectionUI();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
