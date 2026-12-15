import type { ActionFailure, DiskSpace, FleetCrew, FleetNoticeCard } from '../store/types.js';
import { failureIsOn } from './failures.js';
import { formatBytes, formatDuration } from './format.js';
import type { IssueColor } from './issue-colors.js';
import { approveKey, type ApproveButtonStep, type ApproveTarget } from './pill-approval.js';
import type { KeepAwakeStatus } from './keep-awake.js';
import { actionVerb, STAGES, type StatusTone, type WorkView } from './work-view.js';

/**
 * The inbox: everything on the dashboard that is waiting on a person, in one
 * place, down the right-hand side of the screen.
 *
 * It is federated — each kind of thing a person can do comes from its own
 * source, and they are all drawn the same way, as cards, in one list:
 *
 * - `fleet`: on Shipyard's dashboard, what is stopping work across the fleet:
 *   a subscribed repository no member is assigned, a member assigned nothing,
 *   a member with work that is not there to do it.
 * - `disk`: the disk Shipyard keeps its checkouts on is short of space even after
 *   every idle checkout was removed, so no new work starts until someone makes
 *   room (#288). On Shipyard's dashboard, a card for each fleet member whose
 *   disk it is, by name.
 * - `keep-awake`: the browser refused to play the keep-awake loop; one tap
 *   starts it (#246).
 * - `approval`: a PR parked by the `review` label, to approve and merge here
 *   (#274), and every approval under way until its PR has merged (#276, #278).
 * - `halted`: work Shipyard stopped at its run limit (`MAX_AGENT_RUNS` agent
 *   runs) and will not touch again until a person answers on GitHub.
 * - `review`: a PR Shipyard has asked a person to review on GitHub (Project SDLC).
 * - `failure`: an action an engine ran that failed, until an engine takes the
 *   work up again, an action on it succeeds (#57), or the card is dismissed.
 *
 * A new source is one more function from the dashboard's state to cards, added
 * to `buildInbox`; nothing that draws the inbox has to know of it.
 */
export type InboxSource = 'fleet' | 'disk' | 'keep-awake' | 'halted' | 'approval' | 'review' | 'failure';

/** The sources in the order their cards are listed, most pressing first. */
export const INBOX_SOURCES: readonly InboxSource[] = ['disk', 'keep-awake', 'halted', 'approval', 'review', 'failure', 'fleet'];

/** The one thing a card's big button does. */
export type InboxAction =
  /** Approve a PR (#274): the button follows the approval from there (#278). */
  | { type: 'approve'; target: ApproveTarget; step: ApproveButtonStep; label: string; disabled: boolean; hint: string }
  /** Open a page on GitHub in a new tab. */
  | { type: 'open'; href: string; label: string; hint: string }
  /** Start the keep-awake loop the browser refused to autoplay. */
  | { type: 'keep-awake'; label: string; hint: string }
  /** Go to a page of Shipyard's console, or to one place on it (`memberPage`):
   *  where a notice about the fleet is put right. */
  | { type: 'navigate'; page: string; label: string; hint: string };

/** Where a card about one fleet member sends the operator: that member's own
 *  card on the console's Fleet page (`#/fleet?member=m_1`). */
export function memberPage(memberId: string): string {
  return `fleet?member=${encodeURIComponent(memberId)}`;
}

export interface InboxLink {
  label: string;
  href: string;
}

