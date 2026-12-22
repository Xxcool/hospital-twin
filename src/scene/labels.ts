// DOM 标签的投影、建筑遮挡和布局；选中对象优先，放不下时隐藏，避免覆盖操作面板。
import * as THREE from 'three';
import { regions } from '../data/model';
import { isObjectVisible } from './resources';
import type { SceneProps } from './types';

export interface LabelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
const overlaps = (a: LabelRect, b: LabelRect, gap: number) =>
  a.x < b.x + b.width + gap &&
  a.x + a.width + gap > b.x &&
  a.y < b.y + b.height + gap &&
  a.y + a.height + gap > b.y;

// 标签完整落入安全区；先就近向上避让，再尝试横向及下方位置，无解不强行堆叠。
export function placeLabel(
  anchor: { x: number; y: number },
  size: { width: number; height: number },
  safe: LabelRect,
  occupied: LabelRect[],
  gap: number,
): LabelRect | null {
  if (size.width > safe.width || size.height > safe.height) return null;
  const x = THREE.MathUtils.clamp(
    anchor.x - size.width / 2,
    safe.x,
    safe.x + safe.width - size.width,
  );
  const preferredY = THREE.MathUtils.clamp(
    anchor.y - size.height - gap,
    safe.y,
    safe.y + safe.height - size.height,
  );
  const row = size.height + gap;
  const columns = [x, x - size.width - gap, x + size.width + gap];
  const rows = [preferredY];
  for (let offset = row; offset <= safe.height + row; offset += row)
    rows.push(preferredY - offset, preferredY + offset);
  for (const y of rows)
    for (const candidateX of columns) {
      const candidate = { x: candidateX, y, ...size };
      if (
        candidate.x < safe.x ||
        y < safe.y ||
        candidate.x + size.width > safe.x + safe.width ||
        y + size.height > safe.y + safe.height
      )
        continue;
      if (!occupied.some((rect) => overlaps(candidate, rect, gap))) return candidate;
    }
  return null;
}

// 正交投影沿相机射线判遮挡，不以“相机位置到锚点”的透视射线替代。
export function isAnchorOccluded(
  id: string,
  point: THREE.Vector3,
  camera: THREE.Camera,
  meshes: THREE.Mesh[],
  raycaster = new THREE.Raycaster(),
): boolean {
  const projected = point.clone().project(camera);
  raycaster.setFromCamera(new THREE.Vector2(projected.x, projected.y), camera);
  const anchorDistance = point.clone().sub(raycaster.ray.origin).dot(raycaster.ray.direction);
  const floorId = id.startsWith('floor_') ? id.slice('floor_'.length) : null;
  return raycaster.intersectObjects(meshes, false).some((hit) => {
    if (hit.distance >= anchorDistance - 0.5 || !isObjectVisible(hit.object)) return false;
    // 锚点允许嵌在自身屋顶或楼层；只由其他建筑/楼层遮挡它。
    if (floorId ? hit.object.userData.floorId === floorId : hit.object.userData.objectId === id)
      return false;
    const material = (hit.object as THREE.Mesh).material;
    return (Array.isArray(material) ? material : [material]).some(
      (m) => m.visible && (!m.transparent || m.opacity >= 0.5),
    );
  });
}

