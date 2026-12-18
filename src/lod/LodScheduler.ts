import type * as Cesium from 'cesium';
import { selectAcross, type LodTree } from './selectNodes';
import { WorkerPool } from '../worker/WorkerPool';
import CopcWorker from '../worker/worker.ts?worker&inline';

export interface LodClient<N = unknown> {
  readonly tree: LodTree<N>;
  applySelection(selected: N[]): void;
  isVisible?(): boolean;
}

export interface LodSchedulerOptions {
  sseThreshold: number;
  maxVisibleNodes: number;
  maxPoints: number;
  intervalMs?: number;
  /** Workers in the decode pool shared by every `CopcDataSource` on this scheduler. Default `5`. */
  concurrency?: number;
}

export class LodScheduler {
  private readonly clients = new Set<LodClient>();
  private lastUpdate = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly removeListeners: (() => void)[];
  private pool: WorkerPool | undefined;
  private destroyed = false;

  constructor(
    private readonly viewer: Cesium.Viewer,
    private readonly options: LodSchedulerOptions,
  ) {
    this.removeListeners = [
      viewer.scene.preRender.addEventListener(() => this.onPreRender()),
      viewer.scene.camera.moveEnd.addEventListener(() => this.update()),
    ];
  }

  add(client: LodClient): () => void {
    this.clients.add(client);
    this.viewer.scene.requestRender();
    return () => {
      this.clients.delete(client);
    };
  }

  /**
   * The one decode pool of every `CopcDataSource` given this scheduler: a pool
   * per source is 5 workers per cloud, which runs a many-cloud page out of
   * memory. Built on first use, so a scheduler with no COPC client spawns nothing.
   */
  get workerPool(): WorkerPool {
    if (!this.pool) {
      // A load still in flight at destroy() asks afterwards: it gets a dead pool with no workers.
      this.pool = new WorkerPool(
        () => new CopcWorker(),
        this.destroyed ? 0 : (this.options.concurrency ?? 5),
      );
      if (this.destroyed) this.pool.destroy();
    }
    return this.pool;
  }

  update(): void {
    this.lastUpdate = performance.now();
    const clients = [...this.clients].filter((client) => client.isVisible?.() ?? true);
    if (clients.length === 0) return;

    const { scene } = this.viewer;
    const { sseThreshold, maxVisibleNodes, maxPoints } = this.options;
    const selections = selectAcross(
      clients.map((client) => client.tree),
      {
        camera: scene.camera,
        viewportHeight: scene.canvas.clientHeight,
        sseThreshold,
        maxVisibleNodes,
        maxPoints,
      },
    );
    clients.forEach((client, i) => client.applySelection(selections[i]));
  }

  destroy(): void {
    this.removeListeners.forEach((remove) => remove());
    clearTimeout(this.retryTimer);
    this.clients.clear();
    this.destroyed = true;
    this.pool?.destroy();
  }

  private onPreRender(): void {
    const wait = (this.options.intervalMs ?? 100) - (performance.now() - this.lastUpdate);
    if (wait <= 0) {
      this.update();
      return;
    }
    // requestRenderMode: a frame skipped by the throttle may be the last one, so ask for
    // another once the window closes.
    this.retryTimer ??= setTimeout(() => {
      this.retryTimer = undefined;
      if (!this.viewer.isDestroyed()) this.viewer.scene.requestRender();
    }, wait);
  }
}