export interface InboxCard {
  /** Stable for as long as the card stands for the same thing: the list keeps
   *  its place by it, and the field tethers its work to it. */
  id: string;
  source: InboxSource;
  /** The work on the field this card is about (`WorkView.key`), or null. */
  workKey: string | null;
  /** The work's own hue, whatever its level, so the card can be matched to
   *  the work on the field (#286); null for a card about no work. */
  color: IssueColor | null;
  /** How the card is accented: by its work's color, or as a warning or an
   *  alarm in the status colors. */
  accent: 'work' | 'warning' | 'alarm';
  /** The line above the title saying what kind of thing this is. */
  eyebrow: string;
  /** "owner/repo", shown when several projects share the dashboard. */
  repo: string;
  title: string;
  /** Short facts under the title, beside its links: "checks passing". */
  facts: string[];
  /** What is happening with it right now, announced as it changes. */
  line: { text: string; tone: StatusTone } | null;
  action: InboxAction | null;
  links: InboxLink[];
  /** Whether a person can put it away. Only a notice can: a card standing for
   *  something still waiting on them stays until it no longer is. */
  dismissible: boolean;
}

/** What the field or the inbox has had picked out, to say more about. */
export type Selection =
  | { kind: 'work'; key: string }
  | { kind: 'engine'; index: number }
  /** A fleet member's heading, on Shipyard's dashboard. */
  | { kind: 'crew'; id: string }
  | { kind: 'usage' }
  | { kind: 'hold' };

function checksFact(checks: WorkView['checks']): string | null {
  switch (checks) {
    case 'success': return 'checks passing';
    case 'failure': return 'checks failing';
    case 'pending': return 'checks running';
    default: return null;
  }
}

/** What a card about a PR says beside its links, which already name the PR
 *  and the issue it closes: how its checks stand. */
function pullRequestFacts(work: WorkView): string[] {
  const checks = checksFact(work.checks);
  return checks ? [checks] : [];
}

function workLinks(work: WorkView): InboxLink[] {
  const links: InboxLink[] = [];
  if (work.prUrl && work.pair.pr) links.push({ label: `PR #${work.pair.pr.number}`, href: work.prUrl });
  if (work.issueUrl && work.pair.issue) links.push({ label: `Issue #${work.pair.issue.number}`, href: work.issueUrl });
  return links;
}

/** A PR's own title, falling back to its issue's. */
function pullRequestTitle(work: WorkView): string {
  return work.pair.pr?.title || work.title;
}

const APPROVAL_EYEBROWS: Readonly<Record<ApproveButtonStep, string>> = {
  idle: 'Approve to merge',
  queued: 'Approval queued',
  approving: 'Approving',
  merged: 'Merged',
  retry: 'Not approved',
};

/**
 * A card for every PR with an approval to give or to follow: one parked by the
 * `review` label, and one whose approval is queued, being carried out, was
 * refused, or has just merged. It is the pill's Approve button and its line,
 * moved to where a hand can reach them; `approvalView` still decides what both
 * say, so the button behaves exactly as it did on the pill.
 */
function approvalCards(works: readonly WorkView[]): InboxCard[] {
  const cards: InboxCard[] = [];
  for (const work of works) {
    const pr = work.pair.pr;
    const { button, line } = work.approval;
    if (!pr || (button === null && line === null)) continue;
    const target: ApproveTarget = { repo: work.repo, pullRequestNumber: pr.number };
    cards.push({
      id: `approval:${approveKey(target)}`,
      source: 'approval',
      workKey: work.key,
      color: work.hue,
      accent: 'work',
      eyebrow: button ? APPROVAL_EYEBROWS[button.step] : 'Approval',
      repo: work.repo,
      title: pullRequestTitle(work),
      facts: pullRequestFacts(work),
      line,
      action: button
        ? { type: 'approve', target, step: button.step, label: button.label, disabled: button.disabled, hint: button.title }
        : null,
      links: workLinks(work),
      dismissible: false,
    });
  }
  return cards;
}

/**
 * A card for every piece of work Shipyard has halted at its run limit. An
 * alarm, not a notice: it stays until a person answers on GitHub, which is
 * where its button goes.
 */
