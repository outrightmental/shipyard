# Runner members: the organization's GitHub Actions, on our own machines

A **runner member** is a fleet member that runs the organization's GitHub Actions jobs instead of coding agents. It is a Linux machine enrolled with the same one-time code as any other member, with `--runner`. It keeps copies of GitHub's own runner ([actions/runner](https://github.com/actions/runner)) registered to the organization, one per cylinder, and every job they run is on Shipyard's dashboard the way an engine's work is: a reactor while it runs, `RUNNING CI · test` in its repository, with its clock.

This is where everything about running our own Actions lives: the platform's side (`src/platform/runners.ts`), the member's (`src/fleet/runner/`), the GitHub App's permission and event (`src/platform/github-app.ts`), the organization's switch (`infra/github/runners.tf`), and the script that moves the workflows (`tools/move-ubuntu-jobs.sh`).

## How it fits together

```text
  a workflow, runs-on: ${{ vars.UBUNTU_RUNNER || 'om-ubuntu' }}
        │
        ▼
     GitHub ──── workflow_job: queued · in_progress · completed ───▶ shipyard.outright.io/hooks/github
        │                                                                    │
        │ the job, to whichever runner                                       │ relayed as the member's own events:
        │ labelled om-ubuntu is free                                         │ action-start, action-complete | action-error,
        ▼                                                                    │ engine-idle
  om-runner (a runner member)                                                ▼
    shipyard-<id>-1 … shipyard-<id>-N   each a systemd service      the dashboard: the member's heading,
    the member itself: enrolled, measured, kept on Shipyard's       a reactor per running job
    commit, keeping its runners as Shipyard says
```

- **Its runners are named for it.** `shipyard-<memberId>-<n>`: the platform reads the member and the cylinder back off the `runner_name` GitHub puts on each job.
- **They are services of their own.** The member stops, updates itself to Shipyard's commit and starts again without touching a running job.
- **It holds no GitHub credential.** It asks Shipyard for a runner registration token, or a removal token, when it needs one (`POST /fleet/runner-token`); Shipyard mints it as the GitHub App, with a token that can do nothing else.
- **Its cylinders are its runners.** Set the number on the Fleet page. It starts at what the machine carries: one per four threads and per 4 GB, whichever allows fewer. A runner added is registered within a minute; a runner taken away goes once the job on it ends.
- **It works no repository.** The Repositories page does not offer it, and it never shows as "assigned nothing".
- **Only jobs that ask for its label are Shipyard's.** A job that asked for `om-ubuntu` (the platform's `runner_label`) and has waited five minutes for a runner is an inbox card: usually the machine is down. A job on GitHub's own runners is not shown.
- **A missed webhook is put right.** Every two minutes the tick asks GitHub which of the organization's runners are busy. A job still drawn as running on a runner that is idle or gone is taken off.

## Once, on GitHub

1. **The app's permission and event.** On the GitHub App's settings (the console links to them from the inbox while they are missing), under *Permissions & events*:
   - Organization permissions → **Self-hosted runners: Read and write**.
   - Subscribe to events → **Workflow job**.

   Save. GitHub then asks the organization to accept the new permission: accept it on the app's installation (*Organization settings → GitHub Apps → Configure*). An app created by the console from this commit on asks for both from the start.
2. **The app's installation sees every private repository** whose jobs should run here: *All repositories* is simplest. It is told of jobs only in the repositories it is installed on.
3. **The Default runner group.** *Organization settings → Actions → Runner groups → Default*: repository access **All repositories**, and **Allow public repositories left off**. Anyone can open a pull request on a public repository; it must never run on our machine. Public repositories also get GitHub's Linux runners free.
4. **The organization's switch.** Apply `infra/github` once (it now sets the organization's Actions variable `UBUNTU_RUNNER = om-ubuntu`; see the file for the token it needs):

   ```bash
   gh auth refresh -s admin:org
   export GITHUB_TOKEN=$(gh auth token)
   terraform -chdir=infra/github init
   terraform -chdir=infra/github apply
   ```

## The machine

Ubuntu 24.04 LTS Server, x64 (arm64 works too). Give it one job: anything else on it — keys, browser sessions, cloud logins — can be read by any workflow in any private repository.

**Install and harden.** Use the entire disk with LVM and no disk encryption (an encrypted disk waits for a passphrase after every reboot). Hostname `om-runner`; install OpenSSH server and nothing else. Set the BIOS to power on after a power cut. Then:

```bash
sudo apt update && sudo apt full-upgrade -y
sudo apt install -y unattended-upgrades && sudo dpkg-reconfigure -plow unattended-upgrades
sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
sudo ufw allow OpenSSH && sudo ufw --force enable
sudo sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config && sudo systemctl restart ssh
```

**Docker** (jobs with `container:` or `services:` need it), from Docker's own repository:

