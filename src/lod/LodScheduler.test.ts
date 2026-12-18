import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Cesium from 'cesium';
import { LodScheduler, type LodClient } from './LodScheduler';
import type { LodTree } from './selectNodes';

// Its render states need a WebGL context's limits; nothing here draws.
vi.mock('../renderer/HqSplatRenderer', () => ({ HqSplatRenderer: class {} }));

function fakeViewer() {
  const camera = {
    positionWC: new Cesium.Cartesian3(0, 0, 30),
    directionWC: new Cesium.Cartesian3(0, 0, -1),
    upWC: new Cesium.Cartesian3(0, 1, 0),
    frustum: new Cesium.PerspectiveFrustum({
      fov: Cesium.Math.toRadians(60),
      aspectRatio: 1,
      near: 1,
      far: 1e9,
    }),
    moveEnd: new Cesium.Event(),
  };
  const scene = {
    camera,
    preRender: new Cesium.Event(),
    canvas: { clientHeight: 1000 },
    requestRender: vi.fn(),
    primitives: { add: vi.fn(), remove: vi.fn() },
  };
  return { scene, camera, isDestroyed: () => false } as unknown as Cesium.Viewer;
}

const leaf: LodTree<string> = {
  root: 'r',
  points: () => 10,
  sphere: () => new Cesium.BoundingSphere(new Cesium.Cartesian3(0, 0, 0), 5),
  children: () => [],
};

function client(visible = true): LodClient<string> & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    tree: leaf,
    calls,
    applySelection: (selected) => calls.push(selected),
    isVisible: () => visible,
  };
}

const options = { sseThreshold: 16, maxVisibleNodes: 100, maxPoints: 1000 };

describe('LodScheduler', () => {
  it('hands every registered client its selection in one pass', () => {
    const scheduler = new LodScheduler(fakeViewer(), options);
    const a = client();
    const b = client();
    scheduler.add(a);
    scheduler.add(b);

    scheduler.update();

    expect(a.calls).toEqual([['r']]);
    expect(b.calls).toEqual([['r']]);
  });

  it('skips a hidden client, leaving its last selection alone', () => {
    const scheduler = new LodScheduler(fakeViewer(), options);
    const hidden = client(false);
    scheduler.add(hidden);

    scheduler.update();

    expect(hidden.calls).toEqual([]);
  });

  it('stops driving a client once it is removed', () => {
    const scheduler = new LodScheduler(fakeViewer(), options);
    const a = client();
    const remove = scheduler.add(a);
    remove();

    scheduler.update();

    expect(a.calls).toEqual([]);
  });

  it('runs a pass on moveEnd and stops listening after destroy', () => {
    const viewer = fakeViewer();
    const scheduler = new LodScheduler(viewer, options);
    const a = client();
    scheduler.add(a);

    viewer.camera.moveEnd.raiseEvent();
    scheduler.destroy();
    viewer.camera.moveEnd.raiseEvent();
    viewer.scene.preRender.raiseEvent();

    expect(a.calls).toHaveLength(1);
  });
});

describe('LodScheduler.workerPool', () => {
  /** Stands in for the global `Worker` the inlined decode worker constructs. */
  class FakeWorker {
    static created: FakeWorker[] = [];
    terminated = false;
    constructor() {
      FakeWorker.created.push(this);
    }
    postMessage(): void {}
    addEventListener(): void {}
    terminate(): void {
      this.terminated = true;
    }
  }

  beforeEach(() => {
    FakeWorker.created = [];
    vi.stubGlobal('Worker', FakeWorker);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('spawns `concurrency` workers on first use, once, however often the pool is asked for', () => {
    const scheduler = new LodScheduler(fakeViewer(), { ...options, concurrency: 3 });
    expect(FakeWorker.created).toHaveLength(0); // a scheduler with only non-COPC clients needs none

    const pool = scheduler.workerPool;

    expect(scheduler.workerPool).toBe(pool);
    expect(FakeWorker.created).toHaveLength(3);
  });

  it('defaults to 5 workers', () => {
    void new LodScheduler(fakeViewer(), options).workerPool;

    expect(FakeWorker.created).toHaveLength(5);
  });

  it('terminates its workers on destroy()', async () => {
    const scheduler = new LodScheduler(fakeViewer(), options);
    const pool = scheduler.workerPool;

    scheduler.destroy();

    expect(FakeWorker.created.every((worker) => worker.terminated)).toBe(true);
    await expect(pool.run('x')).rejects.toThrow(/destroy/);
  });

  it('spawns no worker for a pool first asked for after destroy()', async () => {
    const scheduler = new LodScheduler(fakeViewer(), options);
    scheduler.destroy();

    const pool = scheduler.workerPool;

    expect(FakeWorker.created).toHaveLength(0);
    await expect(pool.run('x')).rejects.toThrow(/destroy/);
  });
});

describe('LodScheduler.splats', () => {
  it('adds one renderer to the scene on first use and removes it on destroy()', () => {
    const viewer = fakeViewer();
    const scheduler = new LodScheduler(viewer, options);
    expect(viewer.scene.primitives.add).not.toHaveBeenCalled();

    const splats = scheduler.splats;

    expect(scheduler.splats).toBe(splats);
    expect(viewer.scene.primitives.add).toHaveBeenCalledTimes(1);
    expect(viewer.scene.primitives.add).toHaveBeenCalledWith(splats);

    scheduler.destroy();

    expect(viewer.scene.primitives.remove).toHaveBeenCalledWith(splats);
  });

  // The page's cleanup order: viewer.destroy() has already destroyed the renderer with the scene.
  it('leaves the scene alone when destroyed after its viewer', () => {
    let destroyed = false;
    const viewer = fakeViewer();
    Object.assign(viewer, { isDestroyed: () => destroyed });
    const scheduler = new LodScheduler(viewer, options);
    void scheduler.splats;

    destroyed = true;

    expect(() => scheduler.destroy()).not.toThrow();
    expect(viewer.scene.primitives.remove).not.toHaveBeenCalled();
  });

  it('never adds a renderer first asked for after destroy()', () => {
    const viewer = fakeViewer();
    const scheduler = new LodScheduler(viewer, options);
    scheduler.destroy();

    void scheduler.splats;

    expect(viewer.scene.primitives.add).not.toHaveBeenCalled();
  });
});
