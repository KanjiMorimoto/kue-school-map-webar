import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MindARThree } from 'mindar-image-three';

// ============================================================================
// Configuration
// ============================================================================
const ASSETS = {
  glb: './kue_school_map.glb',
  rooms: './rooms.json',
  targets: './targets.mind'
};

// Scale presets relative to marker width (= 1.0 unit in MindAR image tracking)
const SCALE_PRESETS = {
  small: 0.72,   // パンフレット上でコンパクトに表示
  medium: 1.05,  // 標準表示
  large: 1.65    // 机を囲んで作戦会議する時の拡大表示
};

// ============================================================================
// DOM References
// ============================================================================
const arContainer = document.getElementById('ar-container');
const startScreen = document.getElementById('start-screen');
const btnStartAR = document.getElementById('btn-start-ar');
const startStatus = document.getElementById('start-status');
const arTopbar = document.getElementById('ar-topbar');
const btnStopAR = document.getElementById('btn-stop-ar');
const trackingDot = document.getElementById('tracking-dot');
const trackingText = document.getElementById('tracking-text');
const scanOverlay = document.getElementById('scan-overlay');
const arControls = document.getElementById('ar-controls');
const btnToggleLabels = document.getElementById('btn-toggle-labels');
const errorToast = document.getElementById('error-toast');

// ============================================================================
// Application State
// ============================================================================
let mindarThree = null;
let arRunning = false;

let currentFloor = 'all';     // 'all' | '1' | '2' | '3' | '4'
let showRoomLabels = true;
let currentScaleKey = 'medium';

let mapAnchorPivot = null;    // Placed directly on anchor (handles rotation & user scale)
let modelOffsetGroup = null;  // Centers the GLB + labels in original campus meter coords
let baseNormalizeScale = 0.006;
let targetUserScale = SCALE_PRESETS.medium;
let currentUserScale = SCALE_PRESETS.medium;

const namedGroups = {
  Ground: null,
  Floor_1F: null,
  Floor_2F: null,
  Floor_3F: null,
  Floor_4F: null,
  Roof: null
};

let roomsData = null;
const labelSpritesByFloor = {
  all: [],
  1: [],
  2: [],
  3: [],
  4: []
};
const labelsGroup = new THREE.Group();
labelsGroup.name = 'RoomLabels';

// ============================================================================
// Helper: Toast & Status
// ============================================================================
let toastTimer = null;
function showError(msg) {
  errorToast.textContent = msg;
  errorToast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => errorToast.classList.add('hidden'), 6500);
}

function setStartStatus(msg, isError = false) {
  startStatus.textContent = msg;
  startStatus.classList.toggle('error', isError);
}

// ============================================================================
// Helper: CanvasTexture Billboard Labels
// ============================================================================
function createBillboardSprite(text, { isBuilding = false, accentColor = '#2563eb' } = {}) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');

  const fontSize = isBuilding ? 34 : 28;
  const font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Hiragino Kaku Gothic ProN", "Yu Gothic", sans-serif`;
  ctx.font = font;
  const textW = Math.ceil(ctx.measureText(text).width);

  const padX = isBuilding ? 28 : 20;
  const dotSpace = isBuilding ? 22 : 0;
  const w = Math.max(96, textW + padX * 2 + dotSpace);
  const h = isBuilding ? 66 : 54;

  canvas.width = w;
  canvas.height = h;

  const r = h / 2;
  ctx.clearRect(0, 0, w, h);

  // Rounded pill background
  ctx.beginPath();
  ctx.roundRect(3, 3, w - 6, h - 6, r - 3);
  ctx.fillStyle = isBuilding ? 'rgba(15, 23, 42, 0.88)' : 'rgba(255, 255, 255, 0.94)';
  ctx.fill();
  ctx.lineWidth = isBuilding ? 3.5 : 3;
  ctx.strokeStyle = isBuilding ? 'rgba(255, 255, 255, 0.72)' : 'rgba(37, 99, 235, 0.72)';
  ctx.stroke();

  if (isBuilding) {
    ctx.beginPath();
    ctx.arc(padX + 6, h / 2, 8, 0, Math.PI * 2);
    ctx.fillStyle = accentColor;
    ctx.fill();
  }

  ctx.font = font;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillStyle = isBuilding ? '#ffffff' : '#0f172a';
  ctx.fillText(text, padX + dotSpace, h / 2 + 1);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;

  const material = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
    depthWrite: false
  });

  const sprite = new THREE.Sprite(material);
  // Size in campus meters (scaled for 1:1 true-meter campus ~282m wide)
  const worldH = isBuilding ? 9.2 : 5.4;
  const worldW = worldH * (w / h);
  sprite.scale.set(worldW, worldH, 1);
  sprite.renderOrder = isBuilding ? 12 : 10;
  return sprite;
}

