// Cozinha 2 — Visualizador WebGL nativo com paralaxe 3D por mapa de profundidade (POM)
// Zero dependências externas (~12 KB). Mantém no máximo 2 vistas na VRAM simultaneamente.

const VERT_SRC = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  vUv.y = 1.0 - vUv.y;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FRAG_SRC = `
precision highp float;
varying vec2 vUv;

uniform sampler2D uColorA;
uniform sampler2D uDepthA;
uniform sampler2D uColorB;
uniform sampler2D uDepthB;

uniform vec2 uParallax;      // [-1..1] deslocamento suave do observador
uniform vec2 uPan;           // pan quando com zoom
uniform float uZoom;         // 1.0 .. 2.0
uniform float uImgAspect;    // 16/9
uniform float uViewAspect;   // canvas width / height
uniform float uStrengthA;    // intensidade da paralaxe da vista A
uniform float uStrengthB;    // intensidade da paralaxe da vista B
uniform float uBlend;        // 0 = A, 1 = B
uniform vec2 uTransDir;      // direção espacial da transição

// Ajusta UV para cobrir a viewport (object-fit: cover) + overscan de segurança
vec2 coverUv(vec2 uv, float zoom, vec2 pan) {
  vec2 c = uv - 0.5;
  if (uViewAspect > uImgAspect) {
    c.y *= (uImgAspect / uViewAspect);
  } else {
    c.x *= (uViewAspect / uImgAspect);
  }
  // Overscan de 4% para evitar bordas durante paralaxe
  float scale = 1.0 / (zoom * 1.045);
  return clamp(c * scale + 0.5 + pan, 0.001, 0.999);
}

// Parallax Occlusion Mapping (8 passos + refinamento binário de 3 passos)
// depth = 1.0 (objeto próximo) -> desloca mais; depth = 0.0 (fundo) -> quase fixo
vec4 sampleDepthParallax(sampler2D colTex, sampler2D depTex, vec2 baseUv, vec2 shift) {
  const int STEPS = 8;
  float layerStep = 1.0 / float(STEPS);
  float currLayer = 1.0;
  vec2 deltaUv = shift / float(STEPS);

  // Começa deslocado para a frente (layer = 1.0) e caminha em direção ao fundo (0.0)
  vec2 currUv = baseUv - shift * 0.5;
  float sampledDepth = texture2D(depTex, clamp(currUv, 0.002, 0.998)).r;

  for (int i = 0; i < STEPS; i++) {
    if (currLayer <= sampledDepth) break;
    currUv += deltaUv;
    currLayer -= layerStep;
    sampledDepth = texture2D(depTex, clamp(currUv, 0.002, 0.998)).r;
  }

  // Refinamento binário entre o passo atual e o anterior para bordas limpas
  vec2 prevUv = currUv - deltaUv;
  float prevLayer = currLayer + layerStep;
  vec2 midUv = currUv;
  for (int j = 0; j < 3; j++) {
    midUv = mix(prevUv, currUv, 0.5);
    float midLayer = mix(prevLayer, currLayer, 0.5);
    float d = texture2D(depTex, clamp(midUv, 0.002, 0.998)).r;
    if (midLayer <= d) {
      currUv = midUv;
      currLayer = midLayer;
    } else {
      prevUv = midUv;
      prevLayer = midLayer;
    }
  }

  vec2 finalUv = clamp(mix(prevUv, currUv, 0.5), 0.001, 0.999);
  return texture2D(colTex, finalUv);
}

void main() {
  // Efeito dolly/warp suave durante a transição entre vistas
  float t = uBlend;
  float smoothT = t * t * (3.0 - 2.0 * t);

  vec2 uvBaseA = coverUv(vUv, uZoom + smoothT * 0.06, uPan);
  vec2 shiftA = uParallax * uStrengthA + uTransDir * (smoothT * 0.042);
  vec4 colA = sampleDepthParallax(uColorA, uDepthA, uvBaseA, shiftA);

  if (t <= 0.001) {
    gl_FragColor = colA;
    return;
  }

  float invT = 1.0 - smoothT;
  vec2 uvBaseB = coverUv(vUv, uZoom + invT * 0.05, uPan);
  vec2 shiftB = uParallax * uStrengthB - uTransDir * (invT * 0.038);
  vec4 colB = sampleDepthParallax(uColorB, uDepthB, uvBaseB, shiftB);

  gl_FragColor = mix(colA, colB, smoothT);
}
`;