```bash
sudo apt install -y ca-certificates curl gnupg
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
echo '{ "log-driver": "json-file", "log-opts": { "max-size": "50m", "max-file": "3" } }' | sudo tee /etc/docker/daemon.json
sudo systemctl restart docker
```

**What workflows assume.** GitHub's image has hundreds of tools; this starts with the common ones. Languages come from each workflow's `actions/setup-*` steps.

```bash
sudo apt install -y build-essential pkg-config libssl-dev git git-lfs jq unzip zip xz-utils zstd rsync wget file \
  python3 python3-venv python3-pip pipx sqlite3 gh
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs   # the member runs on Node 22
```

**The runner user.** Jobs run as `gha`, with Docker and passwordless sudo, as on GitHub's own runners (many workflows `sudo apt-get install`). Both make it root on this machine, which is why the machine holds nothing else. The member installs each runner's service with `sudo -n`.

```bash
sudo adduser --disabled-password --gecos "GitHub Actions runner" gha
sudo usermod -aG docker gha
echo 'gha ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/gha && sudo chmod 0440 /etc/sudoers.d/gha && sudo visudo -c
sudo loginctl enable-linger gha   # its services run with no one logged in
```

## Enroll it

**Fleet → Enroll a machine** in the console gives a code (fifteen minutes, one machine, once). On the machine:

```bash
sudo -iu gha
export XDG_RUNTIME_DIR=/run/user/$(id -u)    # so systemctl --user reaches gha's own service manager
git clone https://github.com/outrightmental/shipyard.git ~/shipyard-fleet
cd ~/shipyard-fleet
npm ci
npm run enroll -- --code enr_… --runner
```

Step 1 checks the machine: Linux, not root, passwordless sudo, systemd, Docker usable by `gha`. It enrolls the machine as a runner member, installs the member as a service (`shipyard-fleet`, a systemd user unit), and waits until Shipyard shows it online. Within a minute the member downloads GitHub's newest runner (its checksum checked against GitHub's), registers its runners, and starts them as services. They show in *Organization settings → Actions → Runners* as `shipyard-<id>-1` … with the labels `self-hosted`, `Linux`, `X64`, `om-ubuntu`, `shipyard`.

| | |
| --- | --- |
| The member's log | `journalctl --user -u shipyard-fleet -f` (as `gha`, with `XDG_RUNTIME_DIR` set) |
| Its runners | `~/.shipyard/runners/<n>`; their services `systemctl list-units 'actions.runner.*'` |
| What it says is wrong | the Fleet page and the inbox (its note `RUNNERS`) |

## Move the workflows

A job with `runs-on: ubuntu-latest` always goes to GitHub's own runners, even if one of ours carries that label: workflows have to ask for ours. From a laptop signed in with `gh`:

```bash
tools/move-ubuntu-jobs.sh              # a dry run: === for what would change, REVIEW for what needs a person
DRY_RUN=0 tools/move-ubuntu-jobs.sh    # a pull request in each repository it changes
```

Fix the REVIEW lines by hand: a matrix (`os: [ubuntu-latest, macos-latest]` → `om-ubuntu` in place of `ubuntu-latest`), or a list of labels. Leave on `ubuntu-latest` on purpose anything that needs GitHub's hardware or its preinstalled SDKs. Merge one low-risk repository's pull request first, and see its job on the dashboard, before the rest.

**To send everything back to GitHub's runners** — the machine is down, or being rebuilt — set the organization's variable `UBUNTU_RUNNER` to `ubuntu-latest` (GitHub's settings, or `-var ubuntu_runner=ubuntu-latest` on `infra/github`). Set it back to `om-ubuntu` when the machine is up. No repository changes.

## Looking after it

- **Disk.** Unlike GitHub's machines, this one keeps every Docker image between jobs. A weekly cron as root: `docker system prune -af --filter until=168h`.
- **Two jobs on one port.** The runners share one Docker: a service on a fixed host port (`'5432:5432'`) in two jobs at once collides. Map the container port alone (`'5432'`) and read the host's from `${{ job.services.postgres.ports['5432'] }}`.
- **Two `apt-get install`s at once** wait for each other instead of failing: `echo 'DPkg::Lock::Timeout "300";' | sudo tee /etc/apt/apt.conf.d/99wait-for-lock`.
- **More or fewer runners**: the Fleet page. **Retire** the member there to stop it; its runners stay registered and running until removed on GitHub (or set the number to 1 first and wait, and they are taken away one by one).
- **The member says `RUNNERS:`** in the inbox: what it could not do — no passwordless sudo, GitHub refused a registration, a service would not start. It tries again every minute.

## What is not done yet

- A job's log is GitHub's: the reactor links to the job, and Shipyard keeps none of it.
- Each runner is long-lived, as GitHub's are when self-hosted: what one job leaves in `~gha` or installs with sudo is there for the next. Ephemeral runners, a fresh one per job, are the next step if that bites.
