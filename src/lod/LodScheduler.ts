import type * as Cesium from 'cesium';
import { selectAcross, type LodTree } from './selectNodes';
import { WorkerPool } from '../worker/WorkerPool';
import { HqSplatRenderer } from '../renderer/HqSplatRenderer';
import CopcWorker from '../worker/worker.ts?worker&inline';

export interface LodClient<N = unknown> {
  readonly tree: LodTree<N>;
  applySelection(selected: N[]): void;
  isVisible?(): boolean;
  /** Points of every node it holds loaded, drawn or not. */
  residentPoints?(): number;
  /**
   * Visits each loaded node it is not drawing (all of them while hidden) with its points and the
   * `performance.now()` it was last selected at.
   */
  forEachEvictable?(visit: (node: N, points: number, lastSelected: number) => void): void;
  /** Frees a node `forEachEvictable` visited; selecting it again loads it again. */
  evict?(node: N): void;
}

export interface LodSchedulerOptions {
  sseThreshold: number;
  maxVisibleNodes: number;
  maxPoints: number;
  intervalMs?: number;
  /** Workers in the decode pool shared by every `CopcDataSource` on this scheduler. Default `5`. */
  concurrency?: number;
  /**
   * Bounds the points kept loaded across every client: past it, each pass frees the
   * least-recently-selected nodes no client draws, hidden and out-of-view clients included.
   * Unset, only each source's own `maxCacheNodes` / `maxCacheBytes` bound it.
   */
  maxCachePoints?: number;
}

export class LodScheduler {
  private readonly clients = new Set<LodClient>();
  private lastUpdate = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly removeListeners: (() => void)[];
  private pool: WorkerPool | undefined;
  private renderer: HqSplatRenderer | undefined;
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

  /**
   * The one splat renderer of every `hqSplats` source on this scheduler, added to the scene on
   * first use and removed by `destroy()`. A source hides its own nodes with its own `show`; this
   * renderer's `show`, `edl` and `depthDilate` act on all of them.
   */
  get splats(): HqSplatRenderer {
    if (!this.renderer) {
      this.renderer = new HqSplatRenderer();
      // A load still in flight at destroy() asks afterwards: it gets a renderer that is never drawn.
      if (!this.destroyed) this.viewer.scene.primitives.add(this.renderer);
    }
    return this.renderer;
  }

  update(): void {
    this.lastUpdate = performance.now();
    const clients = [...this.clients].filter((client) => client.isVisible?.() ?? true);
    if (clients.length > 0) this.select(clients);
    this.evictOverBudget();
  }

  private select(clients: LodClient[]): void {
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

  private evictOverBudget(): void {
    const budget = this.options.maxCachePoints;
    if (budget === undefined) return;
    let resident = 0;
    for (const client of this.clients) resident += client.residentPoints?.() ?? 0;
    if (resident <= budget) return;

    const evictable: { client: LodClient; node: unknown; points: number; lastSelected: number }[] =
      [];
    for (const client of this.clients) {
      client.forEachEvictable?.((node, points, lastSelected) =>
        evictable.push({ client, node, points, lastSelected }),
      );
    }
    // Nodes of one pass share a time and are visited parents first; walking a stable descending
    // sort from its end frees the oldest first and, within a pass, children before their parents.
    evictable.sort((a, b) => b.lastSelected - a.lastSelected);
    for (let i = evictable.length - 1; i >= 0 && resident > budget; i--) {
      const { client, node, points } = evictable[i];
      client.evict?.(node);
      resident -= points;
    }
  }

  destroy(): void {
    this.removeListeners.forEach((remove) => remove());
    clearTimeout(this.retryTimer);
    this.clients.clear();
    this.destroyed = true;
    this.pool?.destroy();
    // viewer.destroy() already destroyed it with the rest of the scene's primitives.
    if (this.renderer && !this.viewer.isDestroyed())
      this.viewer.scene.primitives.remove(this.renderer);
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
