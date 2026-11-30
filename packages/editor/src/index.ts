// @linorahq/editor: tools, commands, gestures, overlay; mountEditor(stage, session). Owner: WP-E.
// Design: docs/architecture/editor.md. Allowed imports: docs/decisions/0002-layering-and-dependency-rules.md.
// E1: every edit goes through the DocSession (ops, gestures, session undo); the engine renders the doc.
// Framework-free: no UI library here (the web app's React panels use the store API).

export * from './mount.ts';
export * from './editor.ts';
export * from './color.ts';
export { FRAME_PRESETS, type TextPropId } from './commands.ts';
export { layoutText, measureBox, caretPos, indexAt, selectionRects, type TextLayout, type TextStyle } from './text/layout.ts';
export { EditorStore, LayerTree, type Store, type SelectionProps, type PerfSnapshot, type LayersSnapshot, type ViewSnapshot, type HistorySnapshot, type UiSnapshot, type TextProps, type FrameProps } from './store.ts';
export { summarize, transformOps, zOrderOps, topMost, lineEnds, lineProps, type Summary, type ZMode } from './geometry.ts';
