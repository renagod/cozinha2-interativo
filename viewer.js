// Cozinha 2 — Visualizador WebGL 360° Retilíneo Ultraleve (Giro de Cabeça Contínuo)
// 1 única textura WebP (carregamento progressivo 2K -> 4K), projeção perspectiva sem distorção,
// inércia suave ao arrastar e transição cinematográfica contínua entre vistas pré-selecionadas.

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

uniform sampler2D uPano;
uniform float uYaw;       // radianos
uniform float uPitch;     // radianos
uniform float uTanHalfV;  // tan(vfov / 2)
uniform float uAspect;    // canvas width / height

const float PI = 3.14159265359;
const float TWO_PI = 6.28318530718;

void main() {
  // Raio local da câmera retilínea (verticais 100% retas, zero olho de peixe)
  vec3 r = normalize(vec3(vNdc.x * uTanHalfV * uAspect, vNdc.y * uTanHalfV, 1.0));

  // Rotação de pitch (olhar para cima/baixo)
  float cp = cos(uPitch);
  float sp = sin(uPitch);
  vec3 rp = vec3(r.x, r.y * cp + r.z * sp, -r.y * sp + r.z * cp);

  // Rotação de yaw (virar a cabeça 360° à esquerda/direita)
  float cy = cos(uYaw);
  float sy = sin(uYaw);
  vec3 w = vec3(rp.x * cy + rp.z * sy, rp.y, -rp.x * sy + rp.z * cy);

  // Projeção esférica -> UV equiretangular
  float yaw = atan(w.x, w.z);
  float pitch = asin(clamp(w.y, -1.0, 1.0));

  float u = fract(0.5 + yaw / TWO_PI);
  float v = clamp(0.5 - pitch / PI, 0.0005, 0.9995);

  gl_FragColor = texture2D(uPano, vec2(u, v));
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
  pano: gl.getUniformLocation(prog, 'uPano'),
  yaw: gl.getUniformLocation(prog, 'uYaw'),
  pitch: gl.getUniformLocation(prog, 'uPitch'),
  tanHalfV: gl.getUniformLocation(prog, 'uTanHalfV'),
  aspect: gl.getUniformLocation(prog, 'uAspect'),
};
gl.uniform1i(U.pano, 0);

// ---------- Estado da câmera & textura ----------
let manifest = null;
let views = [];
let activeIdx = 0;
let panoTex = null;
let texW = 0;
let texH = 0;
let vramBytes = 0;

const cam = {
  yaw: -56 * DEG,
  pitch: -3 * DEG,
  fov: 58 * DEG,       // vertical FOV
  velYaw: 0,
  velPitch: 0,
  targetFov: 58 * DEG,
  dragging: false,
  lastX: 0,
  lastY: 0,
  pinchDist: 0,
  anim: null,          // { fromYaw, dYaw, fromPitch, dPitch, fromFov, dFov, start, dur }
  autoSpin: false,
  gyro: false,
  interacted: false,
};

const MIN_PITCH = -58 * DEG;
const MAX_PITCH = 52 * DEG;
const MIN_FOV = 28 * DEG;
const MAX_FOV = 74 * DEG;

