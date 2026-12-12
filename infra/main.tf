# Shipyard as one serverless platform (#1).
#
# One Terraform root owns the whole platform, and never a repository or a
# machine: subscribing to a repository and enrolling a fleet member are console
# actions (rows in the table). What is here:
#
#   - The table: one DynamoDB table, on demand, single-table layout, with TTL
#     and point-in-time recovery (dynamodb.tf).
#   - The function: one Lambda for every event the platform receives — the
#     console's HTTP API, the fleet's HTTP API, the WebSocket API, the schedule
#     (lambda.tf).
#   - The HTTP API with a JWT authorizer on /api/*, and the WebSocket API with
#     its own hostname (api.tf, websocket.tf). People sign in at Outright
#     Mental ID (var.identity_issuer), which this root only reads over HTTPS:
#     it owns no user pool, no sign-in pages and no list of operators. Who may
#     open Shipyard is granted there.
#   - The console: the static build in S3 behind CloudFront at the console
#     host, the API proxied on the same origin (console.tf).
#   - The one schedule: the tick that keeps the platform's own view of
#     unassigned repositories fresh and clears stale connections (scheduler.tf).
#
# There is no staging: main is production. The Deploy workflow
# (.github/workflows/deploy.yml) applies this root on every push to main, as
# the role infra/bootstrap/ creates. Apply it from a laptop with an
# administrator's credentials the first time (the function and the console are
# built before the apply):
#
#   npm ci && npm run build:lambda && npm run build:console
#   terraform -chdir=infra init
#   terraform -chdir=infra apply

terraform {
  required_version = ">= 1.11.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.4"
    }
  }

  # The studio's shared state bucket, under this project's own key, with S3-native locking.
  backend "s3" {
    bucket       = "outrightmental-terraform-state"
    key          = "shipyard"
    region       = "us-east-1"
    use_lockfile = true
  }
}

# us-east-1 throughout: CloudFront's certificate must be here, and so is everything else of the studio's.
provider "aws" {
  region = local.aws_region

  default_tags {
    tags = local.tags
  }
}

variable "console_host" {
  description = "Where a person opens the console, in the outrightmental.com zone. Outright Mental ID sends a sign-in back to this host and no other (https://<host>/auth/callback, registered there), and a machine enrolled from now on is given it as its platform's address. It was shipyard.outright.io until the move of 2026-12."
  type        = string
  default     = "shipyard.outrightmental.com"
}

variable "service_host" {
  description = "The address everything that is not a person was given before 2026-12, in the outright.io zone: every fleet member enrolled until then (its fleet.json) and the GitHub App's webhook. The platform's paths answer on it as on the console host and are never redirected; a page asked for there is sent to the same page of the console host."
  type        = string
  default     = "shipyard.outright.io"
}

variable "ws_host" {
  description = "The WebSocket API's hostname, in the outright.io zone."
  type        = string
  default     = "ws.shipyard.outright.io"
}

variable "identity_issuer" {
  description = "Outright Mental ID, where every person signs in: the issuer of the console's tokens, exactly as it names itself in a token's iss (no trailing slash). Its key set is read from here by API Gateway and by the function."
  type        = string
  default     = "https://id.outrightmental.com"

  validation {
    condition     = can(regex("^https://[^/]+$", var.identity_issuer))
    error_message = "The issuer is an https origin with no path and no trailing slash."
  }
}

variable "tell_signal" {
  description = "Whether the function tells Signal each fleet member's reading of its Claude account's quota (src/platform/signal.ts). It tells as the role it runs as, with no token, at the address Signal's own Terraform publishes in SSM (/signal/tell-by-role/url), so no address is typed here. False switches the telling off: the two parameters are not read, the function is given no address and its role no leave to call Signal."
  type        = bool
  default     = true
}

variable "release_sha" {
  description = "The commit this deploy carries, stamped into the function's environment (the deploy workflow sets it). Fleet members bring themselves to it."
  type        = string
  default     = "local"
}
