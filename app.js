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

// Scale presets relative to marker width (A4 portrait = 1.00 wide x 1.414 tall)
// After 90° rotation, campus aspect (291m x 209m ≈ 1.39) matches A4 portrait almost 1:1
const SCALE_PRESETS = {
  small: 0.98,   // A4の約7割にすっきり収まるコンパクトサイズ
  medium: 1.38,  // A4縦パンフレットいっぱい（約100%）に広がる標準サイズ
  large: 2.05    // A4よりひと回り大きく机上へ広がる拡大サイズ
};

// Centralized Pedestal Colors & Lighting (tweakable in 1-2 lines; building base colors come from kue_school_map.glb)
const COLORS = {
  pedestalRim: 0xe2e4e1,     // 台座上縁（落ち着いたオフホワイト）
  pedestalBody: 0x334155,    // 台座本体（スレートネイビー）
  contactShadow: 0x0f172a    // 紙面接地影
};

const LIGHTING = {
  exposure: 1.04,
  ambientColor: 0xf8fafc,
  ambientInt: 0.22,
  hemiSky: 0xfffef8,
  hemiGround: 0x8fa386,
  hemiInt: 0.72,
  sunColor: 0xfff7e8,
  sunInt: 1.48,
  fillColor: 0xcfe2ff,
  fillInt: 0.36
};

// Frame-rate independent smoothing speed (higher = snappier; bridges 20-30Hz CV into smooth 60fps)
const POSE_POS_SMOOTH_SPEED = 20.0;
const POSE_ROT_SMOOTH_SPEED = 18.0;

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

let dioramaWorldRoot = null;  // Smooth 60fps world-space follower of MindAR's anchor.group
let mapAnchorPivot = null;    // Handles Z-up alignment, pop-up & user scale inside dioramaWorldRoot
let modelOffsetGroup = null;  // Centers the GLB, pedestal & labels in campus meter coords
let mainDirLight = null;
let baseNormalizeScale = 0.0035;
let targetUserScale = SCALE_PRESETS.medium;
let currentUserScale = SCALE_PRESETS.medium;

// Pop-up entrance & pose-snap state
let popAnim = null;           // { start: number, duration: number }
let lastTargetLostAt = 0;
let hasSeenTargetOnce = false;
let needsPoseSnap = true;
let lastFrameTime = 0;

// Pre-allocated math objects (zero per-frame GC allocations)
const _targetPos = new THREE.Vector3();
const _targetQuat = new THREE.Quaternion();
const _targetScale = new THREE.Vector3();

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
// Helpers: Toast, Status, Shadow Fit & Easing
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

function fitShadowFrustumToScale(userScale) {
  if (!mainDirLight) return;
  const bound = Math.max(0.85, userScale * 0.68);
  mainDirLight.position.set(bound * 0.9, -bound * 0.95, bound * 1.75);
  const cam = mainDirLight.shadow.camera;
  cam.left = -bound;
  cam.right = bound;
  cam.top = bound;
  cam.bottom = -bound;
  cam.near = 0.15;
  cam.far = bound * 4.8;
  cam.updateProjectionMatrix();
}

