# ABMD Google Cloud module. NOTHING here has been applied. Applying it
# creates billable resources and needs Antz's explicit authorisation
# (brief sections 7 and 30). See docs/operations/DEPLOYMENT.md.

variable "environment" {
  description = "gcp-dev, gcp-staging or production."
  type        = string
  validation {
    condition     = contains(["gcp-dev", "gcp-staging", "production"], var.environment)
    error_message = "environment must be gcp-dev, gcp-staging or production."
  }
}

variable "deploy_confirmation" {
  description = "Must equal the environment's protection.deployConfirmation (for example \"deploy abmd staging\"). Guards against applying to the wrong environment."
  type        = string
}

variable "project_id" {
  description = "Google Cloud project dedicated to ABMD in this environment."
  type        = string
}

variable "region" {
  description = "Primary region. UK: europe-west2 (London). Not changed silently."
  type        = string
  default     = "europe-west2"
  validation {
    condition     = contains(["europe-west2", "europe-west1", "europe-west4"], var.region)
    error_message = "ABMD runs only in UK or EU regions."
  }
}

variable "vertex_location" {
  description = "Vertex AI location for model calls. Claude Opus 5.5 is served from the eu multi-region endpoint, not europe-west2."
  type        = string
  default     = "eu"
}

variable "image" {
  description = "Container image (Artifact Registry digest) for all ABMD services."
  type        = string
}

variable "short_env" {
  description = "Short name used in resource names: dev, staging or prod."
  type        = string
}

variable "core_issuer" {
  description = "AilliumOS Core assertion issuer (iss)."
  type        = string
}

variable "core_jwks_uri" {
  description = "Public URL of Core's ABMD signing JWKS."
  type        = string
}

variable "core_jwks_json" {
  description = "Core's public JWKS (JSON) for the Workload Identity Federation provider. Public keys only."
  type        = string
}

variable "core_events_url" {
  description = "Core HTTPS endpoint that receives report-ready events (Pub/Sub push with a Google OIDC token)."
  type        = string
}

variable "intaillium_tenant_id" {
  description = "AilliumOS tenant id of IntAillium, the only enabled business."
  type        = string
}

variable "max_instances" {
  description = "Cloud Run max instances per service."
  type        = number
  default     = 2
}

variable "orchestrator_timeout_seconds" {
  description = "Request timeout for the orchestrator (month close can take a while)."
  type        = number
  default     = 3600
}

variable "retention_days" {
  description = "Object retention by bucket."
  type = object({
    evidence  = number
    reports   = number
    snapshots = number
  })
  default = { evidence = 400, reports = 2555, snapshots = 90 }
}

variable "billing_account_id" {
  description = "Billing account for the budget alert. Empty skips the budget (not recommended)."
  type        = string
  default     = ""
}

variable "monthly_budget_gbp" {
  description = "Monthly alert budget in GBP. Alerts only; Google Cloud budgets do not stop spending."
  type        = number
  default     = 50
}

variable "alert_email" {
  description = "Email address for monitoring and budget alerts."
  type        = string
}

variable "secret_names" {
  description = "Secret Manager secrets to create (empty containers; values are added by an operator, never by Terraform)."
  type        = list(string)
  default     = ["abmd-gsc-oauth-client"]
}

variable "daily_cron" {
  description = "Daily cycle schedule (Europe/London)."
  type        = string
  default     = "0 4 * * *"
}

variable "scheduler_paused" {
  description = "Create scheduler jobs paused. Keep true until the environment is authorised to run."
  type        = bool
  default     = true
}

variable "amie_image" {
  description = "Image for the market intelligence job (Dockerfile target amie). Empty = no AMIE job."
  type        = string
  default     = ""
}

variable "amie_cron" {
  description = "When the daily market intelligence job starts (Europe/London)."
  type        = string
  default     = "15 5 * * *"
}

variable "amie_timeout_seconds" {
  description = "Longest one AMIE run may take."
  type        = number
  default     = 2700
}
