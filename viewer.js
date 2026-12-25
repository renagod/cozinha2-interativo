// Cozinha 2 — Visualizador WebGL Cubemap 8K (6×2048px) Ultraleve com Giro Contínuo de Cabeça
// Hardware samplerCube com mipmaps + filtro anisotrópico, zero distorção olho de peixe,
// carregamento progressivo 512px -> 2048px e transições contínuas entre vistas pré-selecionadas.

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

uniform samplerCube uCube;
uniform float uYaw;       // radianos
uniform float uPitch;     // radianos
uniform float uTanHalfV;  // tan(vfov / 2)
uniform float uAspect;    // canvas width / height

void main() {
  // Raio retilíneo da câmera (verticais 100% retas, zero olho de peixe)
  vec3 r = normalize(vec3(vNdc.x * uTanHalfV * uAspect, vNdc.y * uTanHalfV, 1.0));

  // Rotação de pitch (olhar cima/baixo)
  float cp = cos(uPitch);
  float sp = sin(uPitch);
  vec3 rp = vec3(r.x, r.y * cp + r.z * sp, -r.y * sp + r.z * cp);

  // Rotação de yaw (virar a cabeça 360°)
  float cy = cos(uYaw);
  float sy = sin(uYaw);
  vec3 w = vec3(rp.x * cy + rp.z * sy, rp.y, -rp.x * sy + rp.z * cy);

  gl_FragColor = textureCube(uCube, w);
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
const elViewTitle = document.getElementById('viewTitle');
const elPills = document.getElementById('viewPills');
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
  cube: gl.getUniformLocation(prog, 'uCube'),
  yaw: gl.getUniformLocation(prog, 'uYaw'),
  pitch: gl.getUniformLocation(prog, 'uPitch'),
  tanHalfV: gl.getUniformLocation(prog, 'uTanHalfV'),
  aspect: gl.getUniformLocation(prog, 'uAspect'),
};
gl.uniform1i(U.cube, 0);

const FACE_SPECS = [
  ['px', gl.TEXTURE_CUBE_MAP_POSITIVE_X],
  ['nx', gl.TEXTURE_CUBE_MAP_NEGATIVE_X],
  ['py', gl.TEXTURE_CUBE_MAP_POSITIVE_Y],
  ['ny', gl.TEXTURE_CUBE_MAP_NEGATIVE_Y],
  ['pz', gl.TEXTURE_CUBE_MAP_POSITIVE_Z],
  ['nz', gl.TEXTURE_CUBE_MAP_NEGATIVE_Z],
];

// ---------- Estado da câmera & cubemap ----------
let manifest = null;
let views = [];
let activeIdx = 0;
let cubeTex = null;
let faceSize = 0;
let vramBytes = 0;

const cam = {
  yaw: -52 * DEG,
  pitch: -5 * DEG,
  fov: 52 * DEG,
  velYaw: 0,
  velPitch: 0,
  targetFov: 52 * DEG,
  dragging: false,
  lastX: 0,
  lastY: 0,
  pinchDist: 0,
  anim: null,
  autoSpin: false,
  gyro: false,
  interacted: false,
};

const MIN_PITCH = -54 * DEG;
const MAX_PITCH = 48 * DEG;
const MIN_AXIS_FOV = 24 * DEG; // garante >= 24° tanto na horizontal quanto na vertical (sem borrar no celular)
const MAX_VFOV = 78 * DEG;

function getAspect() {
  return canvas.width / Math.max(1, canvas.height);
}

function getMinFov() {
  const aspect = getAspect();
  if (aspect >= 1) return MIN_AXIS_FOV;
  // Em telas verticais (celular), limita o vFOV para que o hFOV nunca fique menor que 24°
  const minForH = 2 * Math.atan(Math.tan(MIN_AXIS_FOV * 0.5) / Math.max(0.35, aspect));
  return Math.min(MAX_VFOV - 8 * DEG, Math.max(MIN_AXIS_FOV, minForH));
}

