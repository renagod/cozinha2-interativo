// Cozinha 2 — Visualizador WebGL Street View 360° (3 Pontos Navegáveis)
// - Projeção direta 1-passada (paredes 2048px, teto/piso 1024px com upscale transparente para POT)
// - Anéis discretos projetados no chão nas coordenadas reais (X, Y, Z) do cozinha2.blend
// - Transição suave dolly + crossfade mantendo a direção do olhar
// - Apenas 1 cubemap ativo na VRAM (liberação imediata da textura anterior ao andar)
// - Versionamento de URL (?v=...) contra cache antigo no Safari iOS
// - Limite de zoom calibrado pela densidade real em px/grau (retrato e paisagem)

const MANIFEST_BUST = '20261225-sv1';

const VERT_SRC = `
attribute vec2 aPos;
varying vec2 vNdc;
void main() {
  vNdc = aPos;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FRAG_SRC = `
precision highp float;
varying vec2 vNdc;

uniform samplerCube uCubeA;
uniform samplerCube uCubeB;
uniform float uMix;        // 0 = A, 1 = B
uniform float uDollyAmt;   // intensidade do efeito dolly durante a caminhada
uniform vec3 uDollyDir;    // vetor unitário (wx, wy, wz) na direção do passo
uniform float uYaw;        // radianos
uniform float uPitch;      // radianos
uniform float uTanHalfV;   // tan(vfov / 2)
uniform float uAspect;     // canvas width / height