function haltedCards(works: readonly WorkView[]): InboxCard[] {
  const cards: InboxCard[] = [];
  for (const work of works) {
    const halted = work.pair.halted;
    if (!halted || work.engine || work.pair.disabled) continue;
    const pr = work.pair.pr;
    const issue = work.pair.issue;
    const href = pr && work.prUrl ? work.prUrl : work.issueUrl;
    const what = pr && work.prUrl ? `PR #${pr.number}` : issue ? `issue #${issue.number}` : 'it';
    cards.push({
      id: `halted:${work.key}@${halted.haltedAt}`,
      source: 'halted',
      workKey: work.key,
      color: work.hue,
      accent: 'alarm',
      eyebrow: 'Halted: it needs you',
      repo: work.repo,
      title: pr ? pullRequestTitle(work) : work.title,
      facts: pr ? pullRequestFacts(work) : [],
      line: { text: `${halted.agentRuns} agent runs without finishing. Shipyard does nothing more until you answer`, tone: 'problem' },
      action: href
        ? {
            type: 'open',
            href,
            label: `Open ${what}`,
            hint: `Comment on ${what} to tell Shipyard what to do, or push to its branch, and Shipyard resumes; label it manual to keep Shipyard off it`,
          }
        : null,
      links: workLinks(work).filter((link) => link.href !== href),
      dismissible: false,
    });
  }
  return cards;
}

/**
 * A card for every PR Shipyard has asked a person to review on GitHub, and for
 * every PR whose failing checks Shipyard has stopped trying to fix on their
 * commit, because its fix pushed nothing.
 */
function reviewCards(works: readonly WorkView[]): InboxCard[] {
  const cards: InboxCard[] = [];
  for (const work of works) {
    const pr = work.pair.pr;
    if (work.pair.halted) continue;
    if (pr && work.prUrl && work.pair.checksNeedPerson === true && pr.checksStatus === 'failure' && !work.pair.disabled && !work.engine) {
      cards.push({
        id: `checks:${work.key}`,
        source: 'review',
        workKey: work.key,
        color: work.hue,
        accent: 'work',
        eyebrow: 'Its checks need you',
        repo: work.repo,
        title: pullRequestTitle(work),
        facts: pullRequestFacts(work),
        line: { text: 'Shipyard looked at the failing checks and found nothing in the code to change', tone: 'problem' },
        action: {
          type: 'open',
          href: work.prUrl,
          label: `Open PR #${pr.number}`,
          hint: `Open PR #${pr.number} on GitHub: Shipyard tries again once its branch has a new commit or the PR a comment from you`,
        },
        links: workLinks(work).filter((link) => link.href !== work.prUrl),
        dismissible: false,
      });
      continue;
    }
    if (!pr || !work.prUrl || work.pair.awaitingReview !== true || work.pair.disabled || work.engine) continue;
    cards.push({
      id: `review:${work.key}`,
      source: 'review',
      workKey: work.key,
      color: work.hue,
      accent: 'work',
      eyebrow: 'Ready for your review',
      repo: work.repo,
      title: pullRequestTitle(work),
      facts: pullRequestFacts(work),
      line: null,
      action: {
        type: 'open',
        href: work.prUrl,
        label: `Review PR #${pr.number}`,
        hint: `Open PR #${pr.number} on GitHub: Shipyard carries on once it is merged, commented on or returned to draft`,
      },
      links: workLinks(work).filter((link) => link.href !== work.prUrl),
      dismissible: false,
    });
  }
  return cards;
}

/** The id of the card for one failure: a later failure of the same work is a
 *  new card, so dismissing this one does not hide the next. */
export function failureCardId(failure: Pick<ActionFailure, 'key' | 'atMs'>): string {
  return `failure:${failure.key}@${failure.atMs}`;
}

/** The work a failure was on, if the field still shows it. */
function failedWork(failure: ActionFailure, works: readonly WorkView[]): WorkView | null {
  return works.find((work) => failureIsOn(failure, work.pair)) ?? null;
}