function buildLabelsFromRoomsJson(data) {
  if (!data) return;

  // Building-level labels for 「全体」 view
  if (Array.isArray(data.buildings)) {
    data.buildings.forEach((b) => {
      if (!b.position) return;
      const sprite = createBillboardSprite(b.name, {
        isBuilding: true,
        accentColor: b.color || '#3b82f6'
      });
      sprite.position.set(b.position.x, b.position.y + 1.5, b.position.z);
      labelsGroup.add(sprite);
      labelSpritesByFloor.all.push(sprite);
    });
  }

  // Per-floor room labels for 1F〜4F
  if (Array.isArray(data.rooms)) {
    data.rooms.forEach((room) => {
      const f = Number(room.floor);
      if (![1, 2, 3, 4].includes(f) || !room.position) return;
      // Keep AR view uncluttered by skipping minor utility closets/toilets unless desired
      if (room.minor) return;

      const labelText = room.shortName || room.name;
      const sprite = createBillboardSprite(labelText, { isBuilding: false });
      sprite.position.set(room.position.x, room.position.y + 0.8, room.position.z);
      labelsGroup.add(sprite);
      labelSpritesByFloor[f].push(sprite);
    });
  }
}

// ============================================================================
// Floor Visibility & Labels Synchronization (Zero-Network Instant Toggle)
// ============================================================================
function setChildVisibilityBySuffix(floorGroup, showInterior) {
  if (!floorGroup) return;
  floorGroup.children.forEach((child) => {
    const n = child.name || '';
    if (n.endsWith('_Shell')) {
      child.visible = !showInterior;
    } else if (n.endsWith('_Interior')) {
      child.visible = showInterior;
    } else {
      child.visible = true;
    }
  });
}

function applyFloorVisibility() {
  const isAll = currentFloor === 'all';
  const fNum = isAll ? 99 : Number(currentFloor);

  if (namedGroups.Ground) namedGroups.Ground.visible = true;
  if (namedGroups.Roof) namedGroups.Roof.visible = isAll;

  [1, 2, 3, 4].forEach((f) => {
    const grp = namedGroups[`Floor_${f}F`];
    if (!grp) return;

    if (isAll) {
      grp.visible = true;
      setChildVisibilityBySuffix(grp, false);
    } else if (f > fNum) {
      grp.visible = false;
    } else if (f === fNum) {
      grp.visible = true;
      setChildVisibilityBySuffix(grp, true);
    } else {
      grp.visible = true;
      setChildVisibilityBySuffix(grp, false);
    }
  });

  // Show only labels matching the currently selected floor
  const activeKey = isAll ? 'all' : fNum;
  Object.keys(labelSpritesByFloor).forEach((key) => {
    const visible = showRoomLabels && String(key) === String(activeKey);
    labelSpritesByFloor[key].forEach((sprite) => {
      sprite.visible = visible;
    });
  });
}

// ============================================================================
// Load External Assets (GLB + rooms.json)
// ============================================================================
async function loadCampusAssets() {
  const loader = new GLTFLoader();

  const [gltf, roomsJson] = await Promise.all([
    loader.loadAsync(ASSETS.glb),
    fetch(ASSETS.rooms).then((res) => {
      if (!res.ok) throw new Error(`rooms.json の読み込みに失敗 (${res.status})`);
      return res.json();
    })
  ]);

  roomsData = roomsJson;
  const root = gltf.scene;

  // Bind named floor/roof/ground groups from GLB
  ['Ground', 'Floor_1F', 'Floor_2F', 'Floor_3F', 'Floor_4F', 'Roof'].forEach((groupName) => {
    namedGroups[groupName] = root.getObjectByName(groupName) || null;
  });

  // Compute bounding box in original campus meters to center & normalize on pamphlet
  const box = new THREE.Box3().setFromObject(root);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const maxHorizontal = Math.max(size.x, size.z, 1);

  baseNormalizeScale = 1.0 / maxHorizontal;

  // Offset group holds BOTH the GLB and the room labels in exact shared coordinates
  modelOffsetGroup = new THREE.Group();
  modelOffsetGroup.name = 'CampusNormalized';
  modelOffsetGroup.position.set(-center.x, -box.min.y, -center.z);
  modelOffsetGroup.add(root);

  buildLabelsFromRoomsJson(roomsData);
  modelOffsetGroup.add(labelsGroup);

  // Anchor pivot: rotates Y-up model (+Y) onto MindAR marker normal (+Z)
  mapAnchorPivot = new THREE.Group();
  mapAnchorPivot.name = 'CampusAnchorPivot';
  mapAnchorPivot.rotation.x = Math.PI / 2;
  const s = baseNormalizeScale * currentUserScale;
  mapAnchorPivot.scale.set(s, s, s);
  mapAnchorPivot.add(modelOffsetGroup);

  applyFloorVisibility();
  return mapAnchorPivot;
}

