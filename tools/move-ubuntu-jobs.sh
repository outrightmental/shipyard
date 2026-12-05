#!/usr/bin/env bash
# Move the organization's Ubuntu jobs onto Shipyard's runner members (design/RUNNERS.md).
#
#   tools/move-ubuntu-jobs.sh                 # a dry run: what would change, and what needs a person
#   DRY_RUN=0 tools/move-ubuntu-jobs.sh       # a pull request in every repository it changes
#   ORG=acme tools/move-ubuntu-jobs.sh        # another organization
#
# In every private, unarchived repository of the organization, each line
#
#   runs-on: ubuntu-latest        (or ubuntu-22.04, -24.04, -26.04, quoted or not)
#
# becomes
#
#   runs-on: ${{ vars.UBUNTU_RUNNER || 'om-ubuntu' }}
#
# which runs the job on a runner member, unless the organization's variable
# UBUNTU_RUNNER (infra/github/runners.tf) says ubuntu-latest, when it runs on
# GitHub's own runners again. ARM, ubuntu-slim, macOS and Windows jobs are left
# as they are, and so are public repositories: a stranger's pull request must
# not run on our machine.
#
# Each repository gets a pull request, never a push to its default branch.
# A line the script cannot safely rewrite — a matrix, a list of labels — is
# printed as REVIEW, for a person to change by hand.
#
# Needs the GitHub CLI, signed in (`gh auth login`) as someone who can push to
# the repositories, and perl.
set -euo pipefail

ORG=${ORG:-outrightmental}
LABEL=${LABEL:-om-ubuntu}
BRANCH=${BRANCH:-ci/self-hosted-ubuntu}
DRY_RUN=${DRY_RUN:-1}
export NEW="runs-on: \${{ vars.UBUNTU_RUNNER || '${LABEL}' }}"

WORK=$(mktemp -d)
cd "$WORK"
echo "Moving ${ORG}'s Ubuntu jobs to ${LABEL}$([ "$DRY_RUN" = 0 ] || echo '  (dry run: nothing is pushed)'). Clones in ${WORK}"

changed=0
for repo in $(gh repo list "$ORG" --limit 1000 --visibility private --no-archived --json nameWithOwner -q '.[].nameWithOwner'); do
  name=${repo#*/}
  if ! gh repo clone "$repo" "$name" -- --depth 1 -q 2>/dev/null; then
    echo "skip   $repo (could not clone)"
    continue
  fi
  cd "$name"
  if [ -d .github/workflows ]; then
    # Only the line's own value: [ \t] and [^\n], never \s, which would eat the line's end.
    find .github/workflows -type f \( -name '*.yml' -o -name '*.yaml' \) -print0 |
      xargs -0 -r perl -pi -e 's/^([ \t]*)runs-on:[ \t]*["\x27]?ubuntu-(latest|2[2-6]\.04)["\x27]?[ \t]*(#[^\n]*)?$/$1$ENV{NEW}/'
    { grep -rnE 'runs-on:.*(matrix|\[|ubuntu)' .github/workflows | grep -v "$LABEL" | sed "s|^|REVIEW $repo: |"; } || true
  fi
  if ! git diff --quiet; then
    changed=$((changed + 1))
    echo "=== $repo"
    git --no-pager diff --stat
    if [ "$DRY_RUN" = 0 ]; then
      git checkout -q -b "$BRANCH"
      git commit -qam "ci: run Ubuntu jobs on the organization's runner members"
      git push -q -u origin "$BRANCH"
      gh pr create --repo "$repo" --head "$BRANCH" \
        --title "Run Ubuntu jobs on the organization's runner members" \
        --body "Moves \`runs-on: ubuntu-*\` jobs to Shipyard's runner members (label \`${LABEL}\`). Set the organization variable \`UBUNTU_RUNNER\` to \`ubuntu-latest\` to send them back to GitHub's runners, with no change here. See design/RUNNERS.md in outrightmental/shipyard."
    fi
  fi
  cd "$WORK"
done

echo
echo "${changed} repositor$([ "$changed" = 1 ] && echo y || echo ies) $([ "$DRY_RUN" = 0 ] && echo 'given a pull request' || echo 'would change'). Fix the REVIEW lines by hand."
