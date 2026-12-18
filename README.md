[![Deploy](https://github.com/outrightmental/shipyard/actions/workflows/deploy.yml/badge.svg)](https://github.com/outrightmental/shipyard/actions/workflows/deploy.yml)
[![Test](https://github.com/outrightmental/shipyard/actions/workflows/test.yml/badge.svg)](https://github.com/outrightmental/shipyard/actions/workflows/test.yml)

# Shipyard

**A distributed agentic coding factory, centralized for the whole organization.**

Shipyard is one control surface, at [yard.outrightmental.com](https://yard.outrightmental.com), that many machines hosting coding agents subscribe to. You write issues. A fleet of machines — each one a laptop or a server signed in to one Claude account — works them: implements each issue, opens a pull request, reviews its own diff, fixes what needs fixing, and merges. Shipyard is where you see all of it at once, decide what each machine works on, and make the few decisions that are yours to make.

Underneath is [Shipyard's engine](design/ENGINE.md), which does all of this on one machine, for whoever is sitting at it, and is what every fleet member runs, unchanged in how it works an issue. The service around it is what was missing for more than one machine: somewhere central that knows the fleet, hands out the work, and adds every machine's dashboard up into one.

## What you see

```text
┌──────────┬────────────────────────────────────────────────────┬───────────────┐
│ SHIPYARD │ ATLAS 2/4   ◔ CLAUDE 5H 38%  RESETS IN 2H 23M       │ INBOX         │
│          │   ◉ reviewing   #212 Rate-limit the search endpoint │               │
│ Dashboard│   ◉ implementing #88 Keep the filter bar in view    │ Fleet member  │
│ Fleet    │   ○ idle  ○ idle                                    │ offline       │
│ Repos    │ BOREALIS 0/3 ● CLAUDE LIMIT  waiting 1h 35m …       │  cirrus       │
│ Settings │   ○ idle  ○ idle  ○ idle                            │               │
│          │ CIRRUS   offline · last heard from 42m ago          │ Unassigned    │
│          │                                                     │ repository    │
│          │ ATLAS-API 4   2 queued · 2 waiting                  │  acme/orphan  │
│          │   #219 Paginate the audit log export                │               │
│          │   #214 Return 409 instead of 500 …   awaiting you   │ Approve to    │
│ Sign out │ XJ-MUSIC 3    3 queued                              │ merge         │
│ Collapse │   #402 Crossfade between segments …  checks failing │  [ APPROVE ]  │
└──────────┴────────────────────────────────────────────────────┴───────────────┘
```

- **Dashboard** is the engine's own, as it is drawn — [the field and the inbox](design/DASHBOARD.md) — for the whole fleet. Work that is burning is at the top, **grouped by the fleet member burning it**, with that member's own Claude usage in its heading, and how its machine is doing along the heading's right-hand end. Everything else is below, grouped by repository.
- **Fleet** is the machines: which are online, the commit each runs, the Claude account each is logged in to and its usage, how many cylinders it has, how its machine is doing, what it is assigned.
- **Repositories** is where Shipyard is connected to GitHub and where work is given out: subscribe to a repository, and assign it to a fleet member.
- **Settings** is how Shipyard runs, platform-wide: the engine defaults — the model and effort for each development phase — that every repository uses unless its own settings on Repositories say otherwise.
- **The inbox**, down the right-hand edge, is everything waiting on a person: a PR to approve, and whatever is stopping work across the fleet.

The menu down the left folds to its icons.

## How it fits together

```text
        you ───────────────▶ yard.outrightmental.com ◀────── GitHub (the Shipyard app)
                               the console · the platform
                                 ▲          │
              every engine event │          │ assignments · decisions · the commit to run
                    (HTTPS, up)  │          ▼  (WebSocket, down)
                 ┌───────────────┴──────────────────┐
                 │                                  │
           fleet member                       fleet member          …one per Claude account
           atlas (a laptop)                   borealis (a server)
           an engine pool                     an engine pool
           acme/atlas-api, acme/atlas-web     acme/xj-music
```

Three rules make the whole thing simple:

1. **A fleet member is one machine and one Claude account.** Its Claude usage is its own, which is why usage is shown per member.
2. **A repository is assigned to exactly one fleet member.** Subscribing to a repository puts its issues on the dashboard; it gets no work done until it is assigned. A member starts assigned to nothing.
3. **The main dashboard is the sum of every member's own.** Because of rule 2, two members never show the same repository, and adding them up is all there is to it.

Each fleet member also opens its own dashboard on its own screen: the same picture, for its own repositories only, **read-only**. It shows what is waiting on a person, and says to approve it in Shipyard.

Shipyard says so in the inbox when a subscribed repository is assigned to no one, when a fleet member is assigned nothing, and when a member with work is offline.

## Kicking it off

Everything below happens once.

### 1. Sign in

Open [yard.outrightmental.com](https://yard.outrightmental.com). You sign in with your Outright Mental ID, the studio's one account, at [id.outrightmental.com](https://id.outrightmental.com): the console sends you there and brings you back, and if you are already signed in there you never see a page. Shipyard has no passwords and no list of operators of its own. Whether an account may open Shipyard is granted at Outright Mental ID by an admin there, and an account without it is told so there and is not sent back.

### 2. Connect GitHub

**Repositories → Create the GitHub App.** Shipyard works on GitHub as a GitHub App of its own, made for your organization. Creating it takes one confirmation on GitHub; nothing secret is typed or pasted. GitHub sends you back, and Shipyard asks you to **Install on GitHub**: choose the repositories it may work on.

An app, rather than someone's token, because its access is exactly the repositories it is installed on, what it does on GitHub is done in its own name, and no machine ever has to hold a GitHub credential.

### 3. Subscribe to repositories

**Repositories** lists every repository the app can see. **Subscribe** to the ones Shipyard should work. Their open issues appear on the dashboard at once, dimmed and marked `unassigned`.

### 4. Enroll a machine

**Fleet → Enroll a machine** gives you a code that lasts fifteen minutes and enrolls one machine, once. On the machine — signed in to the Claude account it is to work with (`claude login`), with Node 22 or later and git:

```bash
git clone https://github.com/outrightmental/shipyard.git shipyard-fleet
```

```bash
cd shipyard-fleet
```

```bash
npm ci
```

```bash
npm run enroll -- --code enr_…
```

The script checks the machine, puts right what it can, redeems the code, installs the member as a service that starts with the machine, and waits until Shipyard shows it online. The machine's browser opens its own dashboard, fullscreen and with no window chrome.

What it checks, on every system a member runs on, besides Node, git and the Claude CLI's login:

| | |
| --- | --- |
| Memory | How many cylinders it holds, at `memory_per_cylinder_gb` each after 2 GB for the system. The member never runs more, whatever the Fleet page asks. |
| Disk | Free space on the disk the checkouts are on, at least `min_free_disk_gb`. |
| System logs (Linux) | Logs a syslog daemon writes, such as `/var/log/syslog` and `/var/log/auth.log`, are rotated once past 256 MB, and logrotate runs every 15 minutes. If not, it writes `/etc/logrotate.d/00-shipyard-log-cap` and a drop-in for `logrotate.timer` (or a cron file). It never edits a file a package owns. |
| Login keyring (Linux, GNOME) | It opens with no password, so nothing the member's agents run waits on one nobody is there to type. Only you can change it, so the script says how. |
| Sleep | The machine never sleeps when idle on mains power. If it does, the script turns that off. |

What needs root is written as one script, shown in full. The script runs it with `sudo`, so you type your own password in your own terminal. Run the script as often as you like: it changes only what is not yet right, and a member already installed as it would be, and running, is left running. It ends by listing anything left for you to do.

### 5. Assign

Back on **Repositories**, choose the fleet member beside each repository. The member starts on it within a cycle, with no restart.

That is all. Write issues.

## A fleet member

A fleet member is Shipyard's engine pool with its orders coming from the platform. How it works an issue — the labels, the dependency phrases, the review loop, Project SDLC — is all [the engine's](design/ENGINE.md) and is described there.

**It holds no GitHub credential.** It asks Shipyard for a token that reaches only its repositories and lasts an hour, and renews it before it runs out. Its commits are the GitHub App's own.

**It keeps itself on Shipyard's commit.** There is no staging: `main` is what runs. Every answer Shipyard gives a member names the commit it runs, and a member on another commit finishes what its agents are doing, fast-forwards its checkout to exactly that commit, and restarts. If it cannot — the checkout has local changes, or is on another branch — it carries on working, and says why on the Fleet page.

**It carries on without Shipyard.** A member that cannot reach the platform keeps working what it was assigned, and reports when the platform is back.

**It measures the machine it runs on.** Every fifteen seconds it reports how busy the processor is (all of it, and its busiest core), the load average, memory in use, how much disk is free where its checkouts are kept, how long Shipyard took to answer it, how late its own process is running, and how long the machine has been up. Each member's heading on the dashboard reads as many of these as it has room for, most telling first, in columns the whole fleet shares; clicking the heading says all of them, and so does the Fleet page. A reading is in trim until it is the thing to look at, then yellow, then red. Nothing is installed to measure it: it is what Node has on every system a member runs on, so Windows, which keeps no load average, reports none. A member that is away says nothing of its machine.

| | |
| --- | --- |
| Its enrollment and token | `~/.shipyard/` (`SHIPYARD_HOME`) |
| Its log | `~/.shipyard/fleet.log` (Linux: `journalctl --user -u shipyard-fleet -f`) |
| Its own settings | `~/.shipyard/env.yaml`: how long a run may take, how much disk to keep free, its dashboard's port, whether its dashboard opens fullscreen. See [`fleet.env.example.yaml`](fleet.env.example.yaml). What it works on and the models and effort its engines use are never set here: they come from Shipyard (**Settings → Engine defaults**, and each repository's own settings), and a key for them in this file is ignored with a line in the member's log. |
| Its checkouts and scratch | `~/.shipyard/checkouts` and `~/.shipyard/tmp`, whatever `SHIPYARD_HOME` says. A machine that kept them in the engine's old home directory, `~/.yoke/`, has them moved there the first time it starts. The checkouts of a repository assigned away from the member, and of one it worked before it was enrolled, are removed once they have sat unused for a day, or for `checkout_retention_hours` if that is longer; its clone of the repository, with its branches, is kept. |
| Its screen | The member opens its dashboard fullscreen, with no address bar, tabs or title bar: the kiosk mode of Google Chrome, Microsoft Edge, Chromium, Brave or Firefox, the first one installed, on a profile of its own in `~/.shipyard/dashboard-browser`. With none of them it opens the default browser in an ordinary window, and its log says so. Alt+F4 (⌘Q on macOS) closes it; the member opens it again the next time it starts with no dashboard open. `dashboard_fullscreen: false` in its `env.yaml` opens an ordinary window instead. |
| Run it by hand | `npm run fleet` |
| Check it and put it right | `npm run enroll` in its checkout, with no code: it keeps its enrollment and token, and puts right what it can |
| Enroll it again | `npm run enroll -- --code <a new code>`: it stays the member it was, with its name and its repositories |
| Retire it | **Fleet → Retire**. Its token stops working at once and the machine stops. |

How many cylinders a member has — how many pieces of work it runs at once — is the member's own number. It is six to begin with and is set on the Fleet page, member by member; the machine does not set it. The member restarts between runs to take a new one. A member never runs more cylinders than its machine's memory holds: 1.5 GB each, after 2 GB for the system, so three on a machine with 8 GB. Its log says when it runs fewer than the Fleet page asks for. It also starts no new work while less memory is to be had than one more cylinder takes. Both follow the machine's own `memory_per_cylinder_gb`.

## How it is run

There is no staging. **Every push to `main` deploys**: [`deploy.yml`](.github/workflows/deploy.yml) type-checks, runs the tests, builds the function and the console, applies `infra/`, and then checks that the platform reports the commit it just deployed. Every fleet member then brings itself to that commit.

The platform is serverless, and one Terraform root:

| | |
| --- | --- |
| The console | a static build in S3 behind CloudFront at `yard.outrightmental.com` (and at `shipyard.outright.io`, below) |
| The platform | one Lambda, behind an HTTP API (the console, the fleet, GitHub's webhooks) and a WebSocket API at `ws.shipyard.outright.io` (the push channel) |
| Its state | one DynamoDB table |
| Sign-in | Outright Mental ID (`id.outrightmental.com`), by OpenID Connect: the console is its public client `shipyard`, and the API takes only access tokens issued for that client. Nothing of it is owned here. |
| The GitHub App's key | SSM, written when you connect GitHub; never in the table or the repository |
| The fleet's Claude quota | told to Signal as each member reads it, by the function as the role it runs as: the request is signed, and no token is held anywhere. Each reading names its account by a digest of the login's address, which the member asks Anthropic's profile endpoint for once per login token, and Signal matches it to the subscription whose address it holds: the address is never on a reading, and is never told to Signal. The member says the address only to Shipyard, with its other reports, so the Fleet page can name the account on its card. Signal's own Terraform (`outrightmental/operations`) publishes the route's address and ARN in SSM (`/signal/tell-by-role/url`, `/signal/tell-by-role/arn`), so it is applied first. An older deploy read a token from `/shipyard/signal-tell-token`: if that parameter was ever written, nothing reads it now and the operator can delete it |

Three Terraform roots, all in the studio's shared state bucket:

| Root | State key | Applied by | Owns |
| --- | --- | --- | --- |
| [`infra/`](infra/main.tf) | `shipyard` | the Deploy workflow | the platform |
| [`infra/bootstrap/`](infra/bootstrap/main.tf) | `shipyard-bootstrap` | a person, once | the role GitHub Actions deploys as, through OIDC. No AWS key is stored anywhere. |
| [`infra/github/`](infra/github/main.tf) | `shipyard-github` | a person, once | this repository's settings, and the Actions secret the deploy reads |

This repository is public, so nothing that identifies the account or an operator is in it: the deploy role's ARN is an Actions secret, masked in the workflow's log, and the account's id is read from the caller's identity rather than written down. The identity provider's address and the console's client id there are public by nature, and are written down (`infra/main.tf`, `infra/locals.tf`).

### Its two names

The console and the platform answer at `yard.outrightmental.com`, in the studio's zone, since 2026-12. For its first day there the name was `shipyard.outrightmental.com`; that name was given up on 2026-12-12, and nothing answers at it, not even a redirect. Until the move they were at `shipyard.outright.io`, and that name stays on the same distribution as the service host (`infra/main.tf`, `service_host`), because it is the address everything that is not a person was given: every fleet member enrolled before the move holds it in its `fleet.json`, and a GitHub App connected before it delivers its webhook there.

| On `shipyard.outright.io` | |
| --- | --- |
| The platform's paths (`/api/…`, `/fleet/…`, `/enroll`, `/hooks/…`, `/healthz`) | answered as on the console's name, and never redirected: a redirect turns a POST into a GET, and a client drops its `Authorization` header when it is sent to another host |
| A page | 301 to the same path and query on `yard.outrightmental.com` (`infra/functions/console-route.js`) |

A machine enrolled from now on is given the new name as its platform's address. The push channel, `ws.shipyard.outright.io`, did not move. Outright Mental ID keeps the old name registered beside the new one for the client `shipyard`, so a console still open there can refresh and sign out; a console open across the move is reloaded and signs in again at the new name, since a session belongs to the address it was made at.

### How a person is signed in

| | |
| --- | --- |
| The console | goes to `id.outrightmental.com/oauth/authorize` (authorization code with PKCE, no client secret), is answered on `/auth/callback`, and redeems the code at `/oauth/token`. That path is the provider's alone: GitHub's returns come to `/`, so the two are never confused. |
| Every call | carries the access token (fifteen minutes) as the bearer, on `/api/…` and in the socket's address. It is refreshed a minute before it expires with a refresh token that rotates on every use. |
| `/api/…` | API Gateway's JWT authorizer verifies the token against the issuer's key set: signature, issuer, audience `shipyard`, expiry. |
| The socket | has no authorizer (a fleet member connects to it with a token of its own), so the function verifies a console's token itself at `$connect` (`src/platform/jwt.ts`), by the same rules. |
| Signing out | revokes the refresh token and ends the session at Outright Mental ID. |

A fleet member is not a person and signs in to nothing: its enroll code, its own token, and GitHub's webhook signature are as they were.

### Moving sign-in to Outright Mental ID: the rollout order

The console was at `shipyard.outright.io` then, and the steps name it as it was.

This is done once, by the owner. There is no staging, and every merge to `main` is deployed and then pulled by every fleet member, so the switch is live the moment it merges. The change touches nothing a fleet member runs but one optional field of the shared protocol; members restart on the new commit as they do after any merge.

**Before merging**

1. Outright Mental ID is live at `https://id.outrightmental.com`: `/.well-known/openid-configuration` and `/.well-known/jwks.json` answer to anyone. API Gateway and the function both read them, and every `/api/…` call is a 401 while they cannot.
   One thing to see for yourself first, because nothing here could try it: that an HTTP API JWT authorizer takes a token whose header says `typ: at+jwt`, as the provider's access tokens do. Point a JWT authorizer on any throwaway HTTP API at the issuer with audience `shipyard`, call it with one real access token, and expect a 200. If it answers 401, do not merge: every `/api/…` call would be refused.
2. The client `shipyard` is registered there with the redirect address `https://shipyard.outright.io/auth/callback`, the allowed origin `https://shipyard.outright.io` (the console calls `/oauth/token` and `/oauth/revoke` from the browser), the post-logout address `https://shipyard.outright.io/`, and refresh tokens on.
3. Every operator has an Outright Mental ID with access to Shipyard granted (or is an admin there). The old Cognito account carries nothing over.
4. Nothing has been applied by hand yet. In particular `infra/bootstrap` and `infra/github` are NOT applied before the merge (see why below).

**The merge**

5. Merge to `main`. The Deploy workflow applies `infra/` as the deploy role, in one apply: the JWT authorizer is repointed in place, the function and `config.json` are given the issuer, the new console is uploaded, and the Cognito user pool, its client and its user, the sign-in pages' CloudFront distribution, certificate, DNS records, S3 objects and response headers policy are destroyed. The role still holds `cognito-idp:*`, `cloudfront:*`, `acm:*` and the `*.shipyard.outright.io` records at this point, and the destroy needs all of them.
6. Deleting a CloudFront distribution is slow (it is disabled, then deleted), and the job stops at forty minutes. If it is cut short, run the workflow again from the Actions tab: the apply picks up where it stopped. If it says the state is locked, the cut-short run left its lock: `terraform -chdir=infra force-unlock <id>` with an administrator's credentials, then run it again.
7. A console that was open across the deploy has the old code and an old token: reload it, and it signs in through Outright Mental ID.
8. The function is updated in two calls, its environment and then its code, so for some seconds the old code runs with the new environment. For that deploy `infra/lambda.tf` also set the two variable names the old code will not start without (`SHIPYARD_COGNITO_ISSUER`, `SHIPYARD_COGNITO_CLIENT_ID`), so the fleet's calls, GitHub's webhooks and the tick were answered through that window; only consoles were refused, and they were reloading anyway. The merge after it deleted those two lines. GitHub does not send a failed webhook again on its own: after the deploy, look at the GitHub App's settings, Advanced, Recent deliveries, and redeliver any that failed during it.

**Checking it**

9. The workflow's last step has seen `/healthz` report the commit. Then, by hand: open the console in a private window (it goes to Outright Mental ID and comes back signed in, your call sign at the foot of the menu); the Fleet page shows the members online; `curl -i https://shipyard.outright.io/api/state` answers 401; `auth.shipyard.outright.io` no longer resolves.
10. To go back before step 11, revert the merge: the old pool is recreated empty (a new invitation goes out), which is why the secret and the role's permissions are left alone until here.

**After it works, by hand, in this order**

11. `terraform -chdir=infra/github apply` (with `GITHUB_TOKEN` set, as that root's header says). It deletes the Actions secret `SHIPYARD_OPERATOR_EMAIL`, which nothing reads any more. Before the merge this would have failed every deploy: the old workflow refused to run without it.
12. `terraform -chdir=infra/bootstrap apply`, with an administrator's credentials. It takes `cognito-idp:*` away from the deploy role. Applied before the merge's deploy had finished, the role could not have destroyed the pool. `cloudfront:*` and `acm:*` stay: the console's own distribution and certificate still need them.

Nothing else is applied by hand. The old console's session is removed from a browser the first time the new console loads in it.

## Where things are

| | |
| --- | --- |
| `src/platform/` | the function: the fleet, the repositories, the GitHub App, the relay of every member's events |
| `src/fleet/` | a fleet member: enrolling, the service, the line to Shipyard, keeping itself up to date |
| `src/dashboard/` | the dashboard (the engine's field and inbox) and, in `console/`, the console around it |
| `src/shared/` | what the platform, the fleet and the console all read: the protocol between them |
| `src/*.ts` | Shipyard's engine |
| `console/` | the console's entry page |
| `infra/` | the three Terraform roots |
| `design/` | how the engine works, and how its dashboard is built |

## Working on it

```bash
npm ci
```

```bash
npm run build
```

```bash
npm test
```

**The console, with a made-up fleet** — no platform, no sign-in: one member burning, one held by its usage limit, one offline, and a repository assigned to no one, so every heading, notice and page has something to show.

```bash
npm run demo:console
```

**The dashboard alone**, fed the events a real run emits:

```bash
npm run demo:dashboard
```

**The platform on a local port**, with its table in memory, is `startLocalPlatform` in `src/platform/local.ts`. The fleet member's tests run a real member against it, over real HTTP and a real socket.

**The engine by hand**, on one machine from an `env.yaml`, still works exactly as [its README](design/ENGINE.md) says: `npm run dev`.

The engine under `src/*.ts` is kept close to its `upstream` remote on purpose, so its improvements still merge.