// ---------- Estado global ----------
const canvas = document.getElementById('glcanvas');
const gl = canvas.getContext('webgl', {
  alpha: false,
  antialias: false,
  depth: false,
  stencil: false,
  powerPreference: 'high-performance',
});

if (!gl) {
  document.getElementById('loaderText').textContent = 'Seu navegador não suporta WebGL.';
  throw new Error('WebGL unavailable');
}

const elLoader = document.getElementById('loader');
const elLoaderFill = document.getElementById('loaderFill');
const elLoaderText = document.getElementById('loaderText');
const elViewTitle = document.getElementById('viewTitle');
const elPills = document.getElementById('viewPills');
const elHint = document.getElementById('hintPill');
const elZoomReset = document.getElementById('btnZoomReset');
const elZoomLabel = document.getElementById('zoomLabel');
const elStatsPanel = document.getElementById('statsPanel');
const elBtnStats = document.getElementById('btnStats');
const elBtnGyro = document.getElementById('btnGyro');

let manifest = null;
let views = [];
let currentIdx = 0;
let nextIdx = -1;
let transitionT = 0;
let transitionDir = [0, 0];
let transitionStart = 0;
const TRANSITION_MS = 760;

// Cache de Blobs/Bitmaps (mantidos leves na RAM; GPU só guarda vistas ativas)
const decodedCache = new Map(); // idx -> { colorImg, depthImg, colorW, colorH, depthW, depthH }
const gpuSlots = {
  A: { idx: -1, colorTex: null, depthTex: null, vramBytes: 0 },
  B: { idx: -1, colorTex: null, depthTex: null, vramBytes: 0 },
};

// Câmera / paralaxe amortecida
const state = {
  targetX: 0,
  targetY: 0,
  currX: 0,
  currY: 0,
  targetZoom: 1.0,
  zoom: 1.0,
  targetPanX: 0,
  targetPanY: 0,
  panX: 0,
  panY: 0,
  dragging: false,
  lastPtrX: 0,
  lastPtrY: 0,
  interacted: false,
  gyroEnabled: false,
  idleTime: 0,
};

// ---------- Compilação WebGL ----------
function compileShader(type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(s));
  }
  return s;
}

const prog = gl.createProgram();
gl.attachShader(prog, compileShader(gl.VERTEX_SHADER, VERT_SRC));
gl.attachShader(prog, compileShader(gl.FRAGMENT_SHADER, FRAG_SRC));
gl.linkProgram(prog);
if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
  throw new Error(gl.getProgramInfoLog(prog));
}
gl.useProgram(prog);

const quadBuf = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
const locPos = gl.getAttribLocation(prog, 'aPos');
gl.enableVertexAttribArray(locPos);
gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0);

const U = {
  colorA: gl.getUniformLocation(prog, 'uColorA'),
  depthA: gl.getUniformLocation(prog, 'uDepthA'),
  colorB: gl.getUniformLocation(prog, 'uColorB'),
  depthB: gl.getUniformLocation(prog, 'uDepthB'),
  parallax: gl.getUniformLocation(prog, 'uParallax'),
  pan: gl.getUniformLocation(prog, 'uPan'),
  zoom: gl.getUniformLocation(prog, 'uZoom'),
  imgAspect: gl.getUniformLocation(prog, 'uImgAspect'),
  viewAspect: gl.getUniformLocation(prog, 'uViewAspect'),
  strengthA: gl.getUniformLocation(prog, 'uStrengthA'),
  strengthB: gl.getUniformLocation(prog, 'uStrengthB'),
  blend: gl.getUniformLocation(prog, 'uBlend'),
  transDir: gl.getUniformLocation(prog, 'uTransDir'),
};

