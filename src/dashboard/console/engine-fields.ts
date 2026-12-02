import { html } from 'lit';
import type { EngineDefaults } from '../../shared/protocol.js';

/**
 * The fields an engine's model and effort are set with, wherever they are set:
 * platform-wide on Settings, and for one repository on Repositories. A field
 * left empty is not set, and what is set elsewhere stands.
 */

/** The efforts there are to choose from, least first. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** A model, typed. Emptied, it is unset. */
export function modelInput(label: string, value: string | undefined, onChange: (v: string | undefined) => void, busy: boolean) {
  return html`
    <label class="console-field">
      <span>${label}</span>
      <input
        class="console-input" type="text" placeholder="platform default" autocomplete="off" spellcheck="false"
        ?disabled=${busy}
        .value=${value ?? ''}
        @change=${(e: Event) => { const v = (e.target as HTMLInputElement).value.trim(); onChange(v || undefined); }}
      >
    </label>`;
}

/** An effort, chosen. "platform default" is unset. */
export function effortSelect(label: string, value: string | undefined, onChange: (v: string | undefined) => void, busy: boolean) {
  return html`
    <label class="console-field">
      <span>${label}</span>
      <select
        class="console-input"
        ?disabled=${busy}
        .value=${value ?? ''}
        @change=${(e: Event) => { const v = (e.target as HTMLSelectElement).value; onChange(v || undefined); }}
      >
        <option value="">platform default</option>
        ${EFFORTS.map((e) => html`<option value="${e}" ?selected=${value === e}>${e}</option>`)}
      </select>
    </label>`;
}

/** Engine defaults with one field set to `value`, or unset when it is empty. */
export function withEngineDefault(defaults: EngineDefaults, field: keyof EngineDefaults, value: string | undefined): EngineDefaults {
  const next: Record<string, unknown> = { ...defaults };
  if (value !== undefined && value !== '') next[field] = value;
  else delete next[field];
  return next as EngineDefaults;
}
