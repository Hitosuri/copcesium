import * as Cesium from 'cesium';
import {
  compositeFragmentShaderSource,
  depthDilateFragmentShaderSource,
  fragmentShaderSource,
  vertexShaderSource,
} from './shaders';
import type { PointCloudPrimitive } from './PointCloudPrimitive';

// Cesium's renderer internals have no public type declarations; only the
// members this file uses are declared here.
interface CesiumInternal {
  ClearCommand: new (opts: Record<string, unknown>) => Command;
  Framebuffer: new (opts: Record<string, unknown>) => Destroyable;
  Pass: { CESIUM_3D_TILE: unknown; OPAQUE: unknown };
  RenderState: { fromCache(opts: Record<string, unknown>): unknown };
  Sampler: new (opts: Record<string, unknown>) => unknown;
  ShaderProgram: {
    fromCache(opts: {
      context: unknown;
      vertexShaderSource: unknown;
      fragmentShaderSource: unknown;
      attributeLocations: Record<string, number>;
    }): Destroyable;
  };
  ShaderSource: new (opts: { defines: string[]; sources: string[] }) => unknown;
  Texture: new (opts: Record<string, unknown>) => Destroyable;
  TextureMagnificationFilter: { NEAREST: unknown };
  TextureMinificationFilter: { NEAREST: unknown };
  BlendEquation: { ADD: unknown };
  BlendFunction: { SOURCE_ALPHA: unknown; ONE: unknown };
}
const CesiumAny = Cesium as unknown as CesiumInternal;

interface Destroyable {
  destroy(): void;
}

interface Command {
  boundingVolume?: Cesium.BoundingSphere;
  pass: unknown;
}

interface Context {
  drawingBufferWidth: number;
  drawingBufferHeight: number;
  depthTexture: boolean;
  colorBufferFloat: boolean;
  colorBufferHalfFloat: boolean;
  createViewportQuadCommand(
    fragmentShaderSource: unknown,
    overrides: Record<string, unknown>,
  ): Command;
  readPixels(readState: {
    x: number;
    y: number;
    width: number;
    height: number;
    framebuffer: unknown;
  }): Float32Array | Uint16Array | Uint8Array;
}

function halfToFloat(h: number): number {
  const sign = h & 0x8000 ? -1 : 1;
  const exponent = (h >> 10) & 0x1f;
  const mantissa = h & 0x3ff;
  if (exponent === 0) return sign * mantissa * 2 ** -24;
  if (exponent === 31) return mantissa ? NaN : sign * Infinity;
  return sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
}

export interface SplatFrameState {
  context: unknown;
  commandList: unknown[];
  passes: { render: boolean };
}

export const SPLAT_ATTRIBUTE_LOCATIONS = {
  position: 0,
  color: 1,
  intensity: 2,
  classification: 3,
  elevation: 4,
  localPos: 5,
};

/**
 * Potree's HQ splatting (`HQSplatRenderer.js`) on Cesium draw commands: every node is drawn twice
 * into a private framebuffer - a depth pass that writes each splat's depth pushed back by two
 * radii, then an additive pass that depth-tests against it and accumulates falloff-weighted
 * colour - and a viewport quad divides the sum back out into the scene, carrying the depth along.
 *
 * The depth pass also writes each splat's un-pushed depth as colour: the scene depth the composite
 * emits comes from there, so `scene.pickPosition` and depth-tested geometry land on the visible
 * surface instead of two radii behind it.
 *
 * Meant for `scene.logarithmicDepthBuffer = true` (the default), which is a single depth frustum.
 * Without it Cesium splits the scene into depth slabs and the pushed-back splats straddle the
 * seams.
 *
 * One renderer can draw the nodes of many sources (`LodScheduler.splats`): its targets and
 * full-screen passes are paid once, and each node's `layer.show` hides that node's source alone.
 */