gl.uniform1i(U.colorA, 0);
gl.uniform1i(U.depthA, 1);
gl.uniform1i(U.colorB, 2);
gl.uniform1i(U.depthB, 3);

function createTextureFromImage(img, isDepth = false) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  const fmt = isDepth ? gl.LUMINANCE : gl.RGBA;
  gl.texImage2D(gl.TEXTURE_2D, 0, fmt, fmt, gl.UNSIGNED_BYTE, img);
  return tex;
}

function releaseSlot(slot) {
  if (slot.colorTex) { gl.deleteTexture(slot.colorTex); slot.colorTex = null; }
  if (slot.depthTex) { gl.deleteTexture(slot.depthTex); slot.depthTex = null; }
  slot.idx = -1;
  slot.vramBytes = 0;
}

function mountSlot(slot, idx, entry) {
  if (slot.idx === idx && slot.colorTex && slot.depthTex) return;
  releaseSlot(slot);
  slot.colorTex = createTextureFromImage(entry.colorImg, false);
  slot.depthTex = createTextureFromImage(entry.depthImg, true);
  slot.idx = idx;
  // RGBA8 = 4 bytes/px; LUMINANCE8 = 1 byte/px
  slot.vramBytes = entry.colorW * entry.colorH * 4 + entry.depthW * entry.depthH;
}

