import { LitElement, html, nothing } from 'lit';
import { fleetNotices, type FleetNotice } from '../../shared/notices.js';
import { shortCommit } from '../../shared/release.js';
import '../components/shipyard-dashboard.js';
import type { Api } from './api.js';
import type { Auth } from './auth.js';
import './fleet-page.js';
import type { ConsoleView, FleetStore } from './fleet-store.js';
import { icons } from './icons.js';
import { browserStorage, forgetKeptRepositories } from './kept-repositories.js';
import './repos-page.js';
import './settings-page.js';

/** The console's pages, by the name each goes by in the address (`#/fleet`). */
export type Page = 'dashboard' | 'fleet' | 'repositories' | 'settings';

const PAGES: ReadonlyArray<{ id: Page; label: string; hint: string; icon: keyof typeof icons }> = [
  { id: 'dashboard', label: 'Dashboard', hint: 'Everything the fleet is working on', icon: 'dashboard' },
  { id: 'fleet', label: 'Fleet', hint: 'The machines that host coding agents', icon: 'fleet' },
  { id: 'repositories', label: 'Repositories', hint: 'What Shipyard is subscribed to, and who works each', icon: 'repositories' },
  { id: 'settings', label: 'Settings', hint: 'How Shipyard runs, platform-wide', icon: 'settings' },
];

/** Whether the menu is folded to its icons, kept for this browser. */
const NAV_KEY = 'shipyard.nav.collapsed';