export class HqSplatRenderer {
  readonly depthShaderProgram = new Map<unknown, Destroyable>();
  readonly attributeShaderProgram = new Map<unknown, Destroyable>();
  readonly depthRenderState = CesiumAny.RenderState.fromCache({
    depthTest: { enabled: true },
    depthMask: true,
  });
  readonly attributeRenderState = CesiumAny.RenderState.fromCache({
    depthTest: { enabled: true },
    depthMask: false,
    blending: {
      enabled: true,
      equationRgb: CesiumAny.BlendEquation.ADD,
      equationAlpha: CesiumAny.BlendEquation.ADD,
      functionSourceRgb: CesiumAny.BlendFunction.SOURCE_ALPHA,
      functionSourceAlpha: CesiumAny.BlendFunction.SOURCE_ALPHA,
      functionDestinationRgb: CesiumAny.BlendFunction.ONE,
      functionDestinationAlpha: CesiumAny.BlendFunction.ONE,
    },
  });

  /** What the last frame drew. */
  readonly stats = { nodes: 0, points: 0, byDepth: [] as { nodes: number; points: number }[] };

  /** Eye-dome lighting (potree's defaults). `strength` 0 turns it off. */
  readonly edl = { strength: 0, radius: 1.4 };

  /** Fills the scene depth between splats, so gaps stop reading as the terrain behind them. `radius` 0 turns it off. */
  readonly depthDilate = { radius: 0 };

  show = true;

  private readonly _nodes = new Set<PointCloudPrimitive>();
  private _framebuffer: Destroyable | null = null;
  private _depthFramebuffer: Destroyable | null = null;
  private _color: Destroyable | null = null;
  private _frontDepth: Destroyable | null = null;
  private _depth: Destroyable | null = null;
  private _width = 0;
  private _height = 0;
  private _clear: Command | null = null;
  private _clearDepth: Command | null = null;
  private _composite: Command | null = null;
  private _dilate: Command | null = null;
  private _context: Context | null = null;
  private _destroyed = false;

  get framebuffer(): unknown {
    return this._framebuffer;
  }

  /**
   * Blended colour of the splats under drawing-buffer pixel (x, y), y down,
   * as 0..1 RGB, or `null` where none drew. Reads the last frame's
   * accumulation target, before EDL.
   */
  readColor(x: number, y: number): [number, number, number] | null {
    if (!this._framebuffer || !this._context) return null;
    const raw = this._context.readPixels({
      x: Math.round(x),
      y: this._height - 1 - Math.round(y),
      width: 1,
      height: 1,
      framebuffer: this._framebuffer,
    });
    const [r, g, b, a] =
      raw instanceof Uint16Array
        ? Array.from(raw, halfToFloat)
        : raw instanceof Uint8Array
          ? Array.from(raw, (v) => v / 255)
          : Array.from(raw);
    if (!(a > 0)) return null;
    return [r / a, g / a, b / a];
  }

  get depthFramebuffer(): unknown {
    return this._depthFramebuffer;
  }

  add(node: PointCloudPrimitive): void {
    this._nodes.add(node);
  }

  remove(node: PointCloudPrimitive): void {
    this._nodes.delete(node);
  }

  shaderPrograms(context: unknown): { depth: Destroyable; attribute: Destroyable } {
    let depth = this.depthShaderProgram.get(context);
    let attribute = this.attributeShaderProgram.get(context);

    if (!depth) {
      depth = CesiumAny.ShaderProgram.fromCache({
        context,
        vertexShaderSource: new CesiumAny.ShaderSource({
          defines: ['HQ_DEPTH_PASS'],
          sources: [vertexShaderSource],
        }),
        fragmentShaderSource: new CesiumAny.ShaderSource({
          defines: ['HQ_DEPTH_PASS', 'LOG_DEPTH_READ_ONLY'],
          sources: [fragmentShaderSource],
        }),
        attributeLocations: SPLAT_ATTRIBUTE_LOCATIONS,
      });
      this.depthShaderProgram.set(context, depth);
    }

    if (!attribute) {
      attribute = CesiumAny.ShaderProgram.fromCache({
        context,
        vertexShaderSource,
        fragmentShaderSource: new CesiumAny.ShaderSource({
          defines: ['HQ_WEIGHTED', 'LOG_DEPTH_READ_ONLY'],
          sources: [fragmentShaderSource],
        }),
        attributeLocations: SPLAT_ATTRIBUTE_LOCATIONS,
      });
      this.attributeShaderProgram.set(context, attribute);
    }

    return { depth, attribute };
  }

