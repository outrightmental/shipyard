import { LitElement, html, nothing } from 'lit';
import type { EngineDefaults } from '../../shared/protocol.js';
import { errorLine, type Api } from './api.js';
import { effortSelect, modelInput, withEngineDefault } from './engine-fields.js';
import type { ConsoleView, FleetStore } from './fleet-store.js';

/**
 * Settings: how Shipyard runs, platform-wide.
 *
 * For now that is the engine defaults — the model and effort for each
 * development phase, for every repository that does not say otherwise on
 * Repositories.
 */
export class ShipyardSettings extends LitElement {
  static override properties = {
    store: { attribute: false },
    api: { attribute: false },
    _view: { state: true },
    _busy: { state: true },
    _error: { state: true },
  };

  store: FleetStore | null = null;
  api: Api | null = null;

  private _view: ConsoleView | null = null;
  private _busy: string | null = null;
  private _error: string | null = null;
  private _unsub: (() => void) | null = null;

  protected override createRenderRoot() { return this; }

  override connectedCallback() {
    super.connectedCallback();
    if (!this.store) return;
    this._view = this.store.view;
    this._unsub = this.store.subscribeView((view) => { this._view = view; });
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this._unsub?.();
    this._unsub = null;
  }

  /** Change something, saying so while it is under way and what went wrong if it does. */
  private async _run(what: string, action: () => Promise<void>) {
    if (this._busy) return;
    this._busy = what;
    this._error = null;
    try {
      await action();
      await this.store?.refresh();
    } catch (error) {
      this._error = errorLine(error);
    } finally {
      this._busy = null;
    }
  }

  // ── Engine defaults ─────────────────────────────────────────────────────────

  private _saveEngineDefaults(defaults: EngineDefaults, field: keyof EngineDefaults, value: string | undefined) {
    const next = withEngineDefault(defaults, field, value);
    void this._run('engine-defaults', () => this.api!.put('/engine-defaults', next));
  }

  private _engineDefaultsCard(view: ConsoleView) {
    const busy = this._busy !== null;
    const d = view.engineDefaults;
    const save = (field: keyof EngineDefaults) => (v: string | undefined) => this._saveEngineDefaults(d, field, v);
    return html`
      <section class="console-card" aria-label="Engine defaults">
        <header class="console-card-head"><h2>Engine defaults</h2></header>
        <p class="console-note">
          Platform-wide model and effort for each development phase. Per-repository settings override these. A
          machine's own <code>~/.shipyard/env.yaml</code> has no say in them.
        </p>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:0.5rem">
          ${modelInput('Initial model', d.initialModel, save('initialModel'), busy)}
          ${modelInput('Review model', d.reviewModel, save('reviewModel'), busy)}
          ${effortSelect('Initial effort', d.initialEffort, save('initialEffort'), busy)}
          ${effortSelect('Review effort', d.reviewEffort, save('reviewEffort'), busy)}
          ${modelInput('Describe model', d.describeModel, save('describeModel'), busy)}
        </div>
      </section>`;
  }

  override render() {
    const view = this._view;
    if (!view) return html``;
    if (!view.loaded) {
      // Until Shipyard is read, the engine defaults are not known: empty fields would read as "platform default".
      return view.error
        ? html`<div class="console-starting" role="status">Shipyard could not be read: ${view.error}</div>`
        : html`<div class="console-starting" role="status"><span class="console-spinner" aria-hidden="true"></span>Reading the fleet…</div>`;
    }
    return html`
      <div class="console-scroll">
        <header class="console-page-head">
          <div>
            <h1>Settings</h1>
            <p class="console-lede">How Shipyard runs, for every repository and every fleet member.</p>
          </div>
        </header>
        ${this._error ? html`<p class="console-banner" role="alert">${this._error}</p>` : nothing}
        ${this._engineDefaultsCard(view)}
      </div>`;
  }
}

customElements.define('shipyard-settings', ShipyardSettings);