void main() {
  vec3 r = normalize(vec3(vNdc.x * uTanHalfV * uAspect, vNdc.y * uTanHalfV, 1.0));

  float cp = cos(uPitch);
  float sp = sin(uPitch);
  vec3 rp = vec3(r.x, r.y * cp + r.z * sp, -r.y * sp + r.z * cp);

  float cy = cos(uYaw);
  float sy = sin(uYaw);
  vec3 w = vec3(rp.x * cy + rp.z * sy, rp.y, -rp.x * sy + rp.z * cy);

  if (uMix <= 0.001) {
    gl_FragColor = textureCube(uCubeA, w);
    return;
  }

  // Efeito óptico dolly-in suave no ponto de origem e dolly-out suave no destino
  vec3 wA = normalize(w - uDollyDir * (uDollyAmt * uMix * 0.22));
  vec3 wB = normalize(w + uDollyDir * (uDollyAmt * (1.0 - uMix) * 0.16));
  vec4 colA = textureCube(uCubeA, wA);
  vec4 colB = textureCube(uCubeB, wB);
  gl_FragColor = mix(colA, colB, uMix);
}
`;

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;

const canvas = document.getElementById('glcanvas');
const gl = canvas.getContext('webgl', {
  alpha: false,
  antialias: false,
  depth: false,
  stencil: false,
  powerPreference: 'high-performance',
});

if (!gl) {
  document.getElementById('loaderText').textContent = 'WebGL indisponível neste navegador.';
  throw new Error('WebGL unavailable');
}

const anisoExt =
  gl.getExtension('EXT_texture_filter_anisotropic') ||
  gl.getExtension('MOZ_EXT_texture_filter_anisotropic') ||
  gl.getExtension('WEBKIT_EXT_texture_filter_anisotropic');
const maxAniso = anisoExt ? Math.min(8, gl.getParameter(anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT)) : 1;

const elLoader = document.getElementById('loader');
const elLoaderFill = document.getElementById('loaderFill');
const elLoaderText = document.getElementById('loaderText');
const elNodeTitle = document.getElementById('nodeTitle');
const elViewTitle = document.getElementById('viewTitle');
const elPills = document.getElementById('nodePills');
const elFloorLayer = document.getElementById('floorLayer');
const elHint = document.getElementById('hintPill');
const elStatsPanel = document.getElementById('statsPanel');
const elBtnStats = document.getElementById('btnStats');
const elBtnAuto = document.getElementById('btnAuto');
const elBtnGyro = document.getElementById('btnGyro');

// ---------- Compilação WebGL ----------
function compile(type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}

const prog = gl.createProgram();
gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT_SRC));
gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG_SRC));
gl.linkProgram(prog);
if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
gl.useProgram(prog);

const buf = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, buf);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
const locPos = gl.getAttribLocation(prog, 'aPos');
gl.enableVertexAttribArray(locPos);
gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0);

const U = {
  cubeA: gl.getUniformLocation(prog, 'uCubeA'),
  cubeB: gl.getUniformLocation(prog, 'uCubeB'),
  mix: gl.getUniformLocation(prog, 'uMix'),
  dollyAmt: gl.getUniformLocation(prog, 'uDollyAmt'),
  dollyDir: gl.getUniformLocation(prog, 'uDollyDir'),
  yaw: gl.getUniformLocation(prog, 'uYaw'),
  pitch: gl.getUniformLocation(prog, 'uPitch'),
  tanHalfV: gl.getUniformLocation(prog, 'uTanHalfV'),
  aspect: gl.getUniformLocation(prog, 'uAspect'),
};
gl.uniform1i(U.cubeA, 0);
gl.uniform1i(U.cubeB, 1);

const FACE_SPECS = [
  ['px', gl.TEXTURE_CUBE_MAP_POSITIVE_X],
  ['nx', gl.TEXTURE_CUBE_MAP_NEGATIVE_X],
  ['py', gl.TEXTURE_CUBE_MAP_POSITIVE_Y],
  ['ny', gl.TEXTURE_CUBE_MAP_NEGATIVE_Y],
  ['pz', gl.TEXTURE_CUBE_MAP_POSITIVE_Z],
  ['nz', gl.TEXTURE_CUBE_MAP_NEGATIVE_Z],
];

// ---------- Estado Street View & GPU ----------
let manifest = null;
let nodes = [];
let activeNodeIdx = 0;
let cubeTexA = null;
let cubeTexB = null;
let activeFaceSize = 512;
let vramBytes = 0;
let loadToken = 0;
let transition = null; // { start, dur, dir:[x,y,z], targetNodeIdx }
let floorEls = new Map();

const cam = {
  yaw: 0,
  pitch: -4 * DEG,
  fov: 56 * DEG,
  velYaw: 0,
  velPitch: 0,
  targetFov: 56 * DEG,
  dragging: false,
  lastX: 0,
  lastY: 0,
  pinchDist: 0,
  anim: null,
  autoSpin: false,
  gyro: false,
  interacted: false,
};

const MIN_PITCH = -56 * DEG;
const MAX_PITCH = 52 * DEG;
const MAX_VFOV = 78 * DEG;

function getAspect() {
  return canvas.width / Math.max(1, canvas.height);
}

// Calibrado pela densidade real em px/grau da textura das paredes (sempre >= 1:1 real)
function getTexturePxPerDeg() {
  return Math.max(512, activeFaceSize) / 90.0; // 2048px -> 22.76 px/grau
}

function getMinFov() {
  const aspect = getAspect();
  const pxPerDeg = getTexturePxPerDeg();
  // Permite no máximo 1.15x de oversampling em telas HiDPI (nunca borra)
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const maxOversample = dpr >= 1.5 ? 1.2 : 1.05;

  const minVFovByPx = (canvas.height / (pxPerDeg * maxOversample)) * DEG;
  const minHFovByPx = (canvas.width / (pxPerDeg * maxOversample)) * DEG;
  const minVFovFromH = 2 * Math.atan(Math.tan(Math.min(72 * DEG, minHFovByPx) * 0.5) / Math.max(0.35, aspect));

  const hardFloor = 22 * DEG;
  const minReq = Math.max(hardFloor, minVFovByPx, minVFovFromH);
  return Math.min(MAX_VFOV - 6 * DEG, minReq);
}

function getDefaultFov(baseFovDeg = 56) {
  const aspect = getAspect();
  const base = baseFovDeg * DEG;
  if (aspect >= 1) return Math.max(getMinFov(), Math.min(MAX_VFOV, base));
  return Math.min(MAX_VFOV, Math.max(getMinFov() + 10 * DEG, base * 1.22));
}

function clampFov(f) {
  return Math.max(getMinFov(), Math.min(MAX_VFOV, f));
}

function wrapAngle(a) {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

// Resize helper para manter todas as 6 faces POT com a mesma dimensão (ex: py/ny 1024 -> 2048)
function ensureSquareSize(bitmap, targetSize) {
  if (bitmap.width === targetSize && bitmap.height === targetSize) return bitmap;
  const c = document.createElement('canvas');
  c.width = targetSize;
  c.height = targetSize;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, targetSize, targetSize);
  return c;
}

async function fetchBitmap(url) {
  const resp = await fetch(url, { cache: 'default' });
  if (!resp.ok) throw new Error(`Erro ao carregar ${url} (${resp.status})`);
  const blob = await resp.blob();
  if ('createImageBitmap' in window) return createImageBitmap(blob);
  return new Promise((resolve, reject) => {
    const im = new Image();
    const objUrl = URL.createObjectURL(blob);
    im.onload = () => { URL.revokeObjectURL(objUrl); resolve(im); };
    im.onerror = (err) => { URL.revokeObjectURL(objUrl); reject(err); };
    im.src = objUrl;
  });
}

async function createCubemapTexture(baseDir, version) {
  const qs = version ? `?v=${encodeURIComponent(version)}` : '';
  const bitmaps = await Promise.all(
    FACE_SPECS.map(([name]) => fetchBitmap(`${baseDir}/${name}.webp${qs}`))
  );

  // Maior dimensão entre as 6 faces (ex.: paredes 2048px, teto/piso 1024px)
  const targetSize = Math.max(...bitmaps.map((b) => b.width));
  const isPot = (targetSize & (targetSize - 1)) === 0;

  const tex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, tex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

  FACE_SPECS.forEach(([, target], i) => {
    const src = ensureSquareSize(bitmaps[i], targetSize);
    gl.texImage2D(target, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
  });

  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  if (isPot) {
    gl.generateMipmap(gl.TEXTURE_CUBE_MAP);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    if (anisoExt && maxAniso > 1) {
      gl.texParameterf(gl.TEXTURE_CUBE_MAP, anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, maxAniso);
    }
  } else {
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  }

  bitmaps.forEach((b) => b.close && b.close());
  const bytes = Math.round(6 * targetSize * targetSize * 4 * (isPot ? 1.333 : 1));
  return { tex, size: targetSize, vramBytes: bytes };
}

function replaceActiveTexture(res) {
  if (cubeTexA) gl.deleteTexture(cubeTexA);
  cubeTexA = res.tex;
  activeFaceSize = res.size;
  vramBytes = res.vramBytes;
  cam.targetFov = clampFov(cam.targetFov);
  cam.fov = clampFov(cam.fov);
}

// ---------- Navegação Street View entre os 3 nós ----------
async function walkToNode(targetIdx, { instant = false } = {}) {
  if (targetIdx < 0 || targetIdx >= nodes.length) return;
  if (!instant && targetIdx === activeNodeIdx && !transition) return;

  const myToken = ++loadToken;
  const fromNode = nodes[activeNodeIdx];
  const toNode = nodes[targetIdx];
  const ver = manifest.version || MANIFEST_BUST;

  cam.autoSpin = false;
  elBtnAuto.classList.remove('active');
  cam.velYaw = 0;
  cam.velPitch = 0;

  updatePillsState(targetIdx, true);

  // 1. Carrega primeiro a prévia 512px do destino para resposta imediata
  const fastRes = await createCubemapTexture(toNode.cubeFast, ver);
  if (myToken !== loadToken) {
    gl.deleteTexture(fastRes.tex);
    return;
  }

  if (instant || !cubeTexA) {
    replaceActiveTexture(fastRes);
    activeNodeIdx = targetIdx;
    if (toNode.initialYaw != null) cam.yaw = toNode.initialYaw * DEG;
    if (toNode.initialPitch != null) cam.pitch = toNode.initialPitch * DEG;
    cam.fov = getDefaultFov(toNode.initialFov ?? 56);
    cam.targetFov = cam.fov;
    updateNodeUi();
    rebuildFloorHotspots();
  } else {
    // Direção do passo em coordenadas WebGL cubemap (wx=dx, wy=0, wz=dy)
    const dx = toNode.pos[0] - fromNode.pos[0];
    const dy = toNode.pos[1] - fromNode.pos[1];
    const len = Math.max(0.001, Math.hypot(dx, dy));
    if (cubeTexB) gl.deleteTexture(cubeTexB);
    cubeTexB = fastRes.tex;
    transition = {
      start: performance.now(),
      dur: 540,
      dir: [dx / len, 0.0, dy / len],
      targetNodeIdx: targetIdx,
      targetSize: fastRes.size,
      targetVram: fastRes.vramBytes,
    };
    activeNodeIdx = targetIdx;
    updateNodeUi();
    rebuildFloorHotspots();
  }

  // 2. Upgrade silencioso para HD (2048px paredes, 1024px teto/piso) e libera textura anterior
  const maxCube = gl.getParameter(gl.MAX_CUBE_MAP_TEXTURE_SIZE) || 2048;
  if (toNode.cubeHd && maxCube >= 2048) {
    try {
      const hdRes = await createCubemapTexture(toNode.cubeHd, ver);
      if (myToken !== loadToken) {
        gl.deleteTexture(hdRes.tex);
        return;
      }
      if (transition) {
        // Troca o destino da transição já em curso para o HD
        if (cubeTexB) gl.deleteTexture(cubeTexB);
        cubeTexB = hdRes.tex;
        transition.targetSize = hdRes.size;
        transition.targetVram = hdRes.vramBytes;
      } else {
        replaceActiveTexture(hdRes);
      }
      updatePillsState(activeNodeIdx, false);
    } catch (err) {
      console.warn('Upgrade HD falhou:', err);
      updatePillsState(activeNodeIdx, false);
    }
  } else {
    updatePillsState(activeNodeIdx, false);
  }
}

function updateNodeUi() {
  const n = nodes[activeNodeIdx];
  elNodeTitle.textContent = n.name;
  elViewTitle.textContent = n.subtitle ? `· ${n.subtitle}` : '';
  if (n.hdBytes) {
    document.getElementById('statDisk').textContent = formatSize(n.hdBytes);
  }
  updatePillsState(activeNodeIdx, false);
}

function updatePillsState(idx, loading) {
  elPills.querySelectorAll('.view-btn').forEach((btn, i) => {
    const on = i === idx;
    btn.classList.toggle('active', on);
    btn.classList.toggle('loading', on && loading);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
    if (on) btn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  });
}

function buildNodePills() {
  elPills.innerHTML = '';
  nodes.forEach((n, i) => {
    const btn = document.createElement('button');
    btn.className = 'view-btn';
    btn.type = 'button';
    btn.role = 'tab';
    btn.innerHTML = `<span class="idx">0${i + 1}</span><span>${n.short}</span>`;
    btn.addEventListener('click', () => {
      markInteracted();
      walkToNode(i);
    });
    elPills.appendChild(btn);
  });
}

// ---------- Anéis discretos projetados no chão (Z = 0.02m) ----------
function rebuildFloorHotspots() {
  elFloorLayer.innerHTML = '';
  floorEls.clear();
  const curr = nodes[activeNodeIdx];
  const links = curr.links || nodes.map((n) => n.id).filter((id) => id !== curr.id);

  links.forEach((targetId) => {
    const tIdx = nodes.findIndex((n) => n.id === targetId);
    if (tIdx < 0 || tIdx === activeNodeIdx) return;
    const target = nodes[tIdx];
    const dist = Math.hypot(target.pos[0] - curr.pos[0], target.pos[1] - curr.pos[1]);

    const btn = document.createElement('button');
    btn.className = 'floor-ring hidden-node';
    btn.type = 'button';
    btn.setAttribute('aria-label', `Caminhar para ${target.name} (${dist.toFixed(1)} metros)`);
    btn.innerHTML = `
      <span class="floor-disc">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="18 15 12 9 6 15"></polyline>
        </svg>
      </span>
      <span class="floor-label">${target.short}<span class="dist">${dist.toFixed(1)}m</span></span>
    `;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      markInteracted();
      walkToNode(tIdx);
    });
    elFloorLayer.appendChild(btn);
    floorEls.set(tIdx, { el: btn, target });
  });
}

function updateFloorHotspots() {
  if (!nodes.length || !floorEls.size) return;
  const curr = nodes[activeNodeIdx];
  const cy = Math.cos(cam.yaw);
  const sy = Math.sin(cam.yaw);
  const cp = Math.cos(cam.pitch);
  const sp = Math.sin(cam.pitch);
  const tanHalfV = Math.tan(cam.fov * 0.5);
  const aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
  const cw = canvas.clientWidth;
  const ch = canvas.clientHeight;

  floorEls.forEach(({ el, target }) => {
    // Vetor do olho atual até o ponto no chão (Z = 0.02 m) em coordenadas WebGL cubemap:
    // wx = dx (Leste), wy = 0.02 - curr.z (Cima), wz = dy (Norte)
    const wx = target.pos[0] - curr.pos[0];
    const wy = 0.02 - curr.pos[2];
    const wz = target.pos[1] - curr.pos[1];

    // Inversa da rotação de yaw do shader:
    // rp.x =  wx*cy - wz*sy
    // rp.y =  wy
    // rp.z =  wx*sy + wz*cy
    const rpx = wx * cy - wz * sy;
    const rpy = wy;
    const rpz = wx * sy + wz * cy;

    // Inversa da rotação de pitch do shader:
    // r.x = rpx
    // r.y = rpy*cp - rpz*sp
    // r.z = rpy*sp + rpz*cp
    const rx = rpx;
    const ry = rpy * cp - rpz * sp;
    const rz = rpy * sp + rpz * cp;

    if (rz <= 0.25) {
      el.classList.add('hidden-node');
      return;
    }

    const ndcX = (rx / rz) / (tanHalfV * aspect);
    const ndcY = (ry / rz) / tanHalfV;

    if (Math.abs(ndcX) > 1.08 || Math.abs(ndcY) > 1.08) {
      el.classList.add('hidden-node');
      return;
    }

    const sx = (ndcX * 0.5 + 0.5) * cw;
    const syScreen = (0.5 - ndcY * 0.5) * ch;
    const dist = Math.hypot(wx, wz);
    const scale = Math.max(0.72, Math.min(1.15, 1.85 / Math.max(1.0, dist)));

    el.classList.remove('hidden-node');
    el.style.transform = `translate(${sx.toFixed(1)}px, ${syScreen.toFixed(1)}px) translate(-50%, -50%) scale(${scale.toFixed(3)})`;
  });
}

function markInteracted() {
  if (!cam.interacted) {
    cam.interacted = true;
    elHint.classList.add('fade');
  }
}

// ---------- Controles (Arraste 360° + Inércia + Pinça + Teclado + Giroscópio) ----------
const activePointers = new Map();

canvas.addEventListener('pointerdown', (e) => {
  markInteracted();
  cam.anim = null;
  cam.autoSpin = false;
  elBtnAuto.classList.remove('active');
  activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  canvas.setPointerCapture(e.pointerId);
  if (activePointers.size === 1) {
    cam.dragging = true;
    cam.lastX = e.clientX;
    cam.lastY = e.clientY;
    cam.velYaw = 0;
    cam.velPitch = 0;
  } else if (activePointers.size === 2) {
    const pts = [...activePointers.values()];
    cam.pinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
  }
});

canvas.addEventListener('pointermove', (e) => {
  if (!activePointers.has(e.pointerId)) return;
  activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (activePointers.size === 2) {
    const pts = [...activePointers.values()];
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    if (cam.pinchDist > 0) {
      const ratio = cam.pinchDist / Math.max(10, dist);
      cam.targetFov = clampFov(cam.targetFov * ratio);
    }
    cam.pinchDist = dist;
    return;
  }

  if (!cam.dragging) return;
  const dx = e.clientX - cam.lastX;
  const dy = e.clientY - cam.lastY;
  cam.lastX = e.clientX;
  cam.lastY = e.clientY;

  const scale = (cam.fov / Math.max(300, canvas.clientHeight)) * 1.15;
  const dYaw = -dx * scale;
  const dPitch = dy * scale;

  cam.yaw = wrapAngle(cam.yaw + dYaw);
  cam.pitch = Math.max(MIN_PITCH, Math.min(MAX_PITCH, cam.pitch + dPitch));
  cam.velYaw = dYaw * 14;
  cam.velPitch = dPitch * 14;
});

function endPointer(e) {
  activePointers.delete(e.pointerId);
  if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
  if (activePointers.size < 2) cam.pinchDist = 0;
  if (activePointers.size === 0) cam.dragging = false;
  if (activePointers.size === 1) {
    const p = [...activePointers.values()][0];
    cam.lastX = p.x;
    cam.lastY = p.y;
  }
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  markInteracted();
  const delta = Math.sign(e.deltaY) * 4.2 * DEG;
  cam.targetFov = clampFov(cam.targetFov + delta);
}, { passive: false });

canvas.addEventListener('dblclick', () => {
  markInteracted();
  const defFov = getDefaultFov(nodes[activeNodeIdx]?.initialFov ?? 56);
  const zoomFov = getMinFov();
  const mid = (defFov + zoomFov) * 0.5;
  cam.targetFov = cam.targetFov < mid ? defFov : zoomFov;
});

document.getElementById('btnPrev').addEventListener('click', () => {
  markInteracted();
  walkToNode((activeNodeIdx - 1 + nodes.length) % nodes.length);
});
document.getElementById('btnNext').addEventListener('click', () => {
  markInteracted();
  walkToNode((activeNodeIdx + 1) % nodes.length);
});

elBtnAuto.addEventListener('click', () => {
  markInteracted();
  cam.autoSpin = !cam.autoSpin;
  elBtnAuto.classList.toggle('active', cam.autoSpin);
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
  const hidden = elStatsPanel.classList.toggle('hidden');
  elBtnStats.classList.toggle('active', !hidden);
  elBtnStats.setAttribute('aria-expanded', String(!hidden));
}
elBtnStats.addEventListener('click', toggleStats);
document.getElementById('btnStatsClose').addEventListener('click', toggleStats);

window.addEventListener('keydown', (e) => {
  if (e.key >= '1' && e.key <= '9') {
    const idx = Number(e.key) - 1;
    if (idx < nodes.length) { markInteracted(); walkToNode(idx); }
  } else if (e.key === 'ArrowRight') {
    markInteracted(); walkToNode((activeNodeIdx + 1) % nodes.length);
  } else if (e.key === 'ArrowLeft') {
    markInteracted(); walkToNode((activeNodeIdx - 1 + nodes.length) % nodes.length);
  } else if (e.key === ' ') {
    e.preventDefault();
    markInteracted();
    cam.autoSpin = !cam.autoSpin;
    elBtnAuto.classList.toggle('active', cam.autoSpin);
  } else if (e.key === 'f' || e.key === 'F') {
    toggleFullscreen();
  } else if (e.key === 'i' || e.key === 'I') {
    toggleStats();
  }
});

if ('DeviceOrientationEvent' in window && /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)) {
  elBtnGyro.classList.remove('hidden');
  let baseAlpha = null;
  elBtnGyro.addEventListener('click', async () => {
    if (typeof DeviceOrientationEvent.requestPermission === 'function') {
      try {
        if ((await DeviceOrientationEvent.requestPermission()) !== 'granted') return;
      } catch { return; }
    }
    cam.gyro = !cam.gyro;
    baseAlpha = null;
    elBtnGyro.classList.toggle('active', cam.gyro);
  });
  window.addEventListener('deviceorientation', (e) => {
    if (!cam.gyro || e.alpha == null || e.beta == null) return;
    if (baseAlpha === null) baseAlpha = e.alpha;
    cam.yaw = wrapAngle(-(e.alpha - baseAlpha) * DEG);
    cam.pitch = Math.max(MIN_PITCH, Math.min(MAX_PITCH, (e.beta - 75) * DEG));
  });
}

// ---------- Resize & Render Loop ----------
function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.floor(canvas.clientWidth * dpr);
  const h = Math.floor(canvas.clientHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
    gl.viewport(0, 0, w, h);
    cam.targetFov = clampFov(cam.targetFov);
    cam.fov = clampFov(cam.fov);
  }
}
window.addEventListener('resize', resize);
resize();

let lastNow = performance.now();
let fpsFrames = 0;
let fpsLast = performance.now();

function formatSize(bytes) {
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(2)} MB` : `${Math.round(bytes / 1024)} KB`;
}

