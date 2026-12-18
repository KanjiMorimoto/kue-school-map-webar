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

// Diorama exaggeration & pedestal dimensions (in campus meter space)
const HEIGHT_EXAGGERATION = 1.75;   // 建物の高さを1.75倍に誇張してジオラマ感を強調
const PEDESTAL_HEIGHT = 11.0;       // パンフレットから浮かび上がる厚みのある台座（m換算）

// Scale presets relative to marker width (= 1.0 unit in MindAR image tracking)
const SCALE_PRESETS = {
  small: 0.82,   // パンフレット上にコンパクトに収まるサイズ
  medium: 1.15,  // 標準表示（見栄えと扱いやすさのバランス）
  large: 1.48    // 机いっぱいに広がりつつスマホ画面からはみ出しにくいサイズ
};

// Major landmark buildings shown cleanly even when 教室名 is OFF in 「全体」 view
const MAJOR_LANDMARKS = new Map([
  ['bldg-main', '本館'],
  ['bldg-media', 'メディアセンター'],
  ['bldg-gym', '体育館'],
  ['bldg-ground', '運動場']
]);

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
let showRoomLabels = false;   // 初期状態はOFF（全体表示時は主要棟名のみ表示して建物を主役に）
let currentScaleKey = 'medium';

let mapAnchorPivot = null;    // Placed directly on anchor (handles rotation, pop-up & scale)
let modelOffsetGroup = null;  // Centers the GLB, pedestal & labels in campus meter coords
let baseNormalizeScale = 0.0035;
let targetUserScale = SCALE_PRESETS.medium;
let currentUserScale = SCALE_PRESETS.medium;

// Pop-up entrance animation state
let popAnim = null;           // { start: number, duration: number }
let lastTargetLostAt = 0;
let hasSeenTargetOnce = false;

const namedGroups = {
  Ground: null,
  Floor_1F: null,
  Floor_2F: null,
  Floor_3F: null,
  Floor_4F: null,
  Roof: null
};

let roomsData = null;
const majorLandmarkSprites = [];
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
// Helpers: Toast, Status & Easing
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

// Back-out easing: springs up from below with a crisp diorama bounce
function easeOutBack(t) {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
}

function triggerPopUpAnimation() {
  popAnim = { start: performance.now(), duration: 560 };
  if (mapAnchorPivot) {
    const s = baseNormalizeScale * currentUserScale * 0.06;
    mapAnchorPivot.scale.set(s, s, s);
    mapAnchorPivot.position.set(0, 0, -0.04);
  }
}

// ============================================================================
// Helper: Compact CanvasTexture Billboard Labels
// ============================================================================
function createBillboardSprite(text, { isBuilding = false, isMajor = false, accentColor = '#2563eb' } = {}) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');

  const fontSize = isMajor ? 30 : (isBuilding ? 26 : 24);
  const font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Hiragino Kaku Gothic ProN", "Yu Gothic", sans-serif`;
  ctx.font = font;
  const textW = Math.ceil(ctx.measureText(text).width);

  const padX = isBuilding ? 20 : 14;
  const dotSpace = isBuilding ? 18 : 0;
  const w = Math.max(76, textW + padX * 2 + dotSpace);
  const h = isMajor ? 54 : (isBuilding ? 48 : 44);

  canvas.width = w;
  canvas.height = h;

  const r = h / 2;
  ctx.clearRect(0, 0, w, h);

  // Compact rounded pill background
  ctx.beginPath();
  ctx.roundRect(3, 3, w - 6, h - 6, r - 3);
  ctx.fillStyle = isBuilding ? 'rgba(15, 23, 42, 0.84)' : 'rgba(255, 255, 255, 0.92)';
  ctx.fill();
  ctx.lineWidth = isBuilding ? 3 : 2.5;
  ctx.strokeStyle = isBuilding ? 'rgba(255, 255, 255, 0.78)' : 'rgba(37, 99, 235, 0.72)';
  ctx.stroke();

  if (isBuilding) {
    ctx.beginPath();
    ctx.arc(padX + 4, h / 2, 6.5, 0, Math.PI * 2);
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
  // Compact world sizes in campus meters so labels don't overlap on the brochure
  const worldH = isMajor ? 6.2 : (isBuilding ? 5.0 : 3.4);
  const worldW = worldH * (w / h);
  sprite.scale.set(worldW, worldH, 1);
  sprite.renderOrder = isMajor ? 14 : (isBuilding ? 12 : 10);
  return sprite;
}