function triggerPopUpAnimation() {
  popAnim = { start: performance.now(), duration: 540 };
  if (mapAnchorPivot) {
    const s = baseNormalizeScale * currentUserScale * 0.06;
    mapAnchorPivot.scale.set(s, s, s);
    mapAnchorPivot.position.set(0, 0, -0.04 * currentUserScale);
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
  // Compact world sizes tuned for A4 portrait scale (medium = 1.38)
  const worldH = isMajor ? 6.2 : (isBuilding ? 5.0 : 3.5);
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
    color: COLORS.pedestalRim,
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
    color: COLORS.pedestalBody,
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
    color: COLORS.contactShadow,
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

    let inGround = false;
    let p = obj;
    while (p && p !== root) {
      if (p === groundGroup) { inGround = true; break; }
      p = p.parent;
    }

    obj.receiveShadow = true;
    if (!inGround) {
      obj.castShadow = true;
    } else if (obj.geometry) {
      if (!obj.geometry.boundingBox) obj.geometry.computeBoundingBox();
      tempBox.copy(obj.geometry.boundingBox);
      tempBox.getSize(tempSize);
      const worldH = tempSize.y * Math.abs(obj.scale.y || 1);
      obj.castShadow = worldH > 1.5;
    } else {
      obj.castShadow = false;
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

  // Yaw group: rotate campus 90° around vertical axis so the long East-West campus axis
  // aligns with a portrait A4 pamphlet (tall buildings on upper side, open sports ground in front)
  const mapYawGroup = new THREE.Group();
  mapYawGroup.name = 'CampusPortraitYaw';
  mapYawGroup.rotation.y = Math.PI / 2;
  mapYawGroup.add(modelOffsetGroup);

  // Anchor pivot: stands Y-up diorama straight UP (+Z) from the top face of the portrait brochure
  mapAnchorPivot = new THREE.Group();
  mapAnchorPivot.name = 'CampusAnchorPivot';
  mapAnchorPivot.rotation.set(Math.PI / 2, 0, 0);
  mapAnchorPivot.position.set(0, 0, 0);
  const s = baseNormalizeScale * currentUserScale;
  mapAnchorPivot.scale.set(s, s, s);
  mapAnchorPivot.add(mapYawGroup);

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
    const targetCheck = await fetch(ASSETS.targets, { method: 'HEAD' });
    if (!targetCheck.ok) {
      throw new Error('targets.mind が見つかりません。パンフレット画像から targets.mind を作成し、同じフォルダに配置してください。');
    }

    // Balanced One Euro Filter + 60fps pose interpolation = responsive & silky smooth (no jitter/stutter)
    mindarThree = new MindARThree({
      container: arContainer,
      imageTargetSrc: ASSETS.targets,
      maxTrack: 1,
      filterMinCF: 0.001,    // 静止時の微細ブレを抑え、大きなモデルでも揺れにくい設定
      filterBeta: 12,        // カメラ移動に遅れず追従しつつ、高周波カクツキを抑制
      warmupTolerance: 2,
      missTolerance: 6,
      uiLoading: 'no',
      uiScanning: 'no',
      uiError: 'no'
    });

    const { renderer, scene, camera } = mindarThree;
    // Cap pixelRatio at 1.5 to cut mobile fragment GPU load by ~44% and eliminate frame drops
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = LIGHTING.exposure;
    // Lightweight PCFShadowMap (512x512) keeps clear building shadows without hurting camera FPS
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;

    const pivot = await loadCampusAssets();
    const anchor = mindarThree.addAnchor(0);

    // Put the diorama & its sun inside a scene-level follower group that smoothly interpolates
    // MindAR's 20-30Hz CV pose updates at a buttery-smooth 60fps
    dioramaWorldRoot = new THREE.Group();
    dioramaWorldRoot.name = 'DioramaSmoothFollower';
    dioramaWorldRoot.visible = false;
    dioramaWorldRoot.add(pivot);
    scene.add(dioramaWorldRoot);

    const ambientLight = new THREE.AmbientLight(LIGHTING.ambientColor, LIGHTING.ambientInt);
    dioramaWorldRoot.add(ambientLight);

    const hemiLight = new THREE.HemisphereLight(LIGHTING.hemiSky, LIGHTING.hemiGround, LIGHTING.hemiInt);
    hemiLight.position.set(0, 0, 5);
    dioramaWorldRoot.add(hemiLight);

    mainDirLight = new THREE.DirectionalLight(LIGHTING.sunColor, LIGHTING.sunInt);
    mainDirLight.castShadow = true;
    mainDirLight.shadow.mapSize.set(512, 512);
    mainDirLight.shadow.bias = -0.0012;
    mainDirLight.shadow.normalBias = 0.025;
    mainDirLight.target.position.set(0, 0, 0);
    dioramaWorldRoot.add(mainDirLight);
    dioramaWorldRoot.add(mainDirLight.target);
    fitShadowFrustumToScale(currentUserScale);

    const fillLight = new THREE.DirectionalLight(LIGHTING.fillColor, LIGHTING.fillInt);
    fillLight.position.set(-4.0, 3.5, 4.0);
    dioramaWorldRoot.add(fillLight);

    anchor.onTargetFound = () => {
      trackingDot.classList.add('found');
      trackingText.textContent = 'パンフレットを認識中';
      scanOverlay.classList.add('hidden');
      needsPoseSnap = true;

      const now = performance.now();
      if (!hasSeenTargetOnce || now - lastTargetLostAt > 650) {
        hasSeenTargetOnce = true;
        triggerPopUpAnimation();
      }
    };

    anchor.onTargetLost = () => {
      lastTargetLostAt = performance.now();
      needsPoseSnap = true;
      if (dioramaWorldRoot) dioramaWorldRoot.visible = false;
      trackingDot.classList.remove('found');
      trackingText.textContent = 'パンフレットを探しています…';
      scanOverlay.classList.remove('hidden');
    };

    setStartStatus('カメラを起動しています…');
    await mindarThree.start();
    arRunning = true;
    lastFrameTime = performance.now();

    startScreen.classList.add('hidden');
    arTopbar.classList.remove('hidden');
    scanOverlay.classList.remove('hidden');
    arControls.classList.remove('hidden');

    // Lean 60fps animation loop with zero per-frame allocations
    renderer.setAnimationLoop(() => {
      const now = performance.now();
      const dt = Math.min(0.05, Math.max(0.001, (now - lastFrameTime) * 0.001));
      lastFrameTime = now;

      if (dioramaWorldRoot) {
        if (!anchor.group.visible) {
          dioramaWorldRoot.visible = false;
          needsPoseSnap = true;
        } else {
          dioramaWorldRoot.visible = true;
          anchor.group.matrix.decompose(_targetPos, _targetQuat, _targetScale);

          if (needsPoseSnap) {
            dioramaWorldRoot.position.copy(_targetPos);
            dioramaWorldRoot.quaternion.copy(_targetQuat);
            dioramaWorldRoot.scale.copy(_targetScale);
            needsPoseSnap = false;
          } else {
            const posAlpha = 1 - Math.exp(-POSE_POS_SMOOTH_SPEED * dt);
            const rotAlpha = 1 - Math.exp(-POSE_ROT_SMOOTH_SPEED * dt);
            dioramaWorldRoot.position.lerp(_targetPos, posAlpha);
            dioramaWorldRoot.quaternion.slerp(_targetQuat, rotAlpha);
            dioramaWorldRoot.scale.lerp(_targetScale, posAlpha);
          }

          if (mapAnchorPivot) {
            let dirtyScale = false;
            const diff = targetUserScale - currentUserScale;
            if (Math.abs(diff) > 0.002) {
              const sAlpha = 1 - Math.exp(-16.0 * dt);
              currentUserScale += diff * sAlpha;
              if (Math.abs(targetUserScale - currentUserScale) <= 0.002) {
                currentUserScale = targetUserScale;
              }
              fitShadowFrustumToScale(currentUserScale);
              dirtyScale = true;
            }

            if (popAnim) {
              const t = Math.min(1, (now - popAnim.start) / popAnim.duration);
              const eased = easeOutBack(t);
              const popScale = Math.max(0.05, eased);
              const s = baseNormalizeScale * currentUserScale * popScale;
              mapAnchorPivot.scale.set(s, s, s);
              const zLift = ((1 - t) * -0.04 + Math.sin(t * Math.PI) * 0.03) * currentUserScale;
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
  dioramaWorldRoot = null;
  mapAnchorPivot = null;
  modelOffsetGroup = null;
  mainDirLight = null;
  popAnim = null;
  hasSeenTargetOnce = false;
  needsPoseSnap = true;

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