/** The page an address names: `#/fleet` is Fleet, anything unknown is the dashboard. */
export function pageOf(hash: string): Page {
  const name = hash.replace(/^#\/?/, '').split('?')[0];
  return PAGES.some((page) => page.id === name) ? name as Page : 'dashboard';
}

/** The fleet member an address points at (`#/fleet?member=m_1`), or null. */
export function memberOf(hash: string): string | null {
  const query = hash.split('?')[1];
  if (query === undefined) return null;
  return new URLSearchParams(query).get('member') || null;
}

/** How many notices each page's item in the menu counts: where each is put right. */
export function noticeCounts(notices: readonly FleetNotice[]): Record<Page, number> {
  const counts: Record<Page, number> = { dashboard: 0, fleet: 0, repositories: 0, settings: 0 };
  for (const notice of notices) {
    switch (notice.kind) {
      case 'no-fleet':
      case 'member-offline':
      case 'member-note':
        counts.fleet += 1;
        break;
      default:
        counts.repositories += 1;
    }
  }
  return counts;
}

/**
 * The console: a menu down the left-hand edge that folds to its icons, and
 * the page beside it.
 *
 * The dashboard is Shipyard's, unchanged in how it is drawn — the field, and the
 * inbox down its right-hand edge — for the whole fleet at once. Fleet and
 * Repositories are where the fleet is set up: which machines there are, which
 * repositories Shipyard is subscribed to, and who works each. Settings is how
 * Shipyard runs, platform-wide.
 */
export class ShipyardApp extends LitElement {
  static override properties = {
    store: { attribute: false },
    api: { attribute: false },
    auth: { attribute: false },
    notice: { attribute: false },
    _view: { state: true },
    _page: { state: true },
    _member: { state: true },
    _collapsed: { state: true },
  };

  store: FleetStore | null = null;
  api: Api | null = null;
  auth: Auth | null = null;
  /** Something that went wrong before the console was up, to say along its top until it is put away. */
  notice: string | null = null;

  private _view: ConsoleView | null = null;
  private _page: Page = pageOf(typeof location === 'undefined' ? '' : location.hash);
  /** The fleet member the address points at, for the Fleet page to bring into view. */
  private _member: string | null = memberOf(typeof location === 'undefined' ? '' : location.hash);
  private _collapsed = readCollapsed();
  private _unsub: (() => void) | null = null;

  private readonly _onHashChange = () => {
    this._page = pageOf(location.hash);
    this._member = memberOf(location.hash);
  };

  protected override createRenderRoot() { return this; }

  override connectedCallback() {
    super.connectedCallback();
    if (this.store) {
      this._view = this.store.view;
      this._unsub = this.store.subscribeView((view) => { this._view = view; });
    }
    window.addEventListener('hashchange', this._onHashChange);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this._unsub?.();
    this._unsub = null;
    window.removeEventListener('hashchange', this._onHashChange);
  }

  private _go(page: Page) {
    if (pageOf(location.hash) !== page || memberOf(location.hash) !== null) location.hash = `#/${page === 'dashboard' ? '' : page}`;
    this._page = page;
    this._member = null;
  }

  /** Where an inbox card's button goes: a page, or one place on it (`fleet?member=m_1`). */
  private _goTo(address: string) {
    const hash = `#/${address}`;
    const page = pageOf(hash);
    const member = page === 'fleet' ? memberOf(hash) : null;
    if (member === null) {
      this._go(page);
      return;
    }
    location.hash = `#/fleet?member=${encodeURIComponent(member)}`;
    this._page = page;
    this._member = member;
  }

  /** Signing out leaves nothing of the fleet in this browser. */
  private _signOut() {
    forgetKeptRepositories(browserStorage());
    void this.auth?.signOut();
  }

  private _toggle() {
    this._collapsed = !this._collapsed;
    try { localStorage.setItem(NAV_KEY, this._collapsed ? '1' : '0'); } catch { /* no storage */ }
  }

  private _sidebar(view: ConsoleView) {
    const counts = noticeCounts(fleetNotices(view, this.store?.now() ?? Date.now()));
    const org = view.github.org;
    const release = shortCommit(view.release);
    // By call sign where the operator has one, else by address.
    const who = view.operatorCallSign || view.operatorEmail;
    return html`
      <aside class="console-side" aria-label="Shipyard">
        <div class="console-brand" title="Shipyard${org ? ` · ${org}` : ''}">
          <span class="console-mark">${icons.mark()}</span>
          <span class="console-name">Shipyard<small>${org ?? 'not connected to GitHub'}</small></span>
        </div>
        <nav class="console-nav">
          ${PAGES.map((page) => html`
            <button
              class="console-item${this._page === page.id ? ' is-active' : ''}"
              type="button"
              title="${page.label} — ${page.hint}"
              aria-current="${this._page === page.id ? 'page' : 'false'}"
              @click=${() => this._go(page.id)}
            >
              ${icons[page.icon]()}
              <span class="console-item-text">${page.label}</span>
              ${counts[page.id] > 0 ? html`<span class="console-pill" aria-label="${counts[page.id]} to look at">${counts[page.id]}</span>` : nothing}
            </button>`)}
        </nav>
        <div class="console-foot">
          ${who ? html`<div class="console-who" title="Signed in as ${who}${view.operatorCallSign && view.operatorEmail ? ` (${view.operatorEmail})` : ''}">${who}</div>` : nothing}
          ${release ? html`<div class="console-who console-release" title="The commit Shipyard runs">${release}</div>` : nothing}
          <button class="console-item" type="button" title="Sign out" @click=${() => this._signOut()}>
            ${icons.signOut()}<span class="console-item-text">Sign out</span>
          </button>
          <button
            class="console-item"
            type="button"
            title="${this._collapsed ? 'Expand the menu' : 'Collapse the menu'}"
            aria-expanded="${this._collapsed ? 'false' : 'true'}"
            @click=${() => this._toggle()}
          >
            ${this._collapsed ? icons.chevronRight() : icons.chevronLeft()}<span class="console-item-text">Collapse</span>
          </button>
        </div>
      </aside>`;
  }

  private _pageBody(view: ConsoleView) {
    // Until the fleet has been read a page has nothing to draw — but for
    // Repositories, which draws what this browser kept of it the last time.
    if (!view.loaded && this._page !== 'repositories') {
      return view.error
        ? html`<div class="console-starting" role="status">Shipyard could not be read: ${view.error}</div>`
        : html`<div class="console-starting" role="status"><span class="console-spinner" aria-hidden="true"></span>Reading the fleet…</div>`;
    }
    switch (this._page) {
      case 'fleet':
        return html`<shipyard-fleet class="console-page" .store=${this.store} .api=${this.api} .member=${this._member}></shipyard-fleet>`;
      case 'repositories':
        return html`<shipyard-repos class="console-page" .store=${this.store} .api=${this.api}></shipyard-repos>`;
      case 'settings':
        return html`<shipyard-settings class="console-page" .store=${this.store} .api=${this.api}></shipyard-settings>`;
      default:
        return html`<div class="console-page console-dashboard"><shipyard-dashboard .store=${this.store}></shipyard-dashboard></div>`;
    }
  }

  override render() {
    const view = this._view;
    if (!view) return html``;
    return html`
      <div
        class="console${this._collapsed ? ' is-collapsed' : ''}"
        @dashboard-navigate=${(event: CustomEvent<string>) => this._goTo(event.detail)}
      >
        ${this._sidebar(view)}
        <main class="console-main">
          ${this.notice ? html`<p class="console-banner console-notice" role="alert">
            <span>${this.notice}</span>
            <button class="console-button is-quiet" type="button" @click=${() => { this.notice = null; }}>Dismiss</button>
          </p>` : nothing}
          ${this._pageBody(view)}
        </main>
      </div>`;
  }
}

function readCollapsed(): boolean {
  try { return localStorage.getItem(NAV_KEY) === '1'; } catch { return false; }
}

customElements.define('shipyard-app', ShipyardApp);
