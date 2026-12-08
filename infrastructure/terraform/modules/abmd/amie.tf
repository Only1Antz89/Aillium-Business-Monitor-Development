# Aillium Market Intelligence Engine (AMIE): a Cloud Run job, not a service.
# It runs Last30Days (pinned, headless, keyless) and the direct providers,
# writes findings to BigQuery and exits. Nothing listens on a port and no
# one can call it except Cloud Scheduler's own account.
#
# Created only when var.amie_image is set. Its schedule follows
# var.scheduler_paused like every other ABMD schedule.

locals {
  amie_enabled = var.amie_image != ""
}

resource "google_service_account" "amie" {
  count        = local.amie_enabled ? 1 : 0
  project      = var.project_id
  account_id   = "${local.name}-amie"
  display_name = "ABMD market intelligence collection job"
  depends_on   = [google_project_service.apis]
}

# Least privilege: read and append records, read state (pauses, settings),
# write logs. No Vertex, no secrets, no Pub/Sub, no buckets.
resource "google_project_iam_member" "amie_roles" {
  for_each = local.amie_enabled ? toset(["roles/bigquery.jobUser", "roles/datastore.user", "roles/logging.logWriter", "roles/monitoring.metricWriter"]) : toset([])
  project  = var.project_id
  role     = each.value
  member   = google_service_account.amie[0].member
}

resource "google_bigquery_dataset_iam_member" "amie_editor" {
  count      = local.amie_enabled ? 1 : 0
  project    = var.project_id
  dataset_id = google_bigquery_dataset.core.dataset_id
  role       = "roles/bigquery.dataEditor"
  member     = google_service_account.amie[0].member
}

resource "google_cloud_run_v2_job" "amie" {
  count               = local.amie_enabled ? 1 : 0
  project             = var.project_id
  name                = "${local.name}-amie"
  location            = var.region
  labels              = local.labels
  deletion_protection = false

  template {
    labels      = local.labels
    task_count  = 1
    parallelism = 1

    template {
      service_account = google_service_account.amie[0].email
      timeout         = "${var.amie_timeout_seconds}s"
      max_retries     = 1

      containers {
        image = var.amie_image
        args  = ["amie-job"]

        resources {
          limits = {
            cpu    = "1"
            memory = "2Gi"
          }
        }

        dynamic "env" {
          for_each = local.common_env
          content {
            name  = env.key
            value = env.value
          }
        }
      }
    }
  }

  depends_on = [
    google_project_iam_member.amie_roles,
    google_bigquery_dataset_iam_member.amie_editor,
  ]
}

# Scheduler may start this job and nothing else.
resource "google_cloud_run_v2_job_iam_member" "amie_invoker" {
  count    = local.amie_enabled ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_job.amie[0].name
  role     = "roles/run.invoker"
  member   = google_service_account.sa["scheduler"].member
}

resource "google_cloud_scheduler_job" "amie" {
  count            = local.amie_enabled ? 1 : 0
  project          = var.project_id
  region           = var.region
  name             = "${local.name}-amie-daily"
  description      = "Daily market intelligence collection (weekly trends on the research profile's weekly day)"
  schedule         = var.amie_cron
  time_zone        = "Europe/London"
  attempt_deadline = "60s"
  paused           = var.scheduler_paused

  retry_config {
    retry_count = 0
  }

  http_target {
    http_method = "POST"
    uri         = "https://run.googleapis.com/v2/projects/${var.project_id}/locations/${var.region}/jobs/${google_cloud_run_v2_job.amie[0].name}:run"
    oauth_token {
      service_account_email = google_service_account.sa["scheduler"].email
      scope                 = "https://www.googleapis.com/auth/cloud-platform"
    }
  }
}
