// Tool picker (bottom of the stage). Re-renders only when the tool changes.

import { memo } from 'react';
import type { Editor, Tool } from '@linorahq/editor';
import { useStore } from '../shell/useStore.ts';
import { ICONS } from './icons.ts';

const GROUPS: { id: Tool; label: string; key: string }[][] = [
  [
    { id: 'move', label: 'Move', key: 'V' },
    { id: 'hand', label: 'Hand tool', key: 'H' },
  ],
  [{ id: 'frame', label: 'Frame', key: 'F' }],
  [
    { id: 'rect', label: 'Rectangle', key: 'R' },
    { id: 'ellipse', label: 'Ellipse', key: 'O' },
    { id: 'triangle', label: 'Polygon', key: '' },
    { id: 'star', label: 'Star', key: '' },
    { id: 'line', label: 'Line', key: 'L' },
    { id: 'arrow', label: 'Arrow', key: '⇧L' },
  ],
  [
    { id: 'pencil', label: 'Pencil', key: 'P' },
    { id: 'text', label: 'Text', key: 'T' },
  ],
];

export const Toolbar = memo(function Toolbar({ ed }: { ed: Editor }) {
  const tool = useStore(ed.store.tool);
  return (
    <div id="toolbar">
      {GROUPS.map((group, gi) => (
        <div key={gi} className="tb-group">
          {gi > 0 && <div className="tb-sep" />}
          {group.map((t) => (
            <button
              key={t.id}
              className={`tb-btn${t.id === tool ? ' active' : ''}`}
              title={t.key ? `${t.label} (${t.key})` : t.label}
              aria-label={t.label}
              aria-pressed={t.id === tool}
              onClick={() => ed.setTool(t.id)}
              dangerouslySetInnerHTML={{ __html: ICONS[t.id as keyof typeof ICONS] }}
            />
          ))}
        </div>
      ))}
    </div>
  );
});
