// @linorahq/engine: WebGL2 render engine. Owner: WP-E. Design: docs/architecture/render-engine.md.
// Allowed imports: docs/decisions/0002-layering-and-dependency-rules.md (enforced by tools/check-deps.mjs).
// E1: the engine is a derived cache of a DocCore (ADR 0024): instances are derived per chunk from the
// doc's columns and uploaded; no CPU copy of instance data.

export * from './engine.ts';
export * from './memory.ts';
export * from './prims.ts';
export { RenderScene } from './scene.ts';
export { Emitter, countOf, STAGE_CHUNKS, type GpuSink } from './derive.ts';
export { DocSync } from './sync.ts';
export { LARGE_SELECTION, RectQuery } from './query.ts';
export * from './renderer.ts';
export * from './camera.ts';
export * from './perf.ts';
export { FONT, FONT_PX, SDF_PAD, glyphIndex, loadBundledFont, type FontAtlas } from './font.ts';
export { VS, VS_REMOTE, fragmentShader } from './shaders.ts';
