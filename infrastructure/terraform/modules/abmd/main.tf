locals {
  confirmations = {
    "gcp-dev"     = "deploy abmd dev"
    "gcp-staging" = "deploy abmd staging"
    "production"  = "deploy abmd production"
  }
  name   = "abmd-${var.short_env}"
  labels = { app = "abmd", environment = var.short_env, owner = "intaillium" }
  # From scripts/generate-contracts.ts. Never edit by hand.
  tables = jsondecode(file("${path.module}/schemas/tables.json")).tables
  apis = [
    "run.googleapis.com",
    "cloudscheduler.googleapis.com",
    "bigquery.googleapis.com",
    "firestore.googleapis.com",
    "storage.googleapis.com",
    "pubsub.googleapis.com",
    "secretmanager.googleapis.com",
    "artifactregistry.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "sts.googleapis.com",
    "logging.googleapis.com",
    "monitoring.googleapis.com",
    "aiplatform.googleapis.com",
    "billingbudgets.googleapis.com",
    "cloudresourcemanager.googleapis.com",
  ]
}

resource "terraform_data" "confirmation" {
  lifecycle {
    precondition {
      condition     = var.deploy_confirmation == local.confirmations[var.environment]
      error_message = "deploy_confirmation does not match this environment. Applying ABMD needs Antz's authorisation."
    }
  }
}

data "google_project" "this" {
  project_id = var.project_id
}

resource "google_project_service" "apis" {
  for_each                   = toset(local.apis)
  project                    = var.project_id
  service                    = each.value
  disable_on_destroy         = false
  disable_dependent_services = false
  depends_on                 = [terraform_data.confirmation]
}
