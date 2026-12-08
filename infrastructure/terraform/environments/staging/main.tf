# ABMD gcp-staging. NOT APPLIED. Applying creates billable resources and needs
# Antz's explicit authorisation. See docs/operations/DEPLOYMENT.md.
terraform {
  required_version = ">= 1.9"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.12"
    }
  }
  # Remote state in a bucket created by hand before the first plan:
  # backend "gcs" {
  #   bucket = "<project-id>-abmd-tfstate"
  #   prefix = "abmd/staging"
  # }
}

provider "google" {
  project               = var.project_id
  region                = "europe-west2"
  user_project_override = true
  billing_project       = var.project_id
}

module "abmd" {
  source               = "../../modules/abmd"
  environment          = "gcp-staging"
  short_env            = "staging"
  deploy_confirmation  = var.deploy_confirmation
  project_id           = var.project_id
  image                = var.image
  core_issuer          = var.core_issuer
  core_jwks_uri        = var.core_jwks_uri
  core_jwks_json       = var.core_jwks_json
  core_events_url      = var.core_events_url
  intaillium_tenant_id = var.intaillium_tenant_id
  billing_account_id   = var.billing_account_id
  monthly_budget_gbp   = var.monthly_budget_gbp
  alert_email          = var.alert_email
  max_instances        = 2
  scheduler_paused     = var.scheduler_paused
}

variable "deploy_confirmation" { type = string }
variable "project_id" { type = string }
variable "image" { type = string }
variable "core_issuer" { type = string }
variable "core_jwks_uri" { type = string }
variable "core_jwks_json" { type = string }
variable "core_events_url" { type = string }
variable "intaillium_tenant_id" { type = string }
variable "alert_email" { type = string }
variable "billing_account_id" {
  type    = string
  default = ""
}
variable "monthly_budget_gbp" {
  type    = number
  default = 25
}
variable "scheduler_paused" {
  type    = bool
  default = true
}

output "abmd" {
  value = {
    service_urls                = module.abmd.service_urls
    service_audiences           = module.abmd.service_audiences
    core_caller_service_account = module.abmd.core_caller_service_account
    workload_identity_provider  = module.abmd.workload_identity_provider
    push_service_account        = module.abmd.push_service_account
    artifact_repository         = module.abmd.artifact_repository
  }
}
