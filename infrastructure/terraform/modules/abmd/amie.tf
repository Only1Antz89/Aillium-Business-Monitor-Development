# AMIE: Aillium Market Intelligence Engine.
#
# Two Cloud Run Jobs (daily collection, weekly trends) on the AMIE image,
# started by Cloud Scheduler through the Cloud Run Admin API. Jobs have no
# HTTP endpoint at all. The job's own account can read and write the ABMD
# dataset and Firestore state, and nothing else: no Vertex AI, no secrets.
#
# Free public sources only; no model calls. Cost is Cloud Run job CPU time
# (a few minutes a day), inside the project's existing £10 budget alert.

variable "amie_image" {
  description = "AMIE job image (built with `--target amie`). Empty disables AMIE."
  type        = string
  default     = ""
}

variable "amie_enabled" {
  description = "Let the AMIE jobs collect from the network. False runs them as no-ops."
  type        = bool
  default     = false
}

variable "amie_daily_cron" {
  description = "AMIE daily collection (Europe/London). Before the 04:00 daily cycle so new evidence is included."
  type        = string
  default     = "30 3 * * *"
}

variable "amie_weekly_cron" {
  description = "AMIE weekly trends (Europe/London), Monday after the daily collection."
  type        = string
  default     = "15 5 * * 1"
}

locals {
  amie_on = var.amie_image != ""
  amie_jobs = local.amie_on ? {
    amie-daily  = { arg = "amie-daily", schedule = var.amie_daily_cron, timeout = "3600s", description = "AMIE daily market intelligence collection" }
    amie-weekly = { arg = "amie-weekly", schedule = var.amie_weekly_cron, timeout = "900s", description = "AMIE weekly trend comparison" }
  } : {}
}

resource "google_service_account" "amie" {
  count        = local.amie_on ? 1 : 0
  project      = var.project_id
  account_id   = "${local.name}-amie"
  display_name = "ABMD market intelligence jobs (AMIE)"
  depends_on   = [google_project_service.apis]
}

resource "google_project_iam_member" "amie" {
  for_each = local.amie_on ? toset(["roles/bigquery.jobUser", "roles/datastore.user", "roles/logging.logWriter", "roles/monitoring.metricWriter"]) : toset([])
  project  = var.project_id
  role     = each.key
  member   = google_service_account.amie[0].member
}

resource "google_bigquery_dataset_iam_member" "amie_editor" {
  count      = local.amie_on ? 1 : 0
  project    = var.project_id
  dataset_id = google_bigquery_dataset.core.dataset_id
  role       = "roles/bigquery.dataEditor"
  member     = google_service_account.amie[0].member
}

resource "google_cloud_run_v2_job" "amie" {
  for_each            = local.amie_jobs
  project             = var.project_id
  name                = "${local.name}-${each.key}"
  location            = var.region
  labels              = local.labels
  deletion_protection = false

  template {
    labels      = local.labels
    task_count  = 1
    parallelism = 1
    template {
      service_account = google_service_account.amie[0].email
      timeout         = each.value.timeout
      max_retries     = 1
      containers {
        image = var.amie_image
        args  = [each.value.arg]
        resources {
          limits = { cpu = "1", memory = "1Gi" }
        }
        dynamic "env" {
          for_each = merge(local.common_env, { AMIE_ENABLED = tostring(var.amie_enabled) })
          content {
            name  = env.key
            value = env.value
          }
        }
      }
    }
  }

  depends_on = [google_project_iam_member.amie, google_bigquery_dataset_iam_member.amie_editor, google_firestore_database.state]
}

# The scheduler account may start these jobs and nothing else.
resource "google_cloud_run_v2_job_iam_member" "amie_scheduler" {
  for_each = local.amie_jobs
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_job.amie[each.key].name
  role     = "roles/run.invoker"
  member   = google_service_account.sa["scheduler"].member
}

resource "google_cloud_scheduler_job" "amie" {
  for_each         = local.amie_jobs
  project          = var.project_id
  region           = var.region
  name             = "${local.name}-${each.key}"
  description      = each.value.description
  schedule         = each.value.schedule
  time_zone        = "Europe/London"
  attempt_deadline = "180s"
  paused           = var.scheduler_paused

  retry_config {
    retry_count          = 1
    min_backoff_duration = "300s"
  }

  http_target {
    http_method = "POST"
    uri         = "https://run.googleapis.com/v2/projects/${var.project_id}/locations/${var.region}/jobs/${google_cloud_run_v2_job.amie[each.key].name}:run"
    oauth_token {
      service_account_email = google_service_account.sa["scheduler"].email
      scope                 = "https://www.googleapis.com/auth/cloud-platform"
    }
  }

  depends_on = [google_cloud_run_v2_job_iam_member.amie_scheduler]
}
