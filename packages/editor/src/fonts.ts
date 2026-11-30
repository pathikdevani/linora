// URLs of the bundled Inter (ADR 0014), resolved by Vite from @linorahq/doc's "./fonts/*" export. Browser
// builds only: Node tests never import this module.
import regular from '@linorahq/doc/fonts/Inter-Regular.woff2?url';
import bold from '@linorahq/doc/fonts/Inter-Bold.woff2?url';

export const BUNDLED_FONT_URLS = { regular, bold };