  // Called by PrimitiveCollection every frame.
  update(frameState: SplatFrameState): void {
    if (this._destroyed || !this.show || !frameState.passes.render) return;

    const context = frameState.context as Context;
    this._context = context;
    const shown: PointCloudPrimitive[] = [];
    for (const node of this._nodes) {
      if (node.show && node.layer?.show !== false && !node.isDestroyed()) shown.push(node);
    }
    if (shown.length === 0) {
      this.stats.nodes = this.stats.points = 0;
      this.stats.byDepth = [];
      return;
    }

    this._ensureTargets(context);

    const spheres: Cesium.BoundingSphere[] = [];
    const depthCommands: unknown[] = [];
    const attributeCommands: unknown[] = [];
    let points = 0;
    const byDepth: { nodes: number; points: number }[] = [];

    for (const node of shown) {
      const commands = node.splatCommands(context, this);
      if (!commands) continue;

      depthCommands.push(commands.depth);
      attributeCommands.push(commands.attribute);
      spheres.push(node.boundingSphere);
      points += node.pointCount;
      const bucket = (byDepth[node.depth] ??= { nodes: 0, points: 0 });
      bucket.nodes++;
      bucket.points += node.pointCount;
    }

    this.stats.nodes = depthCommands.length;
    this.stats.points = points;
    this.stats.byDepth = byDepth;
    if (depthCommands.length === 0) return;

    const bounds = Cesium.BoundingSphere.fromBoundingSpheres(spheres);
    this._clear!.boundingVolume = bounds;
    this._clearDepth!.boundingVolume = bounds;
    this._composite!.boundingVolume = bounds;
    this._dilate!.boundingVolume = bounds;

    frameState.commandList.push(
      this._clear,
      this._clearDepth,
      ...depthCommands,
      ...attributeCommands,
      this._composite,
    );
    if (this.depthDilate.radius > 0) frameState.commandList.push(this._dilate);
  }

