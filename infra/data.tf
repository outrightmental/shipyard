# Resources owned elsewhere, consumed read-only.

data "aws_caller_identity" "current" {}

# The outright.io zone is the studio's shared infrastructure's; this root only adds records under its three hosts.
data "aws_route53_zone" "outright" {
  name         = "${local.zone_name}."
  private_zone = false
}

# The outrightmental.com zone is the studio site's (outrightmental/OutrightMental, infra/): this root
# adds the console host's records to it, and the record that proves that name to the certificate.
data "aws_route53_zone" "outrightmental" {
  name         = "${local.console_zone_name}."
  private_zone = false
}

locals {
  zone_ids = {
    (local.zone_name)         = data.aws_route53_zone.outright.zone_id
    (local.console_zone_name) = data.aws_route53_zone.outrightmental.zone_id
  }
  # Every name of the platform, each to the zone its records are written in: the zone whose name the
  # host ends with. A host of neither zone finds none, and the plan fails on its record.
  hosts = distinct([var.console_host, var.service_host, var.ws_host])
  zone_id_of = {
    for host in local.hosts :
    host => one([for zone, id in local.zone_ids : id if host == zone || endswith(host, ".${zone}")])
  }
  # The names the console's distribution answers on.
  console_names = distinct([var.console_host, var.service_host])
}

# The AWS-managed CloudFront policies, by name.
data "aws_cloudfront_cache_policy" "caching_disabled" {
  name = "Managed-CachingDisabled"
}

data "aws_cloudfront_cache_policy" "caching_optimized" {
  name = "Managed-CachingOptimized"
}

data "aws_cloudfront_origin_request_policy" "all_viewer_except_host" {
  name = "Managed-AllViewerExceptHostHeader"
}