// ============================================================================
// MindAR Session Lifecycle
// ============================================================================
async function startARSession() {
  if (arRunning) return;
  btnStartAR.disabled = true;
  setStartStatus('3Dマップとマーカーを読み込み中…');

  try {
    // Pre-check targets.mind availability for a friendly error message
    const targetCheck = await fetch(ASSETS.targets, { method: 'HEAD' });
    if (!targetCheck.ok) {
      throw new Error('targets.mind が見つかりません。パンフレット画像から targets.mind を作成し、同じフォルダに配置してください。');
    }

    // Initialize MindAR with One Euro Filter smoothing to suppress marker jitter
    mindarThree = new MindARThree({
      container: arContainer,
      imageTargetSrc: ASSETS.targets,
      maxTrack: 1,
      filterMinCF: 0.0001,   // 静止時の細かな揺れを強く抑制
      filterBeta: 0.001,     // 動きへの追従性と安定性のバランス
      warmupTolerance: 5,
      missTolerance: 8,
      uiLoading: 'no',
      uiScanning: 'no',
      uiError: 'no'
    });

    const { renderer, scene, camera } = mindarThree;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;

    // Lightweight bright daytime lighting (no heavy shadows for smooth mobile FPS)
    const hemiLight = new THREE.HemisphereLight(0xffffff, 0xb8c9b0, 1.15);
    scene.add(hemiLight);

    const dirLight = new THREE.DirectionalLight(0xfff8eb, 1.25);
    dirLight.position.set(1.5, 2.5, 2.0);
    scene.add(dirLight);

    const fillLight = new THREE.DirectionalLight(0xdbeafe, 0.45);
    fillLight.position.set(-1.5, -1.0, 1.5);
    scene.add(fillLight);

    const pivot = await loadCampusAssets();
    const anchor = mindarThree.addAnchor(0);
    anchor.group.add(pivot);

    anchor.onTargetFound = () => {
      trackingDot.classList.add('found');
      trackingText.textContent = 'パンフレットを認識中';
      scanOverlay.classList.add('hidden');
    };

    anchor.onTargetLost = () => {
      trackingDot.classList.remove('found');
      trackingText.textContent = 'パンフレットを探しています…';
      scanOverlay.classList.remove('hidden');
    };

    setStartStatus('カメラを起動しています…');
    await mindarThree.start();
    arRunning = true;

    startScreen.classList.add('hidden');
    arTopbar.classList.remove('hidden');
    scanOverlay.classList.remove('hidden');
    arControls.classList.remove('hidden');

    renderer.setAnimationLoop(() => {
      // Smoothly interpolate scale when user taps [小] [中] [大]
      if (mapAnchorPivot && Math.abs(currentUserScale - targetUserScale) > 0.002) {
        currentUserScale += (targetUserScale - currentUserScale) * 0.16;
        const s = baseNormalizeScale * currentUserScale;
        mapAnchorPivot.scale.set(s, s, s);
      }
      renderer.render(scene, camera);
    });
  } catch (err) {
    console.error('WebAR start failed:', err);
    const msg = err?.name === 'NotAllowedError'
      ? 'カメラの使用が許可されませんでした。ブラウザの設定からカメラを許可してください。'
      : (err?.message || 'ARの起動に失敗しました。');
    setStartStatus(msg, true);
    showError(msg);
    btnStartAR.disabled = false;
  }
}

function stopARSession() {
  if (!arRunning || !mindarThree) return;
  try {
    mindarThree.renderer.setAnimationLoop(null);
    mindarThree.stop();
  } catch (e) {
    console.warn('MindAR stop warning:', e);
  }
  arRunning = false;
  arContainer.innerHTML = '';
  labelsGroup.clear();
  Object.keys(labelSpritesByFloor).forEach((k) => { labelSpritesByFloor[k] = []; });
  mindarThree = null;
  mapAnchorPivot = null;
  modelOffsetGroup = null;

  arTopbar.classList.add('hidden');
  scanOverlay.classList.add('hidden');
  arControls.classList.add('hidden');
  trackingDot.classList.remove('found');
  trackingText.textContent = 'パンフレットを探しています…';
  btnStartAR.disabled = false;
  setStartStatus('');
  startScreen.classList.remove('hidden');
}

// ============================================================================
// UI Event Wiring
// ============================================================================
btnStartAR.addEventListener('click', startARSession);
btnStopAR.addEventListener('click', stopARSession);

// Floor buttons: [全体] [1F] [2F] [3F] [4F]
document.querySelectorAll('.floor-group .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    currentFloor = btn.dataset.floor;
    document.querySelectorAll('.floor-group .seg-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    applyFloorVisibility();
  });
});

// Room labels toggle: [教室名: ON / OFF]
btnToggleLabels.addEventListener('click', () => {
  showRoomLabels = !showRoomLabels;
  btnToggleLabels.textContent = showRoomLabels ? '教室名: ON' : '教室名: OFF';
  btnToggleLabels.classList.toggle('active', showRoomLabels);
  btnToggleLabels.setAttribute('aria-pressed', String(showRoomLabels));
  applyFloorVisibility();
});

// Scale buttons: [小] [中] [大]
document.querySelectorAll('.scale-group .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.scale;
    if (!SCALE_PRESETS[key]) return;
    currentScaleKey = key;
    targetUserScale = SCALE_PRESETS[key];
    document.querySelectorAll('.scale-group .seg-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
  });
});
