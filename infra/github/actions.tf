# What the Deploy workflow reads from the repository (.github/workflows/deploy.yml,
# `secrets.*`): the role it assumes through GitHub's OIDC provider.
#
# A secret, where a private repository would use a variable: it is no
# credential (the role trusts the repository's main branch, not a key), but
# this repository and its workflow logs are public and the role's ARN carries
# the account's id. A secret is masked wherever it appears in a log. No AWS
# key is stored anywhere.
#
# SHIPYARD_OPERATOR_EMAIL was set here while the console had a Cognito user
# pool of its own. People sign in at Outright Mental ID now, so nothing reads
# it: applying this root by hand deletes the secret (see the rollout order in
# the README, which says when).

resource "github_actions_secret" "deploy_role_arn" {
  repository      = github_repository.this.name
  secret_name     = "AWS_DEPLOY_ROLE_ARN"
  plaintext_value = data.terraform_remote_state.bootstrap.outputs.deploy_role_arn
}

output "actions_secrets" {
  description = "The repository's Actions secrets this root sets (their names; never their values)."
  value = [
    github_actions_secret.deploy_role_arn.secret_name,
  ]
}
