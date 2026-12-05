# The organization's switch for where its Ubuntu jobs run (design/RUNNERS.md).
#
# Every workflow moved onto Shipyard's runner members (tools/move-ubuntu-jobs.sh)
# says
#
#   runs-on: ${{ vars.UBUNTU_RUNNER || 'om-ubuntu' }}
#
# so this one variable decides, for every private repository at once, whether
# those jobs go to a runner member (its label, om-ubuntu) or back to GitHub's
# own runners (ubuntu-latest), with no repository edited. Set it to
# ubuntu-latest while the runner machine is down; set it back when it is up.
# The console says when jobs have waited too long for a runner.
#
# The label is the platform's runner_label (infra/main.tf): keep the two the same.
#
# An organization's variable takes a token with the admin:org scope as well:
#
#   gh auth refresh -s admin:org
#   export GITHUB_TOKEN=$(gh auth token)
#
# Visible to private repositories only: public ones stay on GitHub's runners,
# where a stranger's pull request cannot run code on our machine.

variable "ubuntu_runner" {
  description = "Where the organization's migrated Ubuntu jobs run: om-ubuntu (Shipyard's runner members) or ubuntu-latest (GitHub's own)."
  type        = string
  default     = "om-ubuntu"
}

resource "github_actions_organization_variable" "ubuntu_runner" {
  variable_name = "UBUNTU_RUNNER"
  visibility    = "private"
  value         = var.ubuntu_runner
}

output "organization_variables" {
  description = "The organization's Actions variables this root sets, and what each is."
  value = {
    (github_actions_organization_variable.ubuntu_runner.variable_name) = github_actions_organization_variable.ubuntu_runner.value
  }
}