/**
 * A card for every action that failed and has not been taken up again or since
 * succeeded. Shipyard retries a failed action by itself, so there is nothing a
 * person must do — but a failure used to be one red line scrolling out of a four-line log, and
 * a person who wants to look should not have to catch it going by.
 */
function failureCards(
  failures: readonly ActionFailure[],
  works: readonly WorkView[],
  nowMs: number,
  showForMs: number,
): InboxCard[] {
  const cards: InboxCard[] = [];
  for (const failure of failures) {
    if (nowMs - failure.atMs >= showForMs) continue;
    const work = failedWork(failure, works);
    const baseUrl = failure.repo ? `https://github.com/${failure.repo}` : null;
    const links: InboxLink[] = work ? workLinks(work) : [];
    if (!work && baseUrl) {
      if (failure.prNumber !== null) links.push({ label: `PR #${failure.prNumber}`, href: `${baseUrl}/pull/${failure.prNumber}` });
      if (failure.issueNumber !== null) links.push({ label: `Issue #${failure.issueNumber}`, href: `${baseUrl}/issues/${failure.issueNumber}` });
    }
    const facts = [`engine ${failure.engineIndex + 1}`, `${formatDuration(Math.max(0, nowMs - failure.atMs))} ago`];
    cards.push({
      id: failureCardId(failure),
      source: 'failure',
      workKey: work?.key ?? null,
      color: work?.hue ?? null,
      accent: 'alarm',
      eyebrow: `Failed ${actionVerb(failure.actionType)}`,
      repo: failure.repo,
      title: failure.prTitle || failure.issueTitle || work?.title || 'an action',
      facts,
      line: { text: `${failure.error} — Shipyard retries it`, tone: 'problem' },
      action: null,
      links,
      dismissible: true,
    });
  }
  return cards;
}

/**
 * A card for each thing the fleet has to say (`FleetNoticeCard`): its button
 * goes to the page of the console where it is put right, or to GitHub.
 */
function fleetCards(notices: readonly FleetNoticeCard[] | undefined): InboxCard[] {
  return (notices ?? []).map((notice) => {
    const action: InboxAction | null = notice.action === null ? null
      : notice.action.href !== undefined
        ? { type: 'open', href: notice.action.href, label: notice.action.label, hint: notice.action.hint }
        : { type: 'navigate', page: notice.action.page ?? '', label: notice.action.label, hint: notice.action.hint };
    return {
      id: `fleet:${notice.id}`,
      source: 'fleet',
      workKey: null,
      color: null,
      accent: notice.accent,
      eyebrow: notice.eyebrow,
      repo: notice.repo,
      title: notice.title,
      facts: notice.facts,
      line: { text: notice.line, tone: notice.accent === 'alarm' ? 'problem' : 'plain' },
      action,
      links: [],
      dismissible: false,
    };
  });
}

const DISK_LINE = 'every idle checkout is already removed — free some space and Shipyard resumes by itself';

/**
 * The card for a disk too full to start new work on (#288). Shipyard has already
 * removed every checkout it could, so only a person can make room; work under
 * way carries on, and new work starts by itself once there is enough.
 *
 * On Shipyard's dashboard every fleet member has a disk of its own, so each one
 * that is short gets its own card, named for the member, whose button goes to
 * that member on the Fleet page: which machine to make room on is the first
 * thing the operator needs to know. A member that is not there is not said to
 * be short — its card says it is offline, which is what stops its work.
 */