// ---------- Carregamento assíncrono de imagens ----------
async function fetchBitmap(url) {
  if (window.__INLINE_ASSETS__ && window.__INLINE_ASSETS__[url]) {
    url = window.__INLINE_ASSETS__[url];
  }
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Falha ao carregar ${url}`);
  const blob = await resp.blob();
  if ('createImageBitmap' in window) {
    return createImageBitmap(blob);
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = URL.createObjectURL(blob);
  });
}

async function ensureViewLoaded(idx) {
  if (decodedCache.has(idx)) return decodedCache.get(idx);
  const v = views[idx];
  const [colorImg, depthImg] = await Promise.all([
    fetchBitmap(v.color),
    fetchBitmap(v.depth),
  ]);
  const entry = {
    colorImg,
    depthImg,
    colorW: colorImg.width,
    colorH: colorImg.height,
    depthW: depthImg.width,
    depthH: depthImg.height,
  };
  decodedCache.set(idx, entry);
  return entry;
}

// ---------- Navegação entre vistas ----------
function computeTransitionDirection(fromIdx, toIdx) {
  const a = views[fromIdx];
  const b = views[toIdx];
  if (!a?.pos || !b?.pos) return [toIdx > fromIdx ? 0.6 : -0.6, 0.15];
  const dx = b.pos[0] - a.pos[0];
  const dy = b.pos[1] - a.pos[1];
  const len = Math.hypot(dx, dy) || 1;
  return [Math.max(-1, Math.min(1, dx / len)), Math.max(-0.5, Math.min(0.5, dy / len * 0.4))];
}

async function goToView(idx, instant = false) {
  if (idx < 0 || idx >= views.length) return;
  if (idx === currentIdx && nextIdx === -1 && !instant) return;

  const entry = await ensureViewLoaded(idx);

  if (instant || gpuSlots.A.idx === -1) {
    mountSlot(gpuSlots.A, idx, entry);
    releaseSlot(gpuSlots.B);
    currentIdx = idx;
    nextIdx = -1;
    transitionT = 0;
  } else {
    // Se já havia uma transição em andamento, conclui a anterior no slot A
    if (nextIdx !== -1 && gpuSlots.B.idx !== -1) {
      const prevEntry = decodedCache.get(nextIdx);
      if (prevEntry) mountSlot(gpuSlots.A, nextIdx, prevEntry);
      currentIdx = nextIdx;
    }
    mountSlot(gpuSlots.B, idx, entry);
    nextIdx = idx;
    transitionDir = computeTransitionDirection(currentIdx, idx);
    transitionT = 0;
    transitionStart = performance.now();
  }

  // Reseta zoom suavemente ao trocar de vista
  state.targetZoom = 1.0;
  state.targetPanX = 0;
  state.targetPanY = 0;
  updateUiActive(idx);
}

function updateUiActive(idx) {
  const v = views[idx];
  elViewTitle.textContent = v.title;
  elPills.querySelectorAll('.view-btn').forEach((btn, i) => {
    const active = i === idx;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    if (active) btn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  });
}

function buildPills() {
  elPills.innerHTML = '';
  views.forEach((v, i) => {
    const btn = document.createElement('button');
    btn.className = 'view-btn';
    btn.type = 'button';
    btn.role = 'tab';
    btn.innerHTML = `<span class="idx">0${i + 1}</span><span>${v.short}</span>`;
    btn.addEventListener('click', () => {
      markInteracted();
      goToView(i);
    });
    elPills.appendChild(btn);
  });
}

function markInteracted() {
  if (!state.interacted) {
    state.interacted = true;
    elHint.classList.add('fade');
  }
}

// ---------- Eventos de entrada (Mouse, Touch, Teclado, Giroscópio) ----------
function clampPan() {
  const maxPan = Math.max(0, (state.targetZoom - 1) * 0.38);
  state.targetPanX = Math.max(-maxPan, Math.min(maxPan, state.targetPanX));
  state.targetPanY = Math.max(-maxPan, Math.min(maxPan, state.targetPanY));
}

canvas.addEventListener('pointermove', (e) => {
  const rect = canvas.getBoundingClientRect();
  if (state.dragging) {
    const dx = (e.clientX - state.lastPtrX) / rect.width;
    const dy = (e.clientY - state.lastPtrY) / rect.height;
    state.lastPtrX = e.clientX;
    state.lastPtrY = e.clientY;
    if (state.targetZoom > 1.03) {
      state.targetPanX -= dx * 0.9;
      state.targetPanY -= dy * 0.9;
      clampPan();
    } else {
      state.targetX = Math.max(-1, Math.min(1, state.targetX + dx * 2.4));
      state.targetY = Math.max(-1, Math.min(1, state.targetY + dy * 2.4));
    }
    return;
  }
  if (e.pointerType === 'mouse' && !state.gyroEnabled) {
    const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const ny = ((e.clientY - rect.top) / rect.height) * 2 - 1;
    state.targetX = Math.max(-1, Math.min(1, nx));
    state.targetY = Math.max(-1, Math.min(1, ny));
    state.idleTime = 0;
  }
});

canvas.addEventListener('pointerdown', (e) => {
  markInteracted();
  state.dragging = true;
  state.lastPtrX = e.clientX;
  state.lastPtrY = e.clientY;
  canvas.setPointerCapture(e.pointerId);
});

canvas.addEventListener('pointerup', (e) => {
  state.dragging = false;
  if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
});
canvas.addEventListener('pointercancel', () => { state.dragging = false; });

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  markInteracted();
  const delta = -Math.sign(e.deltaY) * 0.14;
  state.targetZoom = Math.max(1.0, Math.min(2.1, state.targetZoom + delta));
  clampPan();
  updateZoomUi();
}, { passive: false });

canvas.addEventListener('dblclick', () => {
  markInteracted();
  state.targetZoom = state.targetZoom > 1.15 ? 1.0 : 1.55;
  state.targetPanX = 0;
  state.targetPanY = 0;
  updateZoomUi();
});

function updateZoomUi() {
  const zoomed = state.targetZoom > 1.03;
  elZoomReset.classList.toggle('hidden', !zoomed);
  elZoomLabel.textContent = `${state.targetZoom.toFixed(1)}×`;
}

elZoomReset.addEventListener('click', () => {
  state.targetZoom = 1.0;
  state.targetPanX = 0;
  state.targetPanY = 0;
  updateZoomUi();
});

document.getElementById('btnPrev').addEventListener('click', () => {
  markInteracted();
  goToView((currentIdx - 1 + views.length) % views.length);
});
document.getElementById('btnNext').addEventListener('click', () => {
  markInteracted();
  goToView((currentIdx + 1) % views.length);
});

document.getElementById('btnFull').addEventListener('click', toggleFullscreen);
function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
}

function toggleStats() {
  const open = elStatsPanel.classList.toggle('hidden');
  elBtnStats.classList.toggle('active', !open);
  elBtnStats.setAttribute('aria-expanded', String(!open));
}
elBtnStats.addEventListener('click', toggleStats);
document.getElementById('btnStatsClose').addEventListener('click', toggleStats);

window.addEventListener('keydown', (e) => {
  if (e.key >= '1' && e.key <= '9') {
    const idx = Number(e.key) - 1;
    if (idx < views.length) { markInteracted(); goToView(idx); }
  } else if (e.key === 'ArrowRight') {
    markInteracted(); goToView((currentIdx + 1) % views.length);
  } else if (e.key === 'ArrowLeft') {
    markInteracted(); goToView((currentIdx - 1 + views.length) % views.length);
  } else if (e.key === 'f' || e.key === 'F') {
    toggleFullscreen();
  } else if (e.key === 'i' || e.key === 'I') {
    toggleStats();
  } else if (e.key === '0') {
    state.targetZoom = 1.0; state.targetPanX = 0; state.targetPanY = 0; updateZoomUi();
  }
});

// Suporte opcional a giroscópio em celulares
if ('DeviceOrientationEvent' in window && /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)) {
  elBtnGyro.classList.remove('hidden');
  elBtnGyro.addEventListener('click', async () => {
    if (typeof DeviceOrientationEvent.requestPermission === 'function') {
      try {
        const res = await DeviceOrientationEvent.requestPermission();
        if (res !== 'granted') return;
      } catch { return; }
    }
    state.gyroEnabled = !state.gyroEnabled;
    elBtnGyro.classList.toggle('active', state.gyroEnabled);
  });
  window.addEventListener('deviceorientation', (e) => {
    if (!state.gyroEnabled || e.gamma == null || e.beta == null) return;
    state.targetX = Math.max(-1, Math.min(1, e.gamma / 28));
    state.targetY = Math.max(-1, Math.min(1, (e.beta - 45) / 28));
  });
}

// ---------- Resize & Render Loop ----------
let dpr = Math.min(window.devicePixelRatio || 1, 2);
function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.floor(canvas.clientWidth * dpr);
  const h = Math.floor(canvas.clientHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
    gl.viewport(0, 0, w, h);
  }
}
window.addEventListener('resize', resize);
resize();

let lastFrame = performance.now();
let fpsAcc = 0;
let fpsFrames = 0;
let fpsLastReport = performance.now();

function formatMB(bytes) {
  return bytes >= 1048576
    ? `${(bytes / 1048576).toFixed(2)} MB`
    : `${Math.round(bytes / 1024)} KB`;
}

function updateTelemetry(now) {
  fpsFrames++;
  fpsAcc += now - lastFrame;
  if (now - fpsLastReport >= 500) {
    const fps = Math.round((fpsFrames * 1000) / Math.max(1, now - fpsLastReport));
    document.getElementById('statFps').textContent = `${fps} fps`;
    const vram = gpuSlots.A.vramBytes + gpuSlots.B.vramBytes;
    document.getElementById('statVram').textContent = formatMB(vram);
    if (performance.memory) {
      document.getElementById('statHeap').textContent = formatMB(performance.memory.usedJSHeapSize);
    } else {
      document.getElementById('statHeap').textContent = 'n/d (Safari/FF)';
    }
    document.getElementById('statRes').textContent = `${canvas.width}×${canvas.height}`;
    fpsFrames = 0;
    fpsAcc = 0;
    fpsLastReport = now;
  }
}

function render(now) {
  requestAnimationFrame(render);
  const dt = Math.min(0.05, (now - lastFrame) / 1000);
  updateTelemetry(now);
  lastFrame = now;

  if (!gpuSlots.A.colorTex) return;

  // Movimento respiratório muito sutil quando o mouse está parado
  state.idleTime += dt;
  let tx = state.targetX;
  let ty = state.targetY;
  if (!state.dragging && !state.gyroEnabled && state.idleTime > 2.2) {
    const phase = (state.idleTime - 2.2) * 0.45;
    tx += Math.sin(phase) * 0.14;
    ty += Math.cos(phase * 0.7) * 0.08;
  }

  // Amortecimento exponencial independente de FPS
  const smooth = 1 - Math.exp(-7.5 * dt);
  state.currX += (tx - state.currX) * smooth;
  state.currY += (ty - state.currY) * smooth;
  state.zoom += (state.targetZoom - state.zoom) * smooth;
  state.panX += (state.targetPanX - state.panX) * smooth;
  state.panY += (state.targetPanY - state.panY) * smooth;

  // Avança transição se ativa
  if (nextIdx !== -1) {
    transitionT = Math.min(1, (now - transitionStart) / TRANSITION_MS);
    if (transitionT >= 1) {
      // Promove B para A e libera slot B para economizar 50% de VRAM
      const finishedIdx = nextIdx;
      const prevA = { colorTex: gpuSlots.A.colorTex, depthTex: gpuSlots.A.depthTex };
      gpuSlots.A.idx = gpuSlots.B.idx;
      gpuSlots.A.colorTex = gpuSlots.B.colorTex;
      gpuSlots.A.depthTex = gpuSlots.B.depthTex;
      gpuSlots.A.vramBytes = gpuSlots.B.vramBytes;
      gpuSlots.B.idx = -1;
      gpuSlots.B.colorTex = null;
      gpuSlots.B.depthTex = null;
      gpuSlots.B.vramBytes = 0;
      if (prevA.colorTex) gl.deleteTexture(prevA.colorTex);
      if (prevA.depthTex) gl.deleteTexture(prevA.depthTex);
      currentIdx = finishedIdx;
      nextIdx = -1;
      transitionT = 0;
    }
  }

  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, gpuSlots.A.colorTex);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, gpuSlots.A.depthTex);

  const bColor = gpuSlots.B.colorTex || gpuSlots.A.colorTex;
  const bDepth = gpuSlots.B.depthTex || gpuSlots.A.depthTex;
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, bColor);
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D, bDepth);

  const vA = views[currentIdx];
  const vB = views[nextIdx !== -1 ? nextIdx : currentIdx];

  gl.uniform2f(U.parallax, state.currX, state.currY);
  gl.uniform2f(U.pan, state.panX, state.panY);
  gl.uniform1f(U.zoom, state.zoom);
  gl.uniform1f(U.imgAspect, manifest.aspect || 16 / 9);
  gl.uniform1f(U.viewAspect, canvas.width / Math.max(1, canvas.height));
  gl.uniform1f(U.strengthA, vA?.parallax ?? 0.026);
  gl.uniform1f(U.strengthB, vB?.parallax ?? 0.026);
  gl.uniform1f(U.blend, transitionT);
  gl.uniform2f(U.transDir, transitionDir[0], transitionDir[1]);

  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}

// ---------- Inicialização ----------
async function init() {
  try {
    if (window.__INLINE_MANIFEST__) {
      manifest = window.__INLINE_MANIFEST__;
    } else {
      const r = await fetch('manifest.json');
      manifest = await r.json();
    }
    views = manifest.views;
    buildPills();

    if (manifest.totalAssetBytes) {
      document.getElementById('statDisk').textContent = formatMB(manifest.totalAssetBytes);
    }

    elLoaderFill.style.width = '45%';
    elLoaderText.textContent = 'Carregando vista 1…';
    await goToView(0, true);

    elLoaderFill.style.width = '100%';
    requestAnimationFrame(render);
    setTimeout(() => elLoader.classList.add('done'), 180);

    // Pré-carrega as demais vistas em segundo plano sem travar a GPU
    for (let i = 1; i < views.length; i++) {
      ensureViewLoaded(i).catch(() => {});
    }
  } catch (err) {
    elLoaderText.textContent = `Erro: ${err.message}`;
    console.error(err);
  }
}

init();
