output "console_url" {
  value = "https://${var.console_host}"
}

output "websocket_url" {
  value = "wss://${var.ws_host}"
}

output "identity" {
  description = "Where people sign in, and what the console is registered as there."
  value = {
    issuer       = var.identity_issuer
    client_id    = local.identity_client_id
    redirect_uri = local.identity_redirect_uri
  }
}

output "github_webhook_url" {
  description = "Where a GitHub App connected from now on delivers its webhook (its secret is the app's own, kept in SSM). An app connected before 2026-12 delivers to the service host's, which still answers."
  value       = "https://${var.console_host}/hooks/github"
}

output "service_url" {
  description = "The address every fleet member enrolled before 2026-12 and the GitHub App's webhook were given: the platform's paths answer there, and a page is sent to the console."
  value       = "https://${var.service_host}"
}

output "table_name" {
  value = aws_dynamodb_table.platform.name
}

output "function_name" {
  value = aws_lambda_function.platform.function_name
}