  private _ensureTargets(context: Context): void {
    const width = context.drawingBufferWidth;
    const height = context.drawingBufferHeight;
    if (this._framebuffer && width === this._width && height === this._height) return;

    this._destroyTargets();
    this._width = width;
    this._height = height;

    const sampler = new CesiumAny.Sampler({
      minificationFilter: CesiumAny.TextureMinificationFilter.NEAREST,
      magnificationFilter: CesiumAny.TextureMagnificationFilter.NEAREST,
    });
    // Weights sum well past 1, so the accumulation target has to be float
    // where the context can render into one; half float's 65504 ceiling is
    // well above any pixel's weight sum.
    const pixelDatatype = context.colorBufferHalfFloat
      ? Cesium.PixelDatatype.HALF_FLOAT
      : context.colorBufferFloat
        ? Cesium.PixelDatatype.FLOAT
        : Cesium.PixelDatatype.UNSIGNED_BYTE;

    this._color = new CesiumAny.Texture({
      context,
      width,
      height,
      pixelFormat: Cesium.PixelFormat.RGBA,
      pixelDatatype,
      sampler,
    });
    this._depth = new CesiumAny.Texture({
      context,
      width,
      height,
      pixelFormat: Cesium.PixelFormat.DEPTH_COMPONENT,
      pixelDatatype: Cesium.PixelDatatype.UNSIGNED_INT,
      sampler,
    });
    // czm_packDepth spreads the depth over four bytes, so this stays RGBA8 on
    // every context instead of needing a renderable float target.
    this._frontDepth = new CesiumAny.Texture({
      context,
      width,
      height,
      pixelFormat: Cesium.PixelFormat.RGBA,
      pixelDatatype: Cesium.PixelDatatype.UNSIGNED_BYTE,
      sampler,
    });
    this._framebuffer = new CesiumAny.Framebuffer({
      context,
      colorTextures: [this._color],
      depthTexture: this._depth,
      destroyAttachments: false,
    });
    this._depthFramebuffer = new CesiumAny.Framebuffer({
      context,
      colorTextures: [this._frontDepth],
      depthTexture: this._depth,
      destroyAttachments: false,
    });

    this._clear = new CesiumAny.ClearCommand({
      color: new Cesium.Color(0, 0, 0, 0),
      depth: 1,
      framebuffer: this._framebuffer,
      pass: CesiumAny.Pass.CESIUM_3D_TILE,
      owner: this,
    });
    this._clearDepth = new CesiumAny.ClearCommand({
      color: new Cesium.Color(1, 1, 1, 1),
      depth: 1,
      framebuffer: this._depthFramebuffer,
      pass: CesiumAny.Pass.CESIUM_3D_TILE,
      owner: this,
    });

    // The point vertex shader already encodes log depth, so the depth texture
    // holds final values; LOG_DEPTH_READ_ONLY stops Cesium from injecting a
    // second write over the composite's pass-through.
    const compositeSource = new CesiumAny.ShaderSource({
      defines: ['LOG_DEPTH_READ_ONLY'],
      sources: [compositeFragmentShaderSource],
    });
    this._composite = context.createViewportQuadCommand(compositeSource, {
      renderState: CesiumAny.RenderState.fromCache({
        depthTest: { enabled: true },
        depthMask: true,
      }),
      uniformMap: {
        u_splatColor: () => this._color,
        u_splatDepth: () => this._depth,
        u_splatFrontDepth: () => this._frontDepth,
        u_edlStrength: () => this.edl.strength,
        u_edlRadius: () => this.edl.radius,
      },
      owner: this,
    });
    // Same pass as Cesium3DTileset: it runs before OPAQUE and feeds globe depth, so
    // entity depthFailMaterial, clampToGround and pickPosition see the cloud like a mesh.
    this._composite.pass = CesiumAny.Pass.CESIUM_3D_TILE;

    const dilateSource = new CesiumAny.ShaderSource({
      defines: ['LOG_DEPTH_READ_ONLY'],
      sources: [depthDilateFragmentShaderSource],
    });
    this._dilate = context.createViewportQuadCommand(dilateSource, {
      renderState: CesiumAny.RenderState.fromCache({
        depthTest: { enabled: true },
        depthMask: true,
        colorMask: { red: false, green: false, blue: false, alpha: false },
      }),
      uniformMap: {
        u_splatFrontDepth: () => this._frontDepth,
        u_radius: () => this.depthDilate.radius,
      },
      owner: this,
    });
    // OPAQUE runs after GLOBE, so the globe has already drawn its colour and the masked write
    // only replaces the depth the camera controller and pickPosition read back.
    this._dilate.pass = CesiumAny.Pass.OPAQUE;
  }

  private _destroyTargets(): void {
    this._framebuffer?.destroy();
    this._depthFramebuffer?.destroy();
    this._color?.destroy();
    this._frontDepth?.destroy();
    this._depth?.destroy();
    this._framebuffer = this._depthFramebuffer = this._color = this._frontDepth = this._depth = null;
    this._clear = this._clearDepth = this._composite = this._dilate = null;
  }

  isDestroyed(): boolean {
    return this._destroyed;
  }

  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    this._destroyTargets();
    for (const sp of this.depthShaderProgram.values()) sp.destroy();
    for (const sp of this.attributeShaderProgram.values()) sp.destroy();
    this._nodes.clear();
    Cesium.destroyObject(this);
  }
}
