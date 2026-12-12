# The console at https://shipyard.outrightmental.com: the static build in a private
# bucket behind CloudFront, the API proxied on the same origin (no CORS, the
# bearer token forwarded), everything else the single-page app (a path with no
# file extension is index.html, /auth/callback among them: it is where Outright
# Mental ID sends the browser back to). config.json is written here from the
# hosts and the identity provider, never bundled.
#
# The one distribution answers on two names (main.tf): the console host, and the
# service host, shipyard.outright.io, the console's address until 2026-12 and
# still the address every fleet member enrolled until then and the GitHub App's
# webhook were given. The platform's paths answer on both and are never
# redirected; a page asked for on the service host is sent to the same page of
# the console host (functions/console-route.js).
#
# THE CONSOLE IS BUILT BEFORE THE APPLY: `npm run build:console`
# (tools/build-console.mjs) writes dist/console/.

# --- Certificate: every name of the platform -------------------------------
# The names are in two zones, and each is proved in its own (data.tf, zone_id_of).

resource "aws_acm_certificate" "platform" {
  domain_name               = var.console_host
  subject_alternative_names = [for host in local.hosts : host if host != var.console_host]
  validation_method         = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "cert_validation" {
  for_each = {
    for dvo in aws_acm_certificate.platform.domain_validation_options :
    dvo.domain_name => { name = dvo.resource_record_name, type = dvo.resource_record_type, record = dvo.resource_record_value }
  }
  zone_id         = local.zone_id_of[each.key]
  name            = each.value.name
  type            = each.value.type
  ttl             = 60
  records         = [each.value.record]
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "platform" {
  certificate_arn         = aws_acm_certificate.platform.arn
  validation_record_fqdns = [for r in aws_route53_record.cert_validation : r.fqdn]
}

# --- The bucket and its files ----------------------------------------------

resource "aws_s3_bucket" "console" {
  bucket = local.console_bucket
}

resource "aws_s3_bucket_public_access_block" "console" {
  bucket                  = aws_s3_bucket.console.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_cloudfront_origin_access_control" "console" {
  name                              = "${local.name}-console"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

data "aws_iam_policy_document" "console_bucket" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.console.arn}/*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.console.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "console" {
  bucket = aws_s3_bucket.console.id
  policy = data.aws_iam_policy_document.console_bucket.json
}

locals {
  console_dist  = "${path.module}/../dist/console"
  console_files = fileset(local.console_dist, "**")
  content_types = {
    html = "text/html; charset=utf-8", js = "text/javascript; charset=utf-8", mjs = "text/javascript; charset=utf-8", css = "text/css; charset=utf-8",
    json = "application/json", svg = "image/svg+xml", png = "image/png", ico = "image/x-icon", woff2 = "font/woff2", woff = "font/woff", map = "application/json",
    txt  = "text/plain", webmanifest = "application/manifest+json", webm = "video/webm", mp4 = "video/mp4",
  }
  console_config = {
    apiBase = "/api"
    wsUrl   = "wss://${var.ws_host}"
    oidc = {
      issuer      = var.identity_issuer
      clientId    = local.identity_client_id
      redirectUri = local.identity_redirect_uri
      scope       = "openid profile email offline_access"
    }
    release = var.release_sha
  }
}

resource "aws_s3_object" "console" {
  for_each = local.console_files

  bucket       = aws_s3_bucket.console.id
  key          = each.value
  source       = "${local.console_dist}/${each.value}"
  etag         = filemd5("${local.console_dist}/${each.value}")
  content_type = lookup(local.content_types, lower(element(split(".", each.value), length(split(".", each.value)) - 1)), "application/octet-stream")
  # Hashed assets forever, the entry page and the config never.
  cache_control = can(regex("^assets/", each.value)) ? "public, max-age=31536000, immutable" : "no-cache"
}

resource "aws_s3_object" "console_config" {
  bucket        = aws_s3_bucket.console.id
  key           = "config.json"
  content       = jsonencode(local.console_config)
  content_type  = "application/json"
  cache_control = "no-cache"
  etag          = md5(jsonencode(local.console_config))
}

# --- The distribution ------------------------------------------------------

resource "aws_cloudfront_response_headers_policy" "console" {
  name = "${local.name}-console-security"

  security_headers_config {
    strict_transport_security {
      access_control_max_age_sec = 63072000
      include_subdomains         = true
      preload                    = true
      override                   = true
    }
    content_type_options {
      override = true
    }
    frame_options {
      frame_option = "DENY"
      override     = true
    }
    referrer_policy {
      referrer_policy = "no-referrer"
      override        = true
    }
  }
}

locals {
  api_origin_domain = replace(aws_apigatewayv2_api.http.api_endpoint, "https://", "")
  # Everything the function answers, on the console's origin: never cached,
  # every viewer header but Host forwarded (the bearer token among them).
  # /auth/callback matches none of these, so it is the app's (the function below).
  api_paths = ["/api/*", "/fleet/*", "/enroll*", "/hooks/*", "/healthz"]
}

# The console's routing, on the static origin only (functions/console-route.js): a page on any name
# but the console host is sent to the same page there; on the console host a path with no file
# extension is the app's (served as index.html); a file is itself. The API behaviors never see this
# function, so a 404 from the platform stays a 404 to its caller (the console's fetches, a fleet
# member), and nothing a machine or GitHub sends is ever redirected.
resource "aws_cloudfront_function" "spa" {
  name    = "${local.name}-console-spa"
  runtime = "cloudfront-js-2.0"
  comment = "Pages to the console host; index.html for app routes; files as themselves"
  publish = true
  code    = templatefile("${path.module}/functions/console-route.js", { console_host = lower(var.console_host) })
}

resource "aws_cloudfront_distribution" "console" {
  enabled             = true
  is_ipv6_enabled     = true
  comment             = var.console_host
  http_version        = "http2and3"
  aliases             = local.console_names
  default_root_object = "index.html"
  price_class         = "PriceClass_100"

  origin {
    domain_name              = aws_s3_bucket.console.bucket_regional_domain_name
    origin_id                = "console"
    origin_access_control_id = aws_cloudfront_origin_access_control.console.id
  }

  origin {
    domain_name = local.api_origin_domain
    origin_id   = "api"
    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  # The app: cached hard (hashed assets), the entry page and config.json say no-cache themselves.
  default_cache_behavior {
    target_origin_id           = "console"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD", "OPTIONS"]
    cached_methods             = ["GET", "HEAD"]
    cache_policy_id            = data.aws_cloudfront_cache_policy.caching_optimized.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.console.id
    compress                   = true

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.spa.arn
    }
  }

  dynamic "ordered_cache_behavior" {
    for_each = local.api_paths
    content {
      path_pattern               = ordered_cache_behavior.value
      target_origin_id           = "api"
      viewer_protocol_policy     = "https-only"
      allowed_methods            = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
      cached_methods             = ["GET", "HEAD"]
      cache_policy_id            = data.aws_cloudfront_cache_policy.caching_disabled.id
      origin_request_policy_id   = data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id
      response_headers_policy_id = aws_cloudfront_response_headers_policy.console.id
      compress                   = true
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.platform.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

# One address record of each kind for each name the distribution answers on, each in its own zone
# (data.tf, zone_id_of).
resource "aws_route53_record" "console_a" {
  for_each = toset(local.console_names)

  zone_id = local.zone_id_of[each.value]
  name    = each.value
  type    = "A"
  alias {
    name                   = aws_cloudfront_distribution.console.domain_name
    zone_id                = aws_cloudfront_distribution.console.hosted_zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "console_aaaa" {
  for_each = toset(local.console_names)

  zone_id = local.zone_id_of[each.value]
  name    = each.value
  type    = "AAAA"
  alias {
    name                   = aws_cloudfront_distribution.console.domain_name
    zone_id                = aws_cloudfront_distribution.console.hosted_zone_id
    evaluate_target_health = false
  }
}

# The pair that was the console host's until 2026-12 is the service host's now: the same records, kept
# where they are, so the name that every fleet member and the GitHub App were given never stops resolving.
moved {
  from = aws_route53_record.console_a
  to   = aws_route53_record.console_a["shipyard.outright.io"]
}

moved {
  from = aws_route53_record.console_aaaa
  to   = aws_route53_record.console_aaaa["shipyard.outright.io"]
}
