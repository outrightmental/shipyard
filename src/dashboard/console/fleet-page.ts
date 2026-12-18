import { LitElement, html, nothing } from 'lit';
import { memberOnline, NOTE_CLAUDE_AUTH, type FleetMember, type HostInfo } from '../../shared/protocol.js';
import { sameCommit, shortCommit } from '../../shared/release.js';
import { formatBytes, formatDuration } from '../shared/format.js';
import { systemView } from '../shared/system-view.js';
import { usageGaugeView, usageLimitUntilMs } from '../shared/usage-gauge.js';
import type { AccountUsage } from '../store/types.js';
import { liveHold } from '../shared/vitals.js';
import { errorLine, repoPath, type Api } from './api.js';
import type { ConsoleView, FleetStore } from './fleet-store.js';
import { icons } from './icons.js';

/** What a machine is told to run to join, with the code it was just given. */
export function enrollCommands(code: string): string[] {
  return [
    'git clone https://github.com/outrightmental/shipyard.git shipyard-fleet',
    'cd shipyard-fleet',
    'npm ci',
    `npm run enroll -- --code ${code}`,
  ];
}

/**
 * A machine's fixed specs, as one line: "linux · x64 · 4 cpus · 16 GB · node 24.22.3".
 * Whatever the host did not say — or said as nothing usable — is left out.
 */
export function machineSpecs(host: HostInfo): string {
  const memoryMb = host.totalMemoryMb;
  const memory = typeof memoryMb === 'number' && Number.isFinite(memoryMb) && memoryMb > 0 ? formatBytes(memoryMb * 1024 * 1024) : '';
  return [host.platform, host.arch, host.cpus ? `${host.cpus} cpus` : '', memory, host.node ? `node ${host.node}` : ''].filter(Boolean).join(' · ');
}

/**
 * Which Claude account a member is logged in to, as its card says it (#81):
 * - `email`: the address it last said, when it said one;
 * - `standing`: a word for what is wrong with it, or null when nothing is —
 *   "login lapsed" while the member says its Claude CLI is not logged in (its
 *   `CLAUDE_AUTH` note), "not logged in" when it says it is logged in to none
 *   and its usage reading agrees, else null;
 * - `title`: the tooltip, saying what the address is or why there is none.
 * A member that has not said which yet — just enrolled, or running a commit
 * from before members said so — has neither an address nor a standing.
 */
export function claudeAccountView(
  member: Pick<FleetMember, 'name' | 'notes' | 'claudeAccount'>,
  usage: AccountUsage | null,
): { email: string | null; standing: { word: string; tone: 'held' | 'down' } | null; title: string } {
  const email = member.claudeAccount ?? null;
  const lapsed = member.notes.find((note) => note.code === NOTE_CLAUDE_AUTH);
  if (lapsed) {
    return {
      email,
      standing: { word: 'login lapsed', tone: 'down' },
      title: email ? `${member.name} was last logged in to ${email}, and is not now: ${lapsed.message}` : lapsed.message,
    };
  }
  if (email) return { email, standing: null, title: `The Claude account ${member.name} is logged in to: its work and its usage count against it` };
  if (usage?.status === 'unconfigured') {
    return { email: null, standing: { word: 'not logged in', tone: 'down' }, title: usage.reason || `${member.name} is logged in to no Claude account` };
  }
  return { email: null, standing: null, title: `${member.name} has not said which Claude account it is logged in to yet` };
}

/** How a member stands, in a word and a tone, at `nowMs`. */
export function memberStanding(
  member: FleetMember,
  release: string | null,
  nowMs: number,
): { word: string; tone: 'ok' | 'held' | 'down'; detail: string } {
  if (member.lastSeenAt === null) {
    return { word: 'not connected yet', tone: 'held', detail: 'enrolled, and has not been heard from since' };
  }
  const seenMs = Date.parse(member.lastSeenAt);
  if (!memberOnline(member, nowMs)) {
    return { word: 'offline', tone: 'down', detail: `last heard from ${formatDuration(Math.max(0, nowMs - seenMs))} ago` };
  }
  if (member.notes.length > 0) return { word: 'needs attention', tone: 'down', detail: member.notes[0]!.message };
  // A platform applied by hand announces no commit, and holds no member to one.
  if (release !== null && member.commit !== null && !sameCommit(member.commit, release)) {
    return { word: 'updating', tone: 'held', detail: `on ${shortCommit(member.commit)}, bringing itself to ${shortCommit(release)}` };
  }
  return { word: 'online', tone: 'ok', detail: member.connected ? 'connected' : 'reporting; its socket is not open, so decisions reach it at its next heartbeat' };
}

