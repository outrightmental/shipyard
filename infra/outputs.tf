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
  description = "The webhook the GitHub App delivers to (its secret is the app's own, kept in SSM)."
  value       = "https://${var.console_host}/hooks/github"
}

output "table_name" {
  value = aws_dynamodb_table.platform.name
}

output "function_name" {
  value = aws_lambda_function.platform.function_name
}