function buildLabelsFromRoomsJson(data) {
  if (!data) return;

  // Building-level labels for 「全体」 view (compact major landmarks + full set)
  if (Array.isArray(data.buildings)) {
    data.buildings.forEach((b) => {
      if (!b.position) return;
      const yPos = b.position.y * HEIGHT_EXAGGERATION + 3.2;

      if (MAJOR_LANDMARKS.has(b.id)) {
        const majorSprite = createBillboardSprite(MAJOR_LANDMARKS.get(b.id), {
          isBuilding: true,
          isMajor: true,
          accentColor: b.color || '#3b82f6'
        });
        majorSprite.position.set(b.position.x, yPos, b.position.z);
        labelsGroup.add(majorSprite);
        majorLandmarkSprites.push(majorSprite);
      }

      const fullSprite = createBillboardSprite(b.name, {
        isBuilding: true,
        isMajor: false,
        accentColor: b.color || '#3b82f6'
      });
      fullSprite.position.set(b.position.x, yPos, b.position.z);
      labelsGroup.add(fullSprite);
      labelSpritesByFloor.all.push(fullSprite);
    });
  }

  // Per-floor room labels for 1F〜4F
  if (Array.isArray(data.rooms)) {
    data.rooms.forEach((room) => {
      const f = Number(room.floor);
      if (![1, 2, 3, 4].includes(f) || !room.position) return;
      if (room.minor) return;

      const labelText = room.shortName || room.name;
      const sprite = createBillboardSprite(labelText, { isBuilding: false });
      sprite.position.set(
        room.position.x,
        room.position.y * HEIGHT_EXAGGERATION + 1.4,
        room.position.z
      );
      labelsGroup.add(sprite);
      labelSpritesByFloor[f].push(sprite);
    });
  }
}

// ============================================================================
// Diorama Pedestal Base (Thick Architectural Model Plinth)
// ============================================================================
function createDioramaPedestal(centerX, centerZ, width, depth) {
  const group = new THREE.Group();
  group.name = 'DioramaPedestal';

  // Upper crisp ivory/stone bevel rim directly supporting the ground surface
  const rimH = 2.4;
  const rimGeo = new THREE.BoxGeometry(width + 5.0, rimH, depth + 5.0);
  const rimMat = new THREE.MeshStandardMaterial({
    color: 0xe2e8f0,
    roughness: 0.72,
    metalness: 0.04
  });
  const rimMesh = new THREE.Mesh(rimGeo, rimMat);
  rimMesh.position.set(centerX, -rimH / 2 - 0.06, centerZ);
  rimMesh.castShadow = true;
  rimMesh.receiveShadow = true;
  group.add(rimMesh);

  // Main thick architectural slate-navy plinth lifting the diorama above the brochure
  const bodyH = PEDESTAL_HEIGHT - rimH;
  const bodyGeo = new THREE.BoxGeometry(width + 9.0, bodyH, depth + 9.0);
  const bodyMat = new THREE.MeshStandardMaterial({
    color: 0x334155,
    roughness: 0.65,
    metalness: 0.12
  });
  const bodyMesh = new THREE.Mesh(bodyGeo, bodyMat);
  bodyMesh.position.set(centerX, -rimH - bodyH / 2 - 0.06, centerZ);
  bodyMesh.castShadow = true;
  bodyMesh.receiveShadow = true;
  group.add(bodyMesh);

  // Soft contact shadow plate resting directly on the brochure paper
  const contactGeo = new THREE.PlaneGeometry(width + 20.0, depth + 20.0);
  const contactMat = new THREE.MeshBasicMaterial({
    color: 0x0f172a,
    transparent: true,
    opacity: 0.24,
    depthWrite: false
  });
  const contactMesh = new THREE.Mesh(contactGeo, contactMat);
  contactMesh.rotation.x = -Math.PI / 2;
  contactMesh.position.set(centerX, -PEDESTAL_HEIGHT + 0.05, centerZ);
  group.add(contactMesh);

  return group;
}