export function createLabelController(
  camera: THREE.Camera,
  model: THREE.Group,
  anchors: Map<string, THREE.Object3D>,
  labels: Map<string, HTMLButtonElement>,
  host: HTMLElement,
) {
  const world = new THREE.Vector3(),
    projected = new THREE.Vector3();
  const raycaster = new THREE.Raycaster();
  const meshes: THREE.Mesh[] = [];
  const buildingIds = new Set<string>(regions.map((region) => region.id));
  model.traverse((object) => {
    if (
      object instanceof THREE.Mesh &&
      buildingIds.has(object.userData.objectId) &&
      !object.userData.zoneId
    )
      meshes.push(object);
  });
  const viewport = host.closest('.viewport');
  const labelsRoot = host.querySelector('.scene-labels');
  const leaderMap = new Map<string, HTMLElement>();
  const sizeCache = new Map<string, { width: number; height: number }>();
  const writtenCache = new Map<
    string,
    { visible: boolean; transform: string; left: string; height: string; rotate: string }
  >();
  let uiRects: LabelRect[] = [];
  let uiDirty = true;
  let lastLayoutKey = '';
  let lastScale = -1;
  // 监听 UI 结构变化以按需重测遮挡矩形；忽略标签自身和 style 属性，避免回流循环。
  const uiObserver =
    viewport && typeof MutationObserver !== 'undefined'
      ? new MutationObserver((records) => {
          if (records.some((record) => !labelsRoot || !labelsRoot.contains(record.target)))
            uiDirty = true;
        })
      : null;
  if (viewport && uiObserver)
    uiObserver.observe(viewport, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'data-zone'],
    });
  const measureUiRects = () => {
    const next: LabelRect[] = [];
    if (viewport) {
      const hostRect = host.getBoundingClientRect();
      viewport
        .querySelectorAll<HTMLElement>(
          '.top-nav,.scene-toolbar,.scene-tools,.floor-notice,.tour-caption,.detail-drawer,.performance-panel,.dialog-backdrop',
        )
        .forEach((element) => {
          const rect = element.getBoundingClientRect();
          if (rect.width && rect.height)
            next.push({
              x: rect.left - hostRect.left,
              y: rect.top - hostRect.top,
              width: rect.width,
              height: rect.height,
            });
        });
    }
    uiRects = next;
    uiDirty = false;
  };
  const setHidden = (id: string, label: HTMLButtonElement) => {
    const prev = writtenCache.get(id);
    if (prev && !prev.visible) return;
    label.style.visibility = 'hidden';
    if (prev) prev.visible = false;
    else writtenCache.set(id, { visible: false, transform: '', left: '', height: '', rotate: '' });
  };
  return {
    update(p: SceneProps) {
      const { scale, labels: safe } = p.layout;
      const layoutKey = `${p.layout.width}/${p.layout.height}/${scale}`;
      if (layoutKey !== lastLayoutKey) {
        lastLayoutKey = layoutKey;
        uiDirty = true;
      }
      if (scale !== lastScale) {
        lastScale = scale;
        sizeCache.clear();
      }
      // 读阶段：先一次性更新 UI 障碍矩形和缺失的标签尺寸，避免与样式写入交替触发布局回流。
      if (uiDirty) measureUiRects();
      const occupied: LabelRect[] = uiRects.slice();
      for (const [id] of anchors) {
        if (sizeCache.has(id)) continue;
        const label = labels.get(id);
        if (!label) continue;
        const width = label.offsetWidth;
        const height = label.offsetHeight;
        if (width && height) sizeCache.set(id, { width, height });
      }
      // 计算阶段：投影、射线遮挡剔除与安全区避让。
      model.updateWorldMatrix(true, true);
      const priority = (id: string) => (id === p.selected || id === `floor_${p.floor}` ? 1 : 0);
      const ordered = [...anchors].sort(([a], [b]) => priority(b) - priority(a));
      const placements: {
        id: string;
        label: HTMLButtonElement;
        placement: LabelRect | null;
        anchorX: number;
        anchorY: number;
      }[] = [];
      for (const [id, anchor] of ordered) {
        const label = labels.get(id);
        if (!label) continue;
        const floorLabel = id.startsWith('floor_');
        const permitted =
          p.mode === 'floor' ? floorLabel && (!p.zone || id === `floor_${p.floor}`) : !floorLabel;
        if (!permitted || !isObjectVisible(anchor)) {
          placements.push({ id, label, placement: null, anchorX: 0, anchorY: 0 });
          continue;
        }
        anchor.getWorldPosition(world);
        projected.copy(world).project(camera);
        if (
          projected.z < -1 ||
          projected.z > 1 ||
          Math.abs(projected.x) >= 1 ||
          Math.abs(projected.y) >= 1
        ) {
          placements.push({ id, label, placement: null, anchorX: 0, anchorY: 0 });
          continue;
        }
        if (isAnchorOccluded(id, world, camera, meshes, raycaster)) {
          placements.push({ id, label, placement: null, anchorX: 0, anchorY: 0 });
          continue;
        }
        const anchorX = (projected.x * 0.5 + 0.5) * host.clientWidth;
        const anchorY = (-projected.y * 0.5 + 0.5) * host.clientHeight;
        // 引线端点也在窗口内，防止标签被夹回中央而引线穿过侧栏。
        if (
          anchorX < safe.x ||
          anchorX > safe.x + safe.width ||
          anchorY < safe.y ||
          anchorY > safe.y + safe.height
        ) {
          placements.push({ id, label, placement: null, anchorX: 0, anchorY: 0 });
          continue;
        }
        const size = sizeCache.get(id);
        const placement = size
          ? placeLabel({ x: anchorX, y: anchorY }, size, safe, occupied, 8 * scale)
          : null;
        placements.push({ id, label, placement, anchorX, anchorY });
        if (placement) occupied.push(placement);
      }
      // 写阶段：统一应用样式，值未变化时不写入 DOM。
      for (const { id, label, placement, anchorX, anchorY } of placements) {
        if (!placement) {
          setHidden(id, label);
          continue;
        }
        const { x, y, width, height } = placement;
        const transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`;
        const dx = anchorX - (x + width / 2);
        const dy = anchorY - (y + height);
        const left = `${(width / 2).toFixed(1)}px`;
        const leaderHeight = `${Math.hypot(dx, dy).toFixed(1)}px`;
        const rotate = `rotate(${Math.atan2(-dx, dy).toFixed(4)}rad)`;
        let leader = leaderMap.get(id);
        if (!leader) {
          leader = label.querySelector<HTMLElement>('i') ?? undefined;
          if (leader) leaderMap.set(id, leader);
        }
        const prev = writtenCache.get(id);
        if (!prev || prev.transform !== transform) label.style.transform = transform;
        if (leader) {
          if (!prev || prev.left !== left) leader.style.left = left;
          if (!prev || prev.height !== leaderHeight) leader.style.height = leaderHeight;
          if (!prev || prev.rotate !== rotate) {
            leader.style.transformOrigin = 'top center';
            leader.style.transform = rotate;
          }
        }
        if (!prev || !prev.visible) label.style.visibility = 'visible';
        if (prev) {
          prev.visible = true;
          prev.transform = transform;
          prev.left = left;
          prev.height = leaderHeight;
          prev.rotate = rotate;
        } else {
          writtenCache.set(id, {
            visible: true,
            transform,
            left,
            height: leaderHeight,
            rotate,
          });
        }
      }
    },
    dispose() {
      uiObserver?.disconnect();
      leaderMap.clear();
      sizeCache.clear();
      writtenCache.clear();
      uiRects = [];
    },
  };
}
