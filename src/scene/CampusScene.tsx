// 场景容器负责 React 接口、加载、渲染调度与清理；相机、灯光、楼层和标签各自维护。
import { getViewportLayout } from '../layout';
import { createClickGesture } from './picking';
import { createAmbientController } from './ambient';
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import * as THREE from 'three';
import { SceneLoading, type LoadingPhase } from '../components/SceneLoading';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { regions, type RegionId } from '../data/model';
import type { Manifest, PerformanceSample, SceneProps, SceneHandle, SceneMode } from './types';
import { createCameraController } from './camera';
import { createLighting } from './lighting';
import { createFloorController } from './floors';
import { createLabelController } from './labels';
import { disposeModel, isObjectVisible } from './resources';
export type { PerformanceSample, SceneHandle, SceneMode } from './types';

export const CampusScene = forwardRef<SceneHandle, SceneProps>(function CampusScene(props, ref) {
  const host = useRef<HTMLDivElement>(null);
  const propsRef = useRef(props);
  // 动画循环只读取 React 已提交的属性，避免并发渲染把未提交状态带入场景。
  useLayoutEffect(() => {
    propsRef.current = props;
  });
  const api = useRef<SceneHandle | null>(null);
  const labels = useRef(new Map<string, HTMLButtonElement>());
  const [phase, setPhase] = useState<LoadingPhase>('resources');
  const [download, setDownload] = useState({ loaded: 0, total: 0 });
  const [ready, setReady] = useState(false);
  const [loadingVisible, setLoadingVisible] = useState(true);
  const dismissLoading = useCallback(() => setLoadingVisible(false), []);
  const [error, setError] = useState('');
  useImperativeHandle(
    ref,
    () => ({
      home: () => api.current?.home(),
      focus: (id) => api.current?.focus(id),
      zoom: (n) => api.current?.zoom(n),
    }),
    [],
  );

  useEffect(() => {
    const element = host.current!;
    let alive = true,
      raf = 0,
      model: THREE.Group | null = null;
    let controls: OrbitControls | null = null,
      manifest: Manifest | null = null;
    const started = performance.now();
    let loadMs = 0;
    let firstFrame = false;
    let scenePrepared = false;
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-200, 200, 120, -120, 1, 1800);
    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    });
    let dpr = Math.min(window.devicePixelRatio, 1.5);
    renderer.setPixelRatio(dpr);
    renderer.setClearColor('#e5f1fc', 0);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    element.appendChild(renderer.domElement);
    renderer.domElement.setAttribute('aria-label', '可旋转缩放的院区三维场景');
    const anchors = new Map<string, THREE.Object3D>();
    let lastMode: SceneMode | undefined;
    let lastFloor = '';
    let ambientController: ReturnType<typeof createAmbientController> | null = null;
    let floorController: ReturnType<typeof createFloorController> | null = null;
    let labelController: ReturnType<typeof createLabelController> | null = null;
    let tourLeg = -1,
      tourElapsed = 0;
    let lastLayout = '';
    const lighting = createLighting(scene, renderer, camera);
    const cameraController = createCameraController(
      camera,
      element,
      () => propsRef.current,
      () => ({
        manifest,
        controls,
        model,
        floorRoot: floorController?.root ?? null,
        floorGroups: floorController?.groups ?? new Map(),
      }),
    );
    let lastZone: SceneProps['zone'] = null;
    let pendingFocus: RegionId | null = null;
    api.current = {
      home: () => {
        pendingFocus = null;
        cameraController.reset();
      },
      focus: (id) => {
        pendingFocus = id;
      },
      zoom: cameraController.zoom,
    };
    const resize = () => {
      const width = element.clientWidth,
        height = element.clientHeight;
      if (!width || !height) return;
      dpr = Math.min(window.devicePixelRatio, 1.5);
      renderer.setPixelRatio(dpr);
      renderer.setSize(width, height);
      lighting.resize(width, height, dpr);
      const { scale } = getViewportLayout(width, height);
      // 扩展视口增加可见世界范围，保持建筑相对界面的比例。
      const halfH =
        Math.max(
          ((manifest?.camera.orthoHeight ?? 230) * height) / (1080 * scale),
          (380 * height) / width,
        ) / 2;
      camera.left = (-halfH * width) / height;
      camera.right = (halfH * width) / height;
      camera.top = halfH;
      camera.bottom = -halfH;
      camera.updateProjectionMatrix();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    const raycaster = new THREE.Raycaster(),
      pointer = new THREE.Vector2();
    const gesture = createClickGesture();
    const ownerDocument = renderer.domElement.ownerDocument;
    const onDown = (e: PointerEvent) => {
      gesture.down(e);
      cameraController.cancel();
      propsRef.current.onManualNavigation();
    };
    const onUp = (e: PointerEvent) => {
      if (!gesture.up(e) || !model) return;
      const rect = renderer.domElement.getBoundingClientRect();
      if (
        e.clientX < rect.left ||
        e.clientX >= rect.right ||
        e.clientY < rect.top ||
        e.clientY >= rect.bottom
      )
        return;
      pointer.set(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        (-(e.clientY - rect.top) / rect.height) * 2 + 1,
      );
      raycaster.setFromCamera(pointer, camera);
      for (const hit of raycaster.intersectObject(model, true)) {
        if (!isObjectVisible(hit.object)) continue;
        const id = hit.object.userData.objectId as RegionId;
        if (regions.some((r) => r.id === id)) {
          propsRef.current.onSelect(id);
          break;
        }
      }
    };
    const onMove = (e: PointerEvent) => {
      // 合并的移动采样也可能包含“拖远再返回”，不能只看最后一个坐标。
      for (const sample of e.getCoalescedEvents?.() ?? []) gesture.move(sample);
      gesture.move(e);
    };
    renderer.domElement.addEventListener('pointerdown', onDown);
    renderer.domElement.addEventListener('lostpointercapture', gesture.cancel);
    // 沿用OrbitControls的捕获机制，在文档上跟踪移出画布后的手势结束。
    ownerDocument.addEventListener('pointermove', onMove);
    ownerDocument.addEventListener('pointerup', onUp);
    ownerDocument.addEventListener('pointercancel', gesture.cancel);
    window.addEventListener('blur', gesture.clear);

    async function load() {
      try {
        const response = await fetch(`${import.meta.env.BASE_URL}scene/manifest.json`);
        if (!response.ok) throw new Error('场景清单读取失败');
        const data: Manifest = await response.json();
        if (!alive) return;
        const gltf = await new GLTFLoader().loadAsync(
          `${import.meta.env.BASE_URL}scene/${data.model}`,
          (event) => {
            if (!alive) return;
            setDownload({ loaded: event.loaded, total: event.total });
            if (event.total > 0 && event.loaded >= event.total) setPhase('scene');
          },
        );
        if (!alive) {
          disposeModel(gltf.scene);
          return;
        }
        setPhase('scene');
        manifest = data;
        model = gltf.scene;
        ambientController = createAmbientController(model, data.ambientLife);
        model.traverse((o) => {
          if (!(o instanceof THREE.Mesh)) return;
          lighting.prepareMesh(o);
        });
        floorController = createFloorController(model, data);
        for (const id of [...regions.map((r) => r.id), 'floor_f1', 'floor_f2']) {
          const node = model.getObjectByName(`anchor_${id}`);
          if (!node) throw new Error(`模型锚点缺失：${id}`);
          anchors.set(id, node);
        }
        labelController = createLabelController(camera, model, anchors, labels.current, element);
        scene.add(model);
        camera.position.fromArray(data.camera.position);
        controls = new OrbitControls(camera, renderer.domElement);
        controls.target.fromArray(data.camera.target);
        controls.enableDamping = true;
        controls.dampingFactor = 0.08;
        controls.enablePan = false;
        controls.minPolarAngle = Math.PI / 8;
        controls.maxPolarAngle = Math.PI / 2.25;
        controls.minZoom = 0.65;
        controls.maxZoom = 2.7;
        controls.autoRotateSpeed = 0.45;
        controls.update();
        resize();
        loadMs = performance.now() - started;
        scenePrepared = true;
        setPhase('ready');
      } catch (e) {
        if (alive) {
          setError(e instanceof Error ? e.message : '三维加载失败');
        }
      }
    }
    void load();
    // 灯光主题与业务时段独立，切换20:00不会覆盖用户选定的日间视图。
    let last = performance.now(),
      sampleStart = last,
      frames = 0;
    let frameTimes: number[] = [];
    let lastSample: PerformanceSample | null = null;
    let wasTrackingPerformance = false;
    let lastAzimuth = Number.NaN;

    const tick = (now: number) => {
      if (!alive) return;
      raf = requestAnimationFrame(tick);
      const dt = now - last;
      last = now;
      if (document.hidden) {
        frameTimes = [];
        frames = 0;
        sampleStart = now;
        return;
      }
      const p = propsRef.current;
      const changedMode = lastMode !== p.mode;
      const changedFloor = lastFloor !== p.floor;
      const changedZone = lastZone !== p.zone;
      lastZone = p.zone;
      const layoutKey = `${p.layout.width}/${p.layout.height}`;
      const changedLayout = lastLayout !== layoutKey;
      lastLayout = layoutKey;
      if (manifest && controls && model) {
        floorController?.update(p, dt);
        if (changedMode) {
          controls.autoRotate = p.mode === 'rotate';
          if (p.mode === 'tour') {
            tourElapsed = 0;
            tourLeg = -1;
          } else if (lastMode === 'floor') cameraController.reset();
          lastMode = p.mode;
        }
        if (p.mode === 'floor' && (changedMode || changedFloor || changedLayout || changedZone)) {
          cameraController.fitFloors();
          lastFloor = p.floor;
        }
        // 模式退出可能重置相机，待该状态完成后再消费本次区域选择。
        if (pendingFocus) {
          cameraController.focus(pendingFocus);
          pendingFocus = null;
        } else if (changedLayout && p.selected && (p.mode === 'region' || p.mode === 'tour'))
          cameraController.focus(p.selected, p.mode === 'tour');
        if (p.mode === 'tour') {
          tourElapsed += Math.min(dt, 50);
          const leg = Math.floor(tourElapsed / 5200) % manifest.tour.length;
          if (leg !== tourLeg) {
            tourLeg = leg;
            const id = manifest.tour[leg];
            p.onTourRegion(id);
            cameraController.focus(id, true);
          }
        }
      }
      ambientController?.update(Math.min(dt, 50) / 1000);
      cameraController.update(dt);
      controls?.update(Math.min(dt, 50) / 1000);
      if (controls && p.onAzimuth) {
        const azimuth = controls.getAzimuthalAngle();
        if (Number.isNaN(lastAzimuth) || Math.abs(azimuth - lastAzimuth) > 0.002) {
          lastAzimuth = azimuth;
          p.onAzimuth(azimuth);
        }
      }
      lighting.update(p);
      lighting.render();
      // 模型完成首帧渲染后再撤下遮罩，不用计时器伪造就绪。
      if (scenePrepared && model && controls && !firstFrame) {
        firstFrame = true;
        setReady(true);
      }
      labelController?.update(p);
      if (model && dt < 250) {
        frameTimes.push(dt);
        frames++;
      }
      const tracking = p.trackPerformance !== false;
      if (tracking && !wasTrackingPerformance && lastSample) p.onPerformance(lastSample);
      wasTrackingPerformance = tracking;
      if (model && now - sampleStart > 1500 && frames > 10) {
        const sorted = [...frameTimes].sort((a, b) => a - b);
        lastSample = {
          fps: Math.round((frames * 1000) / (now - sampleStart)),
          p95: Number(sorted[Math.floor(sorted.length * 0.95)].toFixed(1)),
          calls: renderer.info.render.calls,
          triangles: renderer.info.render.triangles,
          geometries: renderer.info.memory.geometries,
          textures: renderer.info.memory.textures,
          loadMs: Math.round(loadMs),
          dpr,
        };
        if (tracking) p.onPerformance(lastSample);
        frameTimes = [];
        frames = 0;
        sampleStart = now;
      }
    };
    raf = requestAnimationFrame(tick);
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      observer.disconnect();
      controls?.dispose();
      renderer.domElement.removeEventListener('pointerdown', onDown);
      renderer.domElement.removeEventListener('lostpointercapture', gesture.cancel);
      ownerDocument.removeEventListener('pointermove', onMove);
      ownerDocument.removeEventListener('pointerup', onUp);
      ownerDocument.removeEventListener('pointercancel', gesture.cancel);
      window.removeEventListener('blur', gesture.clear);
      gesture.clear();
      labelController?.dispose();
      if (model) disposeModel(model);
      lighting.dispose();
      renderer.dispose();
      renderer.domElement.remove();
      api.current = null;
    };
  }, []);

  return (
    <div className="campus-canvas" ref={host}>
      <div className="scene-labels">
        {regions.map((r) => (
          <button
            key={r.id}
            ref={(el) => {
              if (el) labels.current.set(r.id, el);
              else labels.current.delete(r.id);
            }}
            className={`scene-label ${r.id === props.selected ? 'selected' : ''} ${r.id === 'emergency' ? 'emergency' : ''}`}
            onClick={() => props.onSelect(r.id)}
            aria-pressed={r.id === props.selected}
          >
            <span>{r.number}</span>
            {r.name}
            <i />
          </button>
        ))}
        {(['f1', 'f2'] as const).map((id) => (
          <button
            key={id}
            ref={(el) => {
              if (el) labels.current.set(`floor_${id}`, el);
              else labels.current.delete(`floor_${id}`);
            }}
            className={`scene-label floor-label ${props.floor === id ? 'active' : ''}`}
            onClick={() => props.onFloorSelect(id)}
          >
            {id === 'f1' ? '1F' : '2F'} 示意
            <i />
          </button>
        ))}
      </div>
      {loadingVisible && (
        <SceneLoading
          phase={phase}
          downloaded={download.loaded}
          total={download.total}
          error={error}
          complete={ready}
          onExited={dismissLoading}
        />
      )}
    </div>
  );
});
