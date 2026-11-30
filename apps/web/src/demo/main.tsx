// In-browser demo entry (demo.html, `npm run build:demo`, ADR 0404): the editor on local in-memory pages,
// for https://pathikdevani.github.io/linora/demo/. Static files only: no API probe, no realtime, no account
// screens, no requests beyond its own scripts, styles and fonts.

import '../style/editor.css';
import '../style/shell.css';
import './demo.css';
import { createRoot } from 'react-dom/client';
import { DemoApp } from './DemoApp.tsx';

createRoot(document.getElementById('root') as HTMLElement).render(<DemoApp />);