function diskCards(disk: DiskSpace | null | undefined, crews: readonly FleetCrew[] | null | undefined): InboxCard[] {
  if (crews) {
    return crews.filter((crew) => crew.online && crew.disk?.low).map((crew) => {
      const reading = crew.disk!;
      return {
        id: `disk:${crew.id}`,
        source: 'disk' as const,
        workKey: null,
        color: null,
        accent: 'alarm' as const,
        eyebrow: 'Disk almost full',
        repo: '',
        title: crew.name,
        facts: [`${formatBytes(reading.freeBytes)} free`, `needs ${formatBytes(reading.minFreeBytes)}`, reading.path].filter(Boolean),
        line: {
          text: `new work is on hold on ${crew.name} — every idle checkout is already removed: free some space on it and it resumes by itself`,
          tone: 'problem' as const,
        },
        action: {
          type: 'navigate' as const,
          page: memberPage(crew.id),
          label: `See ${crew.name}`,
          hint: `Go to ${crew.name} on the Fleet page`,
        },
        links: [],
        dismissible: false,
      };
    });
  }
  if (!disk?.low) return [];
  return [{
    id: 'disk',
    source: 'disk',
    workKey: null,
    color: null,
    accent: 'alarm',
    eyebrow: 'Disk almost full',
    repo: '',
    title: `${formatBytes(disk.freeBytes)} free — new work is on hold`,
    facts: [`needs ${formatBytes(disk.minFreeBytes)}`, disk.path].filter(Boolean),
    line: { text: DISK_LINE, tone: 'problem' },
    action: null,
    links: [],
    dismissible: false,
  }];
}

/** The card for a keep-awake loop the browser would not autoplay (#246). */
function keepAwakeCards(status: KeepAwakeStatus): InboxCard[] {
  if (status !== 'blocked') return [];
  return [{
    id: 'keep-awake',
    source: 'keep-awake',
    workKey: null,
    color: null,
    accent: 'warning',
    eyebrow: 'Keep awake',
    repo: '',
    title: 'This computer may sleep mid-run',
    facts: ['the browser would not start the keep-awake loop by itself'],
    line: null,
    action: {
      type: 'keep-awake',
      label: 'Keep awake',
      hint: 'Start the keep-awake loop — the browser refused to autoplay it',
    },
    links: [],
    dismissible: false,
  }];
}

export interface InboxInput {
  works: readonly WorkView[];
  /** The failed actions the store still holds (`DashboardState.failures`). */
  failures: readonly ActionFailure[];
  keepAwake: KeepAwakeStatus;
  /** The latest free-space reading (`DashboardState.disk`); a card while it is low. */
  disk?: DiskSpace | null;
  /** The fleet's members (`DashboardState.fleet`), on Shipyard's dashboard: a
   *  card for each one whose own disk is low, in place of `disk`. */
  crews?: readonly FleetCrew[] | null;
  /** What the fleet has to say (`DashboardState.notices`), on Shipyard's dashboard. */
  notices?: readonly FleetNoticeCard[];
  /** A fleet member's own screen: its cards say what is waiting, and their
   *  buttons take no decision (`DashboardState.readOnly`). */
  readOnly?: boolean;
  /** Ids of the cards a person has put away. */
  dismissed: ReadonlySet<string>;
  /** When each card was first listed (`InboxLedger`), by id. */
  arrivals: ReadonlyMap<string, number>;
  nowMs: number;
  /** How long a failure is listed for (`FAILURE_SHOW_MS`). */
  failureShowMs: number;
}

/**
 * The inbox's cards, top to bottom, ordered by source rank, then arrival time,
 * then id. The order never changes when a card's step changes (e.g. idle →
 * queued on approval): approved cards stay where they were pressed (#36).
 */