/** A repository on its way from one fleet member to another. */
export interface RepoMove {
  repo: string;
  from: string;
  to: string;
}

/**
 * The repositories a member's card shows: its own, with one being moved drawn
 * where it is going, and pending, until the fleet is read again.
 */
export function reposShown(member: FleetMember, moving: RepoMove | null): Array<{ repo: string; pending: boolean }> {
  const shown = member.repos
    .filter((repo) => !(moving && moving.repo === repo && moving.from === member.id))
    .map((repo) => ({ repo, pending: false }));
  if (moving && moving.to === member.id && !member.repos.includes(moving.repo)) shown.push({ repo: moving.repo, pending: true });
  return shown;
}

/** What a repository chip carries while it is dragged, besides its link. */
export const REPO_DRAG_TYPE = 'application/x-shipyard-repo';

/**
 * Fleet: the machines that host coding agents for Shipyard.
 *
 * One fleet member is one machine and one Claude account. A machine joins
 * with a one-time code made here; it starts assigned to nothing, and is given
 * work on the Repositories page, or by dragging a repository from one
 * member's card onto another's here.
 */
export class ShipyardFleet extends LitElement {
  static override properties = {
    store: { attribute: false },
    api: { attribute: false },
    member: { attribute: false },
    _view: { state: true },
    _code: { state: true },
    _busy: { state: true },
    _error: { state: true },
    _copied: { state: true },
    _tick: { state: true },
    _drag: { state: true },
    _dropOn: { state: true },
    _moving: { state: true },
  };

  store: FleetStore | null = null;
  api: Api | null = null;
  /** The member an inbox card sent the operator to (`#/fleet?member=m_1`):
   *  its card is brought into view and picked out. */
  member: string | null = null;

  private _view: ConsoleView | null = null;
  private _code: { code: string; expiresAt: string } | null = null;
  private _busy: string | null = null;
  private _error: string | null = null;
  private _copied = false;
  private _tick = 0;
  /** The repository chip being dragged, and whose card it was picked up from. */
  private _drag: { repo: string; from: string } | null = null;
  /** The member whose card the dragged repository is over, and would be dropped on. */
  private _dropOn: string | null = null;
  /** How deep in that card's elements the pointer is: each one entered and left says so. */
  private _dropDepth = 0;
  /** A repository being re-assigned by a drop, until the platform answers and the fleet is read again. */
  private _moving: RepoMove | null = null;
  private _unsubs: Array<() => void> = [];
  /** The member whose card has been brought into view, so it is done once, not at every tick. */
  private _shown: string | null = null;

  protected override createRenderRoot() { return this; }