// ============================================================================
// Configure Lightweight Real Shadows on Loaded GLB
// ============================================================================
function enableDioramaShadows(root) {
  const groundGroup = namedGroups.Ground;
  const tempBox = new THREE.Box3();
  const tempSize = new THREE.Vector3();

  root.traverse((obj) => {
    if (!obj.isMesh) return;

    // Determine whether mesh belongs to the Ground group
    let inGround = false;
    let p = obj;
    while (p && p !== root) {
      if (p === groundGroup) { inGround = true; break; }
      p = p.parent;
    }

    obj.receiveShadow = true;
    if (!inGround) {
      // All building floors & roofs cast crisp architectural shadows
      obj.castShadow = true;
    } else {
      // Inside Ground: only tall 3D structures (gym, dojo, trees, goals) cast shadows; flat ground planes only receive
      if (obj.geometry) {
        if (!obj.geometry.boundingBox) obj.geometry.computeBoundingBox();
        tempBox.copy(obj.geometry.boundingBox);
        tempBox.getSize(tempSize);
        const worldH = tempSize.y * Math.abs(obj.scale.y || 1);
        obj.castShadow = worldH > 1.2;
      } else {
        obj.castShadow = false;
      }
    }
  });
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

  // In 「全体」 view with 教室名:OFF, show ONLY the 4 major landmarks so buildings stay the hero
  const showMajorOnly = isAll && !showRoomLabels;
  majorLandmarkSprites.forEach((s) => { s.visible = showMajorOnly; });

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

  // Compute unscaled horizontal footprint first
  const rawBox = new THREE.Box3().setFromObject(root);
  const center = rawBox.getCenter(new THREE.Vector3());
  const size = rawBox.getSize(new THREE.Vector3());
  const maxHorizontal = Math.max(size.x, size.z, 1);

  // Exaggerate vertical (Y-axis) height by 1.75x for dramatic diorama presence
  root.scale.set(1, HEIGHT_EXAGGERATION, 1);
  enableDioramaShadows(root);

  baseNormalizeScale = 1.0 / maxHorizontal;

  // Build thick diorama pedestal base directly beneath the campus footprint
  const pedestal = createDioramaPedestal(center.x, center.z, size.x, size.z);

  // Offset group centers the diorama on (0,0) and seats pedestal bottom right on the brochure (y=0)
  modelOffsetGroup = new THREE.Group();
  modelOffsetGroup.name = 'CampusNormalized';
  modelOffsetGroup.position.set(-center.x, PEDESTAL_HEIGHT, -center.z);
  modelOffsetGroup.add(pedestal);
  modelOffsetGroup.add(root);

  buildLabelsFromRoomsJson(roomsData);
  modelOffsetGroup.add(labelsGroup);

  // Anchor pivot: rotates Y-up model (+Y) straight up (+Z) out of horizontal brochure,
  // with South / Main Entrance (+Z in campus coords) facing cleanly toward the viewer (-Y on brochure)
  mapAnchorPivot = new THREE.Group();
  mapAnchorPivot.name = 'CampusAnchorPivot';
  mapAnchorPivot.rotation.set(Math.PI / 2, 0, 0);
  mapAnchorPivot.position.set(0, 0, 0);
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

    // Responsive One Euro Filter tuned for a desk-fixed brochure (eliminates camera lag)
    mindarThree = new MindARThree({
      container: arContainer,
      imageTargetSrc: ASSETS.targets,
      maxTrack: 1,
      filterMinCF: 0.005,    // 静止時の微ブレを抑えつつ追従遅延を大幅カット
      filterBeta: 300,       // カメラ移動にキビキビ追従（もっさり感解消）
      warmupTolerance: 2,
      missTolerance: 5,
      uiLoading: 'no',
      uiScanning: 'no',
      uiError: 'no'
    });

    const { renderer, scene, camera } = mindarThree;
    // Cap pixelRatio at 2 for crisp visuals without dropping camera FPS on high-DPI phones
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.04;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    const pivot = await loadCampusAssets();
    const anchor = mindarThree.addAnchor(0);
    anchor.group.add(pivot);

    // Attach lighting directly in anchor space so shadows stay locked to the diorama sun angle
    const hemiLight = new THREE.HemisphereLight(0xf8fbff, 0x9aa99b, 0.92);
    hemiLight.position.set(0, 0, 3);
    anchor.group.add(hemiLight);

    // Primary sunlight from South-East above the brochure casting clear architectural shadows
    const dirLight = new THREE.DirectionalLight(0xfff8eb, 1.55);
    dirLight.position.set(1.3, -1.4, 2.3);
    dirLight.castShadow = true;
    dirLight.shadow.mapSize.set(1024, 1024);
    dirLight.shadow.camera.near = 0.2;
    dirLight.shadow.camera.far = 6.5;
    const shadowBound = 1.35;
    dirLight.shadow.camera.left = -shadowBound;
    dirLight.shadow.camera.right = shadowBound;
    dirLight.shadow.camera.top = shadowBound;
    dirLight.shadow.camera.bottom = -shadowBound;
    dirLight.shadow.bias = -0.0008;
    dirLight.shadow.normalBias = 0.015;
    dirLight.target.position.set(0, 0, 0);
    anchor.group.add(dirLight);
    anchor.group.add(dirLight.target);

    // Subtle cool rim/fill light from North-West for crisp facade contrast
    const fillLight = new THREE.DirectionalLight(0xdbeafe, 0.42);
    fillLight.position.set(-1.4, 1.2, 1.3);
    anchor.group.add(fillLight);

    anchor.onTargetFound = () => {
      trackingDot.classList.add('found');
      trackingText.textContent = 'パンフレットを認識中';
      scanOverlay.classList.add('hidden');

      // Play bounce pop-up animation on first detection or after genuine re-acquisition
      const now = performance.now();
      if (!hasSeenTargetOnce || now - lastTargetLostAt > 650) {
        hasSeenTargetOnce = true;
        triggerPopUpAnimation();
      }
    };

    anchor.onTargetLost = () => {
      lastTargetLostAt = performance.now();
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

    // Lean render loop: skip transform updates when idle for maximum mobile FPS
    renderer.setAnimationLoop(() => {
      if (mapAnchorPivot) {
        let dirtyScale = false;

        // Snappy user scale interpolation when tapping [小] [中] [大]
        const diff = targetUserScale - currentUserScale;
        if (Math.abs(diff) > 0.001) {
          currentUserScale += diff * 0.34;
          if (Math.abs(targetUserScale - currentUserScale) <= 0.001) {
            currentUserScale = targetUserScale;
          }
          dirtyScale = true;
        }

        if (popAnim) {
          const t = Math.min(1, (performance.now() - popAnim.start) / popAnim.duration);
          const eased = easeOutBack(t);
          const popScale = Math.max(0.05, eased);
          const s = baseNormalizeScale * currentUserScale * popScale;
          mapAnchorPivot.scale.set(s, s, s);
          // Rise smoothly from slightly below brochure with a subtle upward hop
          const zLift = (1 - t) * -0.04 + Math.sin(t * Math.PI) * 0.03;
          mapAnchorPivot.position.z = zLift;
          if (t >= 1) {
            popAnim = null;
            mapAnchorPivot.position.z = 0;
            const finalS = baseNormalizeScale * currentUserScale;
            mapAnchorPivot.scale.set(finalS, finalS, finalS);
          }
        } else if (dirtyScale) {
          const s = baseNormalizeScale * currentUserScale;
          mapAnchorPivot.scale.set(s, s, s);
        }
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
  majorLandmarkSprites.length = 0;
  Object.keys(labelSpritesByFloor).forEach((k) => { labelSpritesByFloor[k] = []; });
  mindarThree = null;
  mapAnchorPivot = null;
  modelOffsetGroup = null;
  popAnim = null;
  hasSeenTargetOnce = false;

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
