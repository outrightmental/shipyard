locals {
  aws_region     = "us-east-1"
  aws_account_id = data.aws_caller_identity.current.account_id

  # The one name everything is called: the table, the function, the APIs, the log groups.
  name = "shipyard"

  table_name     = "shipyard-platform"
  console_bucket = "shipyard-console-${local.aws_account_id}"
  schedule_group = "shipyard"
  # The GitHub App's credentials (its private key, webhook secret and client
  # secret), written by the function when the operator connects GitHub in the
  # console. Never in the table, never in this state.
  ssm_prefix = "/shipyard/"

  # Two zones: the service host and the WebSocket host are in outright.io; the console is in the
  # studio's own, outrightmental.com (data.tf, zone_id_of). Both are the studio's shared
  # infrastructure's: this root only adds records under its own hosts.
  zone_name         = "outright.io"
  console_zone_name = "outrightmental.com"

  # What the console is registered as at Outright Mental ID (var.identity_issuer):
  # its client id, which is also the audience of every token issued for it, and
  # the one address the provider sends the browser back to. Both are public.
  identity_client_id    = "shipyard"
  identity_redirect_uri = "https://${var.console_host}/auth/callback"

  # The repository that deploys this root (bootstrap/).
  github_repo = "outrightmental/shipyard"

  tags = {
    Project     = "Shipyard"
    Environment = "production"
    ManagedBy   = "terraform"
    Repo        = local.github_repo
  }
}
