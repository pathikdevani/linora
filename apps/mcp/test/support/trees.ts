// Node-spec trees for speed tests and benches: a board frame of cards (frame + rect + 2 texts each).

export function cardTree(total: number, opts: { x?: number; y?: number } = {}): { nodes: unknown[]; count: number } {
  let count = 1;
  const board = { type: 'frame', ref: 'board', x: opts.x ?? 0, y: opts.y ?? -2000, width: 4000, height: 1600, children: [] as unknown[] };
  for (let i = 0; count < total; i++) {
    const card = { type: 'frame', name: `Card ${i}`, x: (i % 20) * 200, y: Math.floor(i / 20) * 160, width: 180, height: 140, cornerRadius: 12, children: [] as unknown[] };
    count++;
    const kids = [
      { type: 'rect', x: 12, y: 12, width: 156, height: 64, fill: '#E0E7FF', cornerRadius: 8 },
      { type: 'text', x: 12, y: 84, text: `Feature ${i}`, fontSize: 16, fontWeight: 700 },
      { type: 'text', x: 12, y: 108, text: 'Short description', fontSize: 12, fill: '#475569' },
    ];
    for (const k of kids) {
      if (count >= total) break;
      card.children.push(k);
      count++;
    }
    board.children.push(card);
  }
  return { nodes: [board], count };
}