export function buildInbox(input: InboxInput): InboxCard[] {
  const { works, arrivals } = input;
  const cards = [
    ...fleetCards(input.notices),
    ...diskCards(input.disk, input.crews),
    ...keepAwakeCards(input.keepAwake),
    ...haltedCards(works),
    ...approvalCards(works),
    ...reviewCards(works),
    ...failureCards(input.failures, works, input.nowMs, input.failureShowMs),
  ]
    .filter((card) => !card.dismissible || !input.dismissed.has(card.id))
    .map((card) => (input.readOnly ? readOnlyCard(card) : card));

  const rank = (card: InboxCard): number => INBOX_SOURCES.indexOf(card.source);
  // Within the fleet source, repo-unassigned cards sink below all other fleet cards.
  const fleetSubrank = (card: InboxCard): 0 | 1 => card.id.startsWith('fleet:repo-unassigned:') ? 1 : 0;
  const arrived = (card: InboxCard): number => arrivals.get(card.id) ?? Number.MAX_SAFE_INTEGER;
  return cards.sort((a, b) =>
    rank(a) - rank(b) || fleetSubrank(a) - fleetSubrank(b) || arrived(a) - arrived(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * A card as a fleet member's own screen shows it: the same card, saying the
 * same thing, with no button — decisions are made in Shipyard. A PR waiting
 * on an approval still says so here — the machine's screen is where someone
 * walking past sees it — with a plain notice in place of the button.
 */
function readOnlyCard(card: InboxCard): InboxCard {
  if (card.action?.type !== 'approve') return card;
  return {
    ...card,
    action: null,
    line: { text: 'waiting for approval', tone: 'plain' },
  };
}

/**
 * The cards whose buttons must not take a press just yet: the ones that have
 * only now appeared in the list, and the ones that have moved since it was
 * last drawn. `before` and `after` are where each card's top edge sat, by id.
 *
 * One press of Approve merges a pull request (#278), so the list must never
 * be what chose which: when the card above leaves and the next slides up
 * under a finger already on its way down, that press has to land on nothing.
 */
export function cardsToShield(
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
): string[] {
  const shielded: string[] = [];
  for (const [id, top] of after) {
    const was = before.get(id);
    if (was === undefined || Math.abs(was - top) > 1) shielded.push(id);
  }
  return shielded;
}

/**
 * When each inbox card first appeared. The inbox is ordered by it, and a list
 * a person presses buttons in must not be reordered by a clock they cannot
 * see: the ledger is the one piece of memory the inbox has, kept apart so that
 * `buildInbox` stays a function of what it is given.
 */
export class InboxLedger {
  private readonly _arrivals = new Map<string, number>();

  /** Note the cards now listed, and forget the ones that have gone. */
  observe(ids: Iterable<string>, nowMs: number): ReadonlyMap<string, number> {
    const present = new Set(ids);
    for (const id of this._arrivals.keys()) {
      if (!present.has(id)) this._arrivals.delete(id);
    }
    for (const id of present) {
      if (!this._arrivals.has(id)) this._arrivals.set(id, nowMs);
    }
    return this._arrivals;
  }

  get arrivals(): ReadonlyMap<string, number> {
    return this._arrivals;
  }
}

/**
 * The inbox for `input`, with `ledger` brought up to date: built once to learn
 * which cards there are, and again in the order that puts the new ones in.
 */
export function inboxWithLedger(input: Omit<InboxInput, 'arrivals'>, ledger: InboxLedger): InboxCard[] {
  const listed = buildInbox({ ...input, arrivals: ledger.arrivals });
  const arrivals = ledger.observe(listed.map((card) => card.id), input.nowMs);
  return buildInbox({ ...input, arrivals });
}

// ── What a tap on the field says more about ────────────────────────────────

/**
 * The card at the foot of the inbox that says more about whatever was tapped
 * on the field. The field has room for a line about each piece of work and
 * nothing to hover over on a touch screen, so the rest — the whole title, the
 * links to GitHub, why a gauge reads what it reads — is said here.
 */
export interface Inspection {
  /** The work on the field it is about, or null for an engine with none or an instrument. */
  workKey: string | null;
  color: IssueColor | null;
  eyebrow: string;
  repo: string;
  title: string;
  facts: string[];
  /** A sentence or two more. */
  body: string[];
  links: InboxLink[];
}

const LEVEL_WORDS = { burning: 'Burning', queued: 'Queued', waiting: 'Waiting', cold: 'Cold' } as const;

function inspectWork(work: WorkView): Inspection {
  const facts = pullRequestFacts(work);
  if (work.pair.pr?.draft) facts.unshift('draft');
  if (work.pair.issue && work.pair.issue.state !== 'open') facts.push(`issue ${work.pair.issue.state}`);
  const body = [work.status.text];
  const prTitle = work.pair.pr?.title;
  if (prTitle && work.pair.issue && prTitle !== work.pair.issue.title) body.push(`PR: ${prTitle}`);
  return {
    workKey: work.key,
    color: work.hue,
    eyebrow: [LEVEL_WORDS[work.level], STAGES[work.stage]].filter(Boolean).join(' · '),
    repo: work.repo,
    title: work.title,
    facts,
    body,
    links: workLinks(work),
  };
}

/** What the inspector says about `selection`, or null when it is no longer there to say anything about. */
export function inspect(
  selection: Selection | null,
  context: {
    works: readonly WorkView[];
    engines: ReadonlyArray<{ index: number; line: string; model: string | null; iteration: number; repo: string; color: IssueColor; hasWork: boolean }>;
    usageHeading: string;
    usageTitle: string;
    hold: { remaining: string; deadline: string; reason: string } | null;
    /** The fleet's members, on Shipyard's dashboard (`FieldModel.crews`). */
    crews?: ReadonlyArray<{
      id: string; name: string; engines: number; burning: number; repos: readonly string[];
      note: { text: string }; usage: { heading: string; title: string };
      /** Its machine as last measured (system-view.ts); null when it has not been, or the member is not there. */
      system?: { gauges: ReadonlyArray<{ detail: string }> } | null;
    }> | null;
  },
): Inspection | null {
  if (selection === null) return null;
  switch (selection.kind) {
    case 'work': {
      const work = context.works.find((candidate) => candidate.key === selection.key);
      return work ? inspectWork(work) : null;
    }
    case 'engine': {
      const engine = context.engines.find((candidate) => candidate.index === selection.index);
      if (!engine) return null;
      const work = context.works.find((candidate) => candidate.engine !== null && candidate.engine.index === engine.index + 1) ?? null;
      const facts: string[] = [];
      if (engine.model) facts.push(engine.model);
      if (engine.iteration > 0) facts.push(`cycle ${engine.iteration}`);
      return {
        workKey: work?.key ?? null,
        color: engine.hasWork ? engine.color : null,
        eyebrow: `Engine ${engine.index + 1}`,
        repo: engine.repo,
        title: engine.line,
        facts,
        body: work ? [work.title] : [],
        links: work ? workLinks(work) : [],
      };
    }
    case 'crew': {
      const crew = context.crews?.find((candidate) => candidate.id === selection.id);
      if (!crew) return null;
      const engines = crew.engines === 0 ? 'no engines running'
        : `${crew.burning} of ${crew.engines} engine${crew.engines === 1 ? '' : 's'} burning`;
      return {
        workKey: null, color: null, eyebrow: 'Fleet member', repo: '',
        title: crew.name,
        facts: [engines],
        body: [
          crew.note.text,
          crew.usage.title,
          crew.repos.length === 0 ? 'Assigned no repositories.' : `Works ${crew.repos.join(', ')}.`,
          // Everything measured of its machine, where the heading has room for only some of it.
          ...(crew.system?.gauges.map((gauge) => `${gauge.detail}.`) ?? []),
        ],
        links: [],
      };
    }
    case 'usage':
      return {
        workKey: null, color: null, eyebrow: 'Claude usage', repo: '',
        title: context.usageHeading, facts: [], body: [context.usageTitle], links: [],
      };
    case 'hold':
      if (!context.hold) return null;
      return {
        workKey: null, color: null, eyebrow: 'Waiting', repo: '',
        title: `${context.hold.remaining} until ${context.hold.deadline}`,
        facts: [],
        body: [`for ${context.hold.reason} · no work is planned or started until then`],
        links: [],
      };
  }
}
