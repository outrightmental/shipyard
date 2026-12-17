import { svg, type SVGTemplateResult } from 'lit';
import { MARK_PATH, MARK_RED } from './mark.js';

/**
 * The console's icons: sixteen-unit line drawings in the ink of whatever
 * holds them (`currentColor`), so none brings a colour of its own. The mark
 * alone keeps its own red.
 */
const icon = (body: SVGTemplateResult): SVGTemplateResult => svg`
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const icons = {
  /** The dashboard: rings, as the engines are drawn on the field. */
  dashboard: () => icon(svg`<circle cx="5.2" cy="5.6" r="3"/><circle cx="11.6" cy="10.6" r="2.2"/><path d="M9.4 3.4h4.2M2.4 11h4.4M2.4 13.4h3"/>`),
  /** The fleet: machines side by side. */
  fleet: () => icon(svg`<rect x="1.6" y="3" width="5.4" height="4.2" rx="1"/><rect x="9" y="3" width="5.4" height="4.2" rx="1"/><rect x="5.3" y="9.6" width="5.4" height="4.2" rx="1"/><path d="M3.2 5.1h.01M10.6 5.1h.01M6.9 11.7h.01"/>`),
  /** Repositories: a branch. */
  repositories: () => icon(svg`<circle cx="4.4" cy="3.6" r="1.6"/><circle cx="4.4" cy="12.4" r="1.6"/><circle cx="11.6" cy="5.4" r="1.6"/><path d="M4.4 5.2v5.6M11.6 7c0 2.6-3.2 2.4-7.2 3.8"/>`),
  /**
   * An optional override: sliders, each set off from where it rests. Its
   * knobs are drawn apart (`console-override-knob`) so that a lit override
   * can fill them.
   */
  override: () => icon(svg`<path d="M2.4 4.4h2.6M8.2 4.4h5.4M2.4 11.6h6.6M12.2 11.6h1.4"/><circle class="console-override-knob" cx="6.6" cy="4.4" r="1.6"/><circle class="console-override-knob" cx="10.6" cy="11.6" r="1.6"/>`),
  /** Settings: sliders. */
  settings: () => icon(svg`<circle cx="5.4" cy="4" r="1.5"/><circle cx="10.6" cy="8" r="1.5"/><circle cx="7" cy="12" r="1.5"/><path d="M2.4 4h1.5M6.9 4h6.7M2.4 8h6.7M12.1 8h1.5M2.4 12h3.1M8.5 12h5.1"/>`),
  chevronLeft: () => icon(svg`<path d="M9.8 3.6 5.4 8l4.4 4.4"/>`),
  chevronRight: () => icon(svg`<path d="M6.2 3.6 10.6 8l-4.4 4.4"/>`),
  signOut: () => icon(svg`<path d="M6.4 2.6H3.6a1 1 0 0 0-1 1v8.8a1 1 0 0 0 1 1h2.8M10.2 5.2 13 8l-2.8 2.8M13 8H6.4"/>`),
  copy: () => icon(svg`<rect x="5.4" y="5.4" width="8" height="8" rx="1.2"/><path d="M10.6 5.4V3.6a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h1.8"/>`),
  /**
   * The mark: the Mental Roger (mark.ts). The one drawing here that brings a
   * colour of its own, its red, rather than taking the ink around it.
   */
  mark: () => svg`
    <svg viewBox="0 0 793.7 793.7" fill=${MARK_RED} aria-hidden="true"><path d=${MARK_PATH}/></svg>`,
};