function wrapAngle(a) {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

function shortestDelta(from, to) {
  return Math.atan2(Math.sin(to - from), Math.cos(to - from));
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function uploadPanorama(img) {
  const tex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
  if (panoTex) gl.deleteTexture(panoTex);
  panoTex = tex;
  texW = img.width;
  texH = img.height;
  vramBytes = texW * texH * 4;
}

async function fetchBitmap(url) {
  if (window.__INLINE_ASSETS__ && window.__INLINE_ASSETS__[url]) {
    url = window.__INLINE_ASSETS__[url];
  }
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
  const targetPitch = (v.pitch ?? -3) * DEG;
  const targetFov = (v.fov ?? 58) * DEG;

  if (instant) {
    cam.yaw = targetYaw;
    cam.pitch = targetPitch;
    cam.fov = targetFov;
    cam.targetFov = targetFov;
    cam.anim = null;
  } else {
    const dYaw = shortestDelta(cam.yaw, targetYaw);
    const dPitch = targetPitch - cam.pitch;
    // Duração proporcional ao ângulo girado (mais natural: 0.75s para giros curtos, até 1.35s para giro oposto)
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

// Atualiza destaque da vista mais próxima quando a pessoa gira livremente com o mouse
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
      cam.targetFov = Math.max(MIN_FOV, Math.min(MAX_FOV, cam.targetFov * ratio));
    }
    cam.pinchDist = dist;
    return;
  }

  if (!cam.dragging) return;
  const dx = e.clientX - cam.lastX;
  const dy = e.clientY - cam.lastY;
  cam.lastX = e.clientX;
  cam.lastY = e.clientY;

  // Sensibilidade proporcional ao FOV atual (mais preciso quando está com zoom)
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
  cam.targetFov = Math.max(MIN_FOV, Math.min(MAX_FOV, cam.targetFov + delta));
}, { passive: false });

canvas.addEventListener('dblclick', () => {
  markInteracted();
  cam.anim = null;
  cam.targetFov = cam.targetFov < 44 * DEG ? 58 * DEG : 38 * DEG;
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

// Giroscópio opcional em celulares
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
    document.getElementById('statVram').textContent = `${formatSize(vramBytes)} (${texW}×${texH})`;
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

  if (!panoTex) return;

  // Animação suave de giro de cabeça entre vistas pré-selecionadas
  if (cam.anim) {
    const t = Math.min(1, (now - cam.anim.start) / cam.anim.dur);
    const e = easeInOutCubic(t);
    cam.yaw = wrapAngle(cam.anim.fromYaw + cam.anim.dYaw * e);
    cam.pitch = cam.anim.fromPitch + cam.anim.dPitch * e;
    cam.fov = cam.anim.fromFov + cam.anim.dFov * e;
    if (t >= 1) cam.anim = null;
  } else {
    // Inércia natural após soltar o arraste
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
    // Zoom suave
    cam.fov += (cam.targetFov - cam.fov) * (1 - Math.exp(-10 * dt));
  }

  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, panoTex);
  gl.uniform1f(U.yaw, cam.yaw);
  gl.uniform1f(U.pitch, cam.pitch);
  gl.uniform1f(U.tanHalfV, Math.tan(cam.fov * 0.5));
  gl.uniform1f(U.aspect, canvas.width / Math.max(1, canvas.height));
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}

// ---------- Inicialização progressiva (2K instantâneo -> 4K nítido) ----------
async function init() {
  try {
    manifest = window.__INLINE_MANIFEST__
      ? window.__INLINE_MANIFEST__
      : await (await fetch('manifest.json')).json();

    views = manifest.views;
    buildPills();

    if (manifest.panoBytes) {
      document.getElementById('statDisk').textContent = formatSize(manifest.panoBytes);
    }

    elLoaderFill.style.width = '40%';
    elLoaderText.textContent = 'Abrindo panorama…';

    // Carrega versão 2K primeiro para abertura quase instantânea (~150 KB)
    const fastBmp = await fetchBitmap(manifest.panoFast || manifest.pano4k);
    uploadPanorama(fastBmp);
    if (fastBmp.close) fastBmp.close();

    goToView(manifest.initialView ?? 1, true);
    elLoaderFill.style.width = '100%';
    requestAnimationFrame(render);
    setTimeout(() => elLoader.classList.add('done'), 160);

    // Faz upgrade silencioso para 4K se a GPU suportar texturas >= 4096px
    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 2048;
    if (manifest.pano4k && manifest.pano4k !== manifest.panoFast && maxTex >= 4096) {
      fetchBitmap(manifest.pano4k).then((hiBmp) => {
        uploadPanorama(hiBmp);
        if (hiBmp.close) hiBmp.close();
      }).catch(() => {});
    }
  } catch (err) {
    elLoaderText.textContent = `Erro: ${err.message}`;
    console.error(err);
  }
}

init();
