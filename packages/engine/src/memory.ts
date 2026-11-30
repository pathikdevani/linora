// Engine memory accounting (ADR 0024 "Measurement"): typed-array bytes by part plus GPU bytes from the
// renderer's bufferData/texImage2D sizes. `tools/bench/run.ts --memory` reads it as
// `editor.engine.memoryReport()` (and `doc.memoryReport()` for the doc's columns, the only node copy).

import type { DocCore } from '@linorahq/shared';
import type { Emitter } from './derive.ts';
import type { Renderer } from './renderer.ts';
import type { RenderScene } from './scene.ts';

export interface EngineMemoryReport {
  /** Live nodes excluding the page root. */
  nodes: number;
  /** Instances in paint order (including hidden holes). */
  prims: number;
  capacity: { prims: number; objects: number; chunks: number };
  /**
   * CPU bytes by part: primStart (Int32 per node), selection (bitset + list + remote slots),
   * chunkMeta (bounds, sub-area, big indexes, counts, group masks, anchors), scratch (fixed-size
   * staging and draw lists). No instance, flag or LOD copies exist on the CPU since E1.
   */
  cpu: Record<string, number>;
  /** GPU bytes by part: instances, instanceFlags, impostors, impostorFlags, quad, atlas. */
  gpu: Record<string, number>;
  cpuBytes: number;
  gpuBytes: number;
  /** Layer names live in the doc since E1 (kept for report compatibility). */
  names: { entries: number; chars: number };
}

const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);

export function engineMemoryReport(scene: RenderScene, renderer: Renderer, em: Emitter, doc: DocCore | null): EngineMemoryReport {
  const cpu = scene.memoryParts();
  for (const [k, v] of Object.entries(renderer.memoryParts())) cpu[k] = (cpu[k] ?? 0) + v;
  cpu.scratch = (cpu.scratch ?? 0) + em.bytes();
  const gpu: Record<string, number> = { ...renderer.gpuBytes };
  return {
    nodes: doc ? doc.nodeCount - 1 : 0,
    prims: scene.primCount,
    capacity: { prims: scene.primCap, objects: scene.nodeCap, chunks: scene.chunkCap },
    cpu,
    gpu,
    cpuBytes: sum(cpu),
    gpuBytes: sum(gpu),
    names: { entries: 0, chars: 0 },
  };
}