function getDefaultFov(baseFovDeg = 54) {
  const aspect = getAspect();
  const base = baseFovDeg * DEG;
  if (aspect >= 1) return Math.max(getMinFov(), Math.min(MAX_VFOV, base));
  // Em retrato, abre um pouco o vFOV inicial para enquadrar a cozinha confortavelmente
  return Math.min(MAX_VFOV, Math.max(getMinFov() + 14 * DEG, base * 1.25));
}

function clampFov(f) {
  return Math.max(getMinFov(), Math.min(MAX_VFOV, f));
}

function wrapAngle(a) {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

function shortestDelta(from, to) {
  return Math.atan2(Math.sin(to - from), Math.cos(to - from));
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

async function fetchBitmap(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Erro ao carregar ${url}`);
  const blob = await resp.blob();
  if ('createImageBitmap' in window) return createImageBitmap(blob);
  return new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = reject;
    im.src = URL.createObjectURL(blob);
  });
}

async function loadCubemap(baseDir) {
  const bitmaps = await Promise.all(
    FACE_SPECS.map(([name]) => fetchBitmap(`${baseDir}/${name}.webp`))
  );
  const tex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, tex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

  FACE_SPECS.forEach(([, target], i) => {
    gl.texImage2D(target, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmaps[i]);
  });

  const sz = bitmaps[0].width;
  const isPot = (sz & (sz - 1)) === 0;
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
  if (cubeTex) gl.deleteTexture(cubeTex);
  cubeTex = tex;
  faceSize = sz;
  // 6 faces * RGBA8 * ~1.333 (com cadeia de mipmaps)
  vramBytes = Math.round(6 * sz * sz * 4 * (isPot ? 1.333 : 1));
}

// ---------- Navegação por giro contínuo de cabeça ----------
function goToView(idx, instant = false) {
  if (idx < 0 || idx >= views.length) return;
  const v = views[idx];
  activeIdx = idx;
  cam.autoSpin = false;
  elBtnAuto.classList.remove('active');
  cam.velYaw = 0;
  cam.velPitch = 0;

  const targetYaw = v.yaw * DEG;
  const targetPitch = (v.pitch ?? -4) * DEG;
  const targetFov = getDefaultFov(v.fov ?? 54);

  if (instant) {
    cam.yaw = targetYaw;
    cam.pitch = targetPitch;
    cam.fov = targetFov;
    cam.targetFov = targetFov;
    cam.anim = null;
  } else {
    const dYaw = shortestDelta(cam.yaw, targetYaw);
    const dPitch = targetPitch - cam.pitch;
    const ang = Math.hypot(dYaw, dPitch);
    const dur = Math.round(680 + Math.min(1, ang / Math.PI) * 680);
    cam.anim = {
      fromYaw: cam.yaw,
      dYaw,
      fromPitch: cam.pitch,
      dPitch,
      fromFov: cam.fov,
      dFov: targetFov - cam.fov,
      start: performance.now(),
      dur,
    };
    cam.targetFov = targetFov;
  }

  updateActiveUi(idx);
}

function updateActiveUi(idx) {
  const v = views[idx];
  elViewTitle.textContent = v.title;
  elPills.querySelectorAll('.view-btn').forEach((btn, i) => {
    const on = i === idx;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
    if (on) btn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  });
}

function syncNearestViewLabel() {
  if (!views.length || cam.anim) return;
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < views.length; i++) {
    const d = Math.abs(shortestDelta(cam.yaw, views[i].yaw * DEG));
    if (d < bestDist) { bestDist = d; best = i; }
  }
  if (best !== activeIdx) {
    activeIdx = best;
    updateActiveUi(best);
  }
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
  syncNearestViewLabel();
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
  cam.anim = null;
  const delta = Math.sign(e.deltaY) * 4.5 * DEG;
  cam.targetFov = clampFov(cam.targetFov + delta);
}, { passive: false });

canvas.addEventListener('dblclick', () => {
  markInteracted();
  cam.anim = null;
  const defFov = getDefaultFov(views[activeIdx]?.fov ?? 54);
  const zoomFov = getMinFov() + 2 * DEG;
  const mid = (defFov + zoomFov) * 0.5;
  cam.targetFov = cam.targetFov < mid ? defFov : zoomFov;
});

document.getElementById('btnPrev').addEventListener('click', () => {
  markInteracted();
  goToView((activeIdx - 1 + views.length) % views.length);
});
document.getElementById('btnNext').addEventListener('click', () => {
  markInteracted();
  goToView((activeIdx + 1) % views.length);
});

elBtnAuto.addEventListener('click', () => {
  markInteracted();
  cam.anim = null;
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
    if (idx < views.length) { markInteracted(); goToView(idx); }
  } else if (e.key === 'ArrowRight') {
    markInteracted(); goToView((activeIdx + 1) % views.length);
  } else if (e.key === 'ArrowLeft') {
    markInteracted(); goToView((activeIdx - 1 + views.length) % views.length);
  } else if (e.key === ' ') {
    e.preventDefault();
    markInteracted();
    cam.anim = null;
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
    cam.anim = null;
    cam.yaw = wrapAngle(-(e.alpha - baseAlpha) * DEG);
    cam.pitch = Math.max(MIN_PITCH, Math.min(MAX_PITCH, (e.beta - 75) * DEG));
    syncNearestViewLabel();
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
    document.getElementById('statVram').textContent = `${formatSize(vramBytes)} (6×${faceSize}²)`;
    document.getElementById('statHeap').textContent = performance.memory
      ? formatSize(performance.memory.usedJSHeapSize)
      : 'n/d';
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

  if (!cubeTex) return;

  if (cam.anim) {
    const t = Math.min(1, (now - cam.anim.start) / cam.anim.dur);
    const e = easeInOutCubic(t);
    cam.yaw = wrapAngle(cam.anim.fromYaw + cam.anim.dYaw * e);
    cam.pitch = cam.anim.fromPitch + cam.anim.dPitch * e;
    cam.fov = cam.anim.fromFov + cam.anim.dFov * e;
    if (t >= 1) cam.anim = null;
  } else {
    if (!cam.dragging) {
      if (Math.abs(cam.velYaw) > 0.001 || Math.abs(cam.velPitch) > 0.001) {
        cam.yaw = wrapAngle(cam.yaw + cam.velYaw * dt);
        cam.pitch = Math.max(MIN_PITCH, Math.min(MAX_PITCH, cam.pitch + cam.velPitch * dt));
        const damp = Math.exp(-5.5 * dt);
        cam.velYaw *= damp;
        cam.velPitch *= damp;
        syncNearestViewLabel();
      } else if (cam.autoSpin) {
        cam.yaw = wrapAngle(cam.yaw + 0.14 * dt);
        syncNearestViewLabel();
      }
    }
    cam.fov += (cam.targetFov - cam.fov) * (1 - Math.exp(-10 * dt));
  }

  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, cubeTex);
  gl.uniform1f(U.yaw, cam.yaw);
  gl.uniform1f(U.pitch, cam.pitch);
  gl.uniform1f(U.tanHalfV, Math.tan(cam.fov * 0.5));
  gl.uniform1f(U.aspect, canvas.width / Math.max(1, canvas.height));
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}

// ---------- Inicialização progressiva (512px instantâneo -> 2048px 8K) ----------
async function init() {
  try {
    manifest = await (await fetch('manifest.json')).json();
    views = manifest.views;
    buildPills();

    if (manifest.cube8kBytes) {
      document.getElementById('statDisk').textContent = formatSize(manifest.cube8kBytes);
    }

    elLoaderFill.style.width = '45%';
    elLoaderText.textContent = 'Abrindo cubemap…';

    // 1. Prévia leve (6x512px) para abertura quase instantânea
    await loadCubemap(manifest.cubeFast);
    goToView(manifest.initialView ?? 1, true);
    elLoaderFill.style.width = '100%';
    requestAnimationFrame(render);
    setTimeout(() => elLoader.classList.add('done'), 160);

    // 2. Upgrade silencioso para 6x2048px (8K horizontal) em segundo plano
    const maxCube = gl.getParameter(gl.MAX_CUBE_MAP_TEXTURE_SIZE) || 2048;
    if (manifest.cube8k && maxCube >= 2048) {
      loadCubemap(manifest.cube8k).catch((err) => console.warn('Upgrade 8K falhou:', err));
    }
  } catch (err) {
    elLoaderText.textContent = `Erro: ${err.message}`;
    console.error(err);
  }
}

init();