  override updated() {
    if (this.member === null) {
      this._shown = null;
      return;
    }
    if (this._shown === this.member) return;
    // Not there until the fleet has been read: tried again at the next render.
    const card = [...this.querySelectorAll<HTMLElement>('[data-member]')].find((el) => el.dataset.member === this.member);
    if (!card) return;
    this._shown = this.member;
    card.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  override connectedCallback() {
    super.connectedCallback();
    if (!this.store) return;
    this._view = this.store.view;
    this._unsubs.push(this.store.subscribeView((view) => { this._view = view; }));
    // The dashboard's sum ticks once a second: "last heard from" and the usage gauges run on it.
    this._unsubs.push(this.store.subscribe(() => { this._tick += 1; }));
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    for (const unsub of this._unsubs.splice(0)) unsub();
  }

  /** Do something to the fleet, saying so while it is under way and what went wrong if it does. */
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

  private _enroll() {
    return this._run('enroll', async () => {
      this._code = await this.api!.post<{ code: string; expiresAt: string }>('/fleet/enroll-codes');
      this._copied = false;
    });
  }

  private async _copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      this._copied = true;
    } catch {
      this._copied = false;
    }
  }

  private _rename(member: FleetMember, event: Event) {
    const input = event.target as HTMLInputElement;
    const name = input.value.trim();
    if (!name || name === member.name) {
      input.value = member.name;
      return;
    }
    void this._run(`rename:${member.id}`, () => this.api!.patch(`/fleet/${member.id}`, { name }));
  }

  private _resize(member: FleetMember, event: Event) {
    const input = event.target as HTMLInputElement;
    const maxConcurrency = Number(input.value);
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency === member.maxConcurrency) {
      input.value = String(member.maxConcurrency);
      return;
    }
    void this._run(`resize:${member.id}`, () => this.api!.patch(`/fleet/${member.id}`, { maxConcurrency }));
  }

  private _retire(member: FleetMember) {
    const assigned = member.repos.length > 0
      ? ` Its ${member.repos.length === 1 ? 'repository is' : `${member.repos.length} repositories are`} left assigned to no one.`
      : '';
    if (!confirm(`Retire ${member.name}? Its token stops working at once, and the machine stops.${assigned}`)) return;
    void this._run(`retire:${member.id}`, () => this.api!.delete(`/fleet/${member.id}`));
  }

  /** Give a repository to another member, as the Repositories page's select does. Onto its own member it is nothing. */
  private async _reassign(repo: string, from: string, to: string) {
    if (from === to || this._busy) return;
    this._moving = { repo, from, to };
    try {
      await this._run(`assign:${to}`, () => this.api!.put(repoPath(repo), { memberId: to }));
    } finally {
      this._moving = null;
    }
  }

  private _dragStart(repo: string, from: string, event: DragEvent) {
    // One change to the fleet at a time, as everywhere on the page.
    if (this._busy) {
      event.preventDefault();
      return;
    }
    this._drag = { repo, from };
    this._dropOn = null;
    this._dropDepth = 0;
    const data = event.dataTransfer;
    if (data) {
      data.effectAllowed = 'move';
      data.setData(REPO_DRAG_TYPE, repo);
    }
  }

  private _dragEnd() {
    this._drag = null;
    this._dropOn = null;
    this._dropDepth = 0;
  }

  /** A card takes a repository dragged from another member's card; its own, and anything else dragged, it does not. */
  private _takes(member: FleetMember): boolean {
    return this._drag !== null && this._drag.from !== member.id && !this._busy;
  }

  private _dragEnter(member: FleetMember, event: DragEvent) {
    if (!this._takes(member)) return;
    event.preventDefault();
    if (this._dropOn !== member.id) {
      this._dropOn = member.id;
      this._dropDepth = 0;
    }
    this._dropDepth += 1;
  }

  private _dragOver(member: FleetMember, event: DragEvent) {
    // Left alone, the browser shows the drop is not taken here.
    if (!this._takes(member)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    this._dropOn = member.id;
  }

  private _dragLeave(member: FleetMember) {
    if (this._dropOn !== member.id) return;
    this._dropDepth -= 1;
    if (this._dropDepth <= 0) {
      this._dropOn = null;
      this._dropDepth = 0;
    }
  }

  private _drop(member: FleetMember, event: DragEvent) {
    const drag = this._drag;
    const takes = this._takes(member);
    this._dragEnd();
    if (!drag || !takes) return;
    event.preventDefault();
    void this._reassign(drag.repo, drag.from, member.id);
  }

  private _repos(member: FleetMember) {
    const shown = reposShown(member, this._moving);
    if (shown.length === 0) {
      return html`<span class="console-standing is-held">none assigned</span> <a class="console-link" href="#/repositories">assign one</a>`;
    }
    return shown.map(({ repo, pending }) => pending
      ? html`<span class="console-chip is-pending" title="Being assigned to ${member.name}">${repo}</span>`
      : html`<a
          class="console-chip${this._drag?.repo === repo ? ' is-dragged' : ''}"
          href="https://github.com/${repo}"
          target="_blank"
          rel="noopener noreferrer"
          draggable="true"
          title="${repo} on GitHub. Drag it onto another fleet member to assign it there."
          @dragstart=${(event: DragEvent) => this._dragStart(repo, member.id, event)}
          @dragend=${() => this._dragEnd()}
        >${repo}</a>`);
  }

  private _enrollPanel() {
    const code = this._code;
    if (!code) return nothing;
    const expiresMs = Date.parse(code.expiresAt) - (this.store?.now() ?? Date.now());
    const commands = enrollCommands(code.code);
    return html`
      <section class="console-card console-enroll" aria-label="Enroll a machine">
        <header class="console-card-head">
          <h2>Enroll a machine</h2>
          <button class="console-button is-quiet" type="button" @click=${() => { this._code = null; }}>Done</button>
        </header>
        ${expiresMs <= 0
          ? html`<p class="console-note is-down">That code has expired. Make another.</p>`
          : html`
            <p class="console-note">
              On the machine — signed in to the Claude account it is to work with (<code>claude login</code>) — run these.
              The code enrolls one machine, once, and lasts ${formatDuration(expiresMs)} more.
            </p>
            <pre class="console-code">${commands.join('\n')}</pre>
            <div class="console-row">
              <button class="console-button" type="button" @click=${() => this._copy(commands.join('\n'))}>
                ${icons.copy()}<span>${this._copied ? 'Copied' : 'Copy the commands'}</span>
              </button>
              <span class="console-faint">It installs the member as a service, which starts with the machine and keeps itself on Shipyard's commit.</span>
            </div>`}
      </section>`;
  }

  private _member(member: FleetMember, view: ConsoleView, nowMs: number) {
    const standing = memberStanding(member, view.release, nowMs);
    const crew = this.store?.getState().fleet?.find((candidate) => candidate.id === member.id) ?? null;
    // As the member's heading on the dashboard reads it: LIMIT while its usage limit holds its pool.
    const gauge = usageGaugeView(crew?.usage ?? null, nowMs, usageLimitUntilMs(liveHold(crew?.hold ?? null, nowMs)));
    const account = claudeAccountView(member, crew?.usage ?? null);
    const host = member.host;
    // Its machine as last measured, as its heading on the dashboard reads it: not said of a member that is away.
    const system = crew?.online && crew.system ? systemView(crew.system) : null;
    const busy = (this._busy?.endsWith(`:${member.id}`) ?? false) || this._moving?.from === member.id;
    const drop = this._dropOn === member.id ? ' is-drop' : this._takes(member) ? ' is-droppable' : '';
    const focused = this.member === member.id ? ' is-focus' : '';
    // Short of space where it keeps its checkouts: what the inbox's card about it sends the operator here for.
    const disk = crew?.online && crew.disk?.low ? crew.disk : null;
    return html`
      <article
        class="console-card console-member is-${standing.tone}${drop}${focused}"
        data-member="${member.id}"
        aria-current="${focused ? 'true' : 'false'}"
        aria-busy="${busy ? 'true' : 'false'}"
        @dragenter=${(event: DragEvent) => this._dragEnter(member, event)}
        @dragover=${(event: DragEvent) => this._dragOver(member, event)}
        @dragleave=${() => this._dragLeave(member)}
        @drop=${(event: DragEvent) => this._drop(member, event)}
      >
        <header class="console-card-head">
          <span class="console-dot is-${standing.tone}" aria-hidden="true"></span>
          <input
            class="console-input console-member-name"
            type="text"
            aria-label="Name of ${member.name}"
            maxlength="64"
            .value=${member.name}
            @change=${(event: Event) => this._rename(member, event)}
          >
          <span class="console-standing is-${standing.tone}">${standing.word}</span>
        </header>
        <p class="console-note${standing.tone === 'down' ? ' is-down' : ''}">${standing.detail}</p>
        ${disk ? html`<p class="console-note is-down">
          Disk almost full: ${formatBytes(disk.freeBytes)} free where it keeps its checkouts${disk.path ? html` (<code>${disk.path}</code>)` : nothing}${host?.hostname ? ` on ${host.hostname}` : ''}, and it needs ${formatBytes(disk.minFreeBytes)}.
          New work is on hold, and every idle checkout is already removed — free some space there and it resumes by itself.
        </p>` : nothing}

        <dl class="console-facts">
          <div>
            <dt>Claude account</dt>
            <dd title="${account.title}">
              ${account.email ? html`<span class="console-account">${account.email}</span>` : nothing}
              ${account.standing
                ? html`<span class="console-standing is-${account.standing.tone}">${account.standing.word}</span>`
                : account.email ? nothing : html`<span class="console-faint">not said yet</span>`}
            </dd>
          </div>
          <div>
            <dt>Claude usage</dt>
            <dd title="${gauge.title}">
              <span class="console-meter" aria-hidden="true"><span class="is-${gauge.tone}" style="width:${gauge.fillPercent}%"></span></span>
              ${gauge.label.replace('CLAUDE', '').trim() || 'window'} ${gauge.percentText}${gauge.resetText === '—' ? '' : html` <span class="console-faint">resets in ${gauge.resetText}</span>`}
            </dd>
          </div>
          <div>
            <dt>Cylinders</dt>
            <dd>
              <input
                class="console-input console-number"
                type="number" min="1" max="32" step="1"
                aria-label="Cylinders ${member.name} has"
                title="How many pieces of work ${member.name} runs at once"
                .value=${String(member.maxConcurrency)}
                @change=${(event: Event) => this._resize(member, event)}
              >
              <span class="console-faint">at once · it restarts between runs to take a new number</span>
            </dd>
          </div>
          <div>
            <dt>Repositories</dt>
            <dd>${this._repos(member)}</dd>
          </div>
          <div>
            <dt>Machine</dt>
            <dd>${host ? html`${host.hostname || 'unnamed'} <span class="console-faint">${machineSpecs(host)}</span>` : html`<span class="console-faint">not said yet</span>`}</dd>
          </div>
          <div>
            <dt>Performance</dt>
            <dd>${system
              ? system.gauges.map((gauge) => html`<span class="console-reading is-${gauge.tone}" title="${gauge.detail}"><span>${gauge.label}</span>${gauge.value}</span>`)
              : html`<span class="console-faint">${crew?.online ? 'not measured yet' : 'not measured while it is away'}</span>`}</dd>
          </div>
          <div>
            <dt>Commit</dt>
            <dd><code>${shortCommit(member.commit) ?? 'unknown'}</code></dd>
          </div>
        </dl>

        <footer class="console-card-foot">
          <span class="console-faint">${member.id} · enrolled ${new Date(member.enrolledAt).toLocaleDateString()}${member.enrolledBy ? ` by ${member.enrolledBy}` : ''}</span>
          <button class="console-button is-danger" type="button" ?disabled=${busy} @click=${() => this._retire(member)}>Retire</button>
        </footer>
      </article>`;
  }

  override render() {
    const view = this._view;
    if (!view) return html``;
    const nowMs = this.store?.now() ?? Date.now();
    return html`
      <div class="console-scroll">
        <header class="console-page-head">
          <div>
            <h1>Fleet</h1>
            <p class="console-lede">
              The machines that host coding agents. One fleet member is one machine and one Claude account;
              each works only the repositories assigned to it. Drag a repository from one member onto another to re-assign it.
            </p>
          </div>
          <button class="console-button is-primary" type="button" ?disabled=${this._busy === 'enroll'} @click=${() => this._enroll()}>Enroll a machine</button>
        </header>
        ${this._error ? html`<p class="console-banner" role="alert">${this._error}</p>` : nothing}
        ${this._enrollPanel()}
        ${view.members.length === 0
          ? html`<p class="console-empty">No machine has joined yet. Enroll one to have somewhere for work to be done.</p>`
          : html`<div class="console-grid">${view.members.map((member) => this._member(member, view, nowMs))}</div>`}
      </div>`;
  }
}

customElements.define('shipyard-fleet', ShipyardFleet);
