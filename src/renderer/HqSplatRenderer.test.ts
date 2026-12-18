import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as Cesium from 'cesium';
import type { PointCloudPrimitive } from './PointCloudPrimitive';

// The targets and commands need a live WebGL context; stub exactly the renderer internals
// `_ensureTargets` constructs, so what gets allocated and pushed can be counted.
const texture = vi.fn();
vi.mock('cesium', async (importOriginal) => {
  const actual = await importOriginal<typeof import('cesium')>();
  // Regular functions, not arrows: all of these are called with `new`.
  const object = (record?: () => void) =>
    vi.fn(function (this: Record<string, unknown>, opts: Record<string, unknown>) {
      record?.();
      Object.assign(this, opts, { destroy: vi.fn() });
    });
  return {
    ...actual,
    ClearCommand: object(),
    Framebuffer: object(),
    Texture: object(() => texture()),
    Sampler: object(),
    ShaderSource: object(),
    RenderState: { fromCache: vi.fn(() => ({})) },
    Pass: { CESIUM_3D_TILE: 'tile', OPAQUE: 'opaque' },
    BlendEquation: { ADD: 0 },
    BlendFunction: { SOURCE_ALPHA: 0, ONE: 1 },
    TextureMinificationFilter: { NEAREST: 0 },
    TextureMagnificationFilter: { NEAREST: 0 },
  };
});

const { HqSplatRenderer } = await import('./HqSplatRenderer');

const context = {
  drawingBufferWidth: 100,
  drawingBufferHeight: 50,
  colorBufferHalfFloat: true,
  createViewportQuadCommand: vi.fn(() => ({})),
};
const frame = () => ({ context, commandList: [] as unknown[], passes: { render: true } });

function node(layer: { show: boolean }, depth = 0) {
  const commands = { depth: { node: 'depth' }, attribute: { node: 'attribute' } };
  return {
    show: true,
    layer,
    depth,
    pointCount: 10,
    boundingSphere: new Cesium.BoundingSphere(new Cesium.Cartesian3(0, 0, 0), 1),
    commands,
    isDestroyed: () => false,
    splatCommands: () => commands,
  };
}

function setup() {
  const renderer = new HqSplatRenderer();
  const a = { show: true };
  const b = { show: true };
  const nodes = [node(a), node(a, 1), node(b), node(b, 1)];
  for (const n of nodes) renderer.add(n as unknown as PointCloudPrimitive);
  renderer.depthDilate.radius = 1;
  return { renderer, a, b, nodes };
}

describe('HqSplatRenderer shared by several sources', () => {
  beforeEach(() => vi.clearAllMocks());

  it('draws every source with one set of targets, one clear pair, one composite and one dilate', () => {
    const { renderer, nodes } = setup();

    const first = frame();
    renderer.update(first);
    renderer.update(frame());

    expect(texture).toHaveBeenCalledTimes(3); // colour, depth, front depth: once, not per source
    expect(first.commandList).toEqual([
      expect.objectContaining({ framebuffer: renderer.framebuffer }),
      expect.objectContaining({ framebuffer: renderer.depthFramebuffer }),
      ...nodes.map((n) => n.commands.depth),
      ...nodes.map((n) => n.commands.attribute),
      expect.objectContaining({ pass: 'tile' }),
      expect.objectContaining({ pass: 'opaque' }),
    ]);
    expect(renderer.stats).toMatchObject({ nodes: 4, points: 40 });
  });

  it("skips a hidden source's nodes and stats, and draws them again as soon as it shows", () => {
    const { renderer, a, nodes } = setup();

    a.show = false;
    const hidden = frame();
    renderer.update(hidden);

    expect(hidden.commandList).not.toContain(nodes[0]!.commands.depth);
    expect(hidden.commandList).toContain(nodes[2]!.commands.depth);
    expect(renderer.stats).toMatchObject({ nodes: 2, points: 20 });

    a.show = true;
    const shown = frame();
    renderer.update(shown);

    expect(shown.commandList).toContain(nodes[0]!.commands.attribute);
    expect(renderer.stats.nodes).toBe(4);
  });

  it('draws and counts nothing once every source is hidden', () => {
    const { renderer, a, b } = setup();
    renderer.update(frame());

    a.show = b.show = false;
    const empty = frame();
    renderer.update(empty);

    expect(empty.commandList).toEqual([]);
    expect(renderer.stats).toEqual({ nodes: 0, points: 0, byDepth: [] });
  });
});