function updateStats(now) {
  fpsFrames++;
  if (now - fpsLast >= 500) {
    const fps = Math.round((fpsFrames * 1000) / Math.max(1, now - fpsLast));
    document.getElementById('statFps').textContent = `${fps} fps`;
    document.getElementById('statVram').textContent = `${formatSize(vramBytes)} (6×${activeFaceSize}²)`;
    const pxDeg = getTexturePxPerDeg().toFixed(1);
    document.getElementById('statDensity').textContent = `${pxDeg} px/°`;
    const yawDeg = Math.round(cam.yaw * RAD);
    const fovDeg = Math.round(cam.fov * RAD);
    document.getElementById('statCam').textContent = `${yawDeg}° · FOV ${fovDeg}°`;
    fpsFrames = 0;
    fpsLast = now;
  }
}

function render(now) {
  requestAnimationFrame(render);
  const dt = Math.min(0.05, (now - lastNow) / 1000);
  lastNow = now;
  updateStats(now);

  if (!cubeTexA) return;

  if (!cam.dragging) {
    if (Math.abs(cam.velYaw) > 0.001 || Math.abs(cam.velPitch) > 0.001) {
      cam.yaw = wrapAngle(cam.yaw + cam.velYaw * dt);
      cam.pitch = Math.max(MIN_PITCH, Math.min(MAX_PITCH, cam.pitch + cam.velPitch * dt));
      const damp = Math.exp(-5.5 * dt);
      cam.velYaw *= damp;
      cam.velPitch *= damp;
    } else if (cam.autoSpin) {
      cam.yaw = wrapAngle(cam.yaw + 0.14 * dt);
    }
  }
  cam.fov += (cam.targetFov - cam.fov) * (1 - Math.exp(-10 * dt));

  let mixVal = 0.0;
  let dollyAmt = 0.0;
  let dollyDir = [0, 0, 1];

  if (transition) {
    const t = Math.min(1, (now - transition.start) / transition.dur);
    mixVal = easeInOutCubic(t);
    dollyAmt = 1.0;
    dollyDir = transition.dir;
    if (t >= 1) {
      // Conclui transição e libera imediatamente o cubemap anterior da GPU
      if (cubeTexA) gl.deleteTexture(cubeTexA);
      cubeTexA = cubeTexB;
      cubeTexB = null;
      activeFaceSize = transition.targetSize;
      vramBytes = transition.targetVram;
      transition = null;
      mixVal = 0.0;
      dollyAmt = 0.0;
      cam.targetFov = clampFov(cam.targetFov);
      cam.fov = clampFov(cam.fov);
    }
  }

  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, cubeTexA);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, cubeTexB || cubeTexA);

  gl.uniform1f(U.mix, mixVal);
  gl.uniform1f(U.dollyAmt, dollyAmt);
  gl.uniform3fv(U.dollyDir, dollyDir);
  gl.uniform1f(U.yaw, cam.yaw);
  gl.uniform1f(U.pitch, cam.pitch);
  gl.uniform1f(U.tanHalfV, Math.tan(cam.fov * 0.5));
  gl.uniform1f(U.aspect, canvas.width / Math.max(1, canvas.height));
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

  updateFloorHotspots();
}

// ---------- Inicialização ----------
async function init() {
  try {
    manifest = await (await fetch(`manifest.json?v=${MANIFEST_BUST}`, { cache: 'no-cache' })).json();
    nodes = manifest.nodes || [];
    if (!nodes.length) throw new Error('Nenhum ponto Street View configurado no manifest.json');

    buildNodePills();
    elLoaderFill.style.width = '45%';
    elLoaderText.textContent = 'Abrindo ponto inicial…';

    const startIdx = manifest.initialNode ?? 0;
    await walkToNode(startIdx, { instant: true });

    elLoaderFill.style.width = '100%';
    requestAnimationFrame(render);
    setTimeout(() => elLoader.classList.add('done'), 160);
  } catch (err) {
    elLoaderText.textContent = `Erro: ${err.message}`;
    console.error(err);
  }
}

init();
