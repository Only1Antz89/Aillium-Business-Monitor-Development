# Cloud Run services. No service allows unauthenticated calls.
#
# api, ingestion, mcp: ingress "all" because the AilliumOS VPS is outside
# Google Cloud and cannot reach internal-only ingress. Access is still
# restricted twice: Cloud Run IAM (only the Core caller account, obtained
# through Workload Identity Federation) and the Core-signed assertion.
#
# orchestrator: internal-only ingress. Cloud Scheduler in the same project
# counts as an internal source when it calls the default run.app URL.

locals {
  services = {
    api          = { role = "api", ingress = "INGRESS_TRAFFIC_ALL", timeout = 60, invoker = "core" }
    ingestion    = { role = "ingestion", ingress = "INGRESS_TRAFFIC_ALL", timeout = 300, invoker = "core" }
    mcp          = { role = "mcp", ingress = "INGRESS_TRAFFIC_ALL", timeout = 60, invoker = "core" }
    orchestrator = { role = "orchestrator", ingress = "INGRESS_TRAFFIC_INTERNAL_ONLY", timeout = var.orchestrator_timeout_seconds, invoker = "scheduler" }
  }
  common_env = {
    ABMD_ENV                  = var.environment
    ABMD_GCP_PROJECT_ID       = var.project_id
    ABMD_CORE_ISSUER          = var.core_issuer
    ABMD_CORE_JWKS_URI        = var.core_jwks_uri
    ABMD_CORE_EVENTS_URL      = var.core_events_url
    ABMD_INTAILLIUM_TENANT_ID = var.intaillium_tenant_id
    ABMD_VERTEX_LOCATION      = var.vertex_location
  }
}

resource "google_cloud_run_v2_service" "svc" {
  for_each             = local.services
  project              = var.project_id
  name                 = "${local.name}-${each.key}"
  location             = var.region
  ingress              = each.value.ingress
  labels               = local.labels
  deletion_protection  = true
  invoker_iam_disabled = false
  # Stable audiences so callers need not know the generated URL.
  custom_audiences = ["${local.name}-${each.key}"]

  template {
    service_account                  = google_service_account.sa[each.key].email
    timeout                          = "${each.value.timeout}s"
    max_instance_request_concurrency = each.key == "orchestrator" ? 1 : 20
    labels                           = local.labels

    scaling {
      min_instance_count = 0
      max_instance_count = var.max_instances
    }

    containers {
      image = var.image
      args  = [each.value.role]

      resources {
        limits = {
          cpu    = "1"
          memory = each.key == "orchestrator" ? "1Gi" : "512Mi"
        }
        cpu_idle          = true
        startup_cpu_boost = false
      }

      dynamic "env" {
        for_each = merge(local.common_env, each.key == "orchestrator" ? {
          ABMD_INTERNAL_AUDIENCE          = "${local.name}-orchestrator"
          ABMD_SCHEDULER_SERVICE_ACCOUNTS = google_service_account.sa["scheduler"].email
        } : {})
        content {
          name  = env.key
          value = env.value
        }
      }

      startup_probe {
        http_get {
          path = "/healthz"
        }
        period_seconds    = 5
        failure_threshold = 6
      }
    }
  }

  # A new revision starts serving (and the orchestrator touches BigQuery at
  # boot) straight away, so its permissions must exist first.
  depends_on = [
    google_project_service.apis,
    google_firestore_database.state,
    google_project_iam_member.bq_job_user,
    google_bigquery_dataset_iam_member.editors,
    google_bigquery_dataset_iam_member.mcp_viewer,
    google_bigquery_table_iam_member.mcp_audit,
    google_bigquery_dataset_iam_member.intelligence_editor,
    google_project_iam_member.datastore_user,
    google_storage_bucket_iam_member.orchestrator_create,
    google_storage_bucket_iam_member.readers,
    google_pubsub_topic_iam_member.publishers,
    google_project_iam_member.orchestrator_vertex,
    google_secret_manager_secret_iam_member.orchestrator_secrets,
    google_project_iam_member.log_writer,
    google_project_iam_member.metric_writer,
  ]
}

resource "google_cloud_run_v2_service_iam_member" "invoker" {
  for_each = local.services
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.svc[each.key].name
  role     = "roles/run.invoker"
  member   = google_service_account.sa[each.value.invoker].member
}

# Scheduler targets on the orchestrator. Every call is idempotent.
locals {
  jobs = {
    daily       = { path = "/internal/daily", schedule = var.daily_cron, description = "Daily cycle for each enabled business" }
    month-close = { path = "/internal/month-close", schedule = "20 * * * *", description = "Start or resume the previous month's close once it is due" }
    resume      = { path = "/internal/resume", schedule = "*/10 * * * *", description = "Resume waiting or running pipeline runs" }
    outbox      = { path = "/internal/outbox", schedule = "*/5 * * * *", description = "Deliver pending report-ready events" }
  }
}

resource "google_cloud_scheduler_job" "jobs" {
  for_each         = local.jobs
  project          = var.project_id
  region           = var.region
  name             = "${local.name}-${each.key}"
  description      = each.value.description
  schedule         = each.value.schedule
  time_zone        = "Europe/London"
  attempt_deadline = "${min(var.orchestrator_timeout_seconds, 1800)}s"
  paused           = var.scheduler_paused

  retry_config {
    retry_count          = 1
    min_backoff_duration = "60s"
  }

  http_target {
    http_method = "POST"
    uri         = "${google_cloud_run_v2_service.svc["orchestrator"].uri}${each.value.path}"
    oidc_token {
      service_account_email = google_service_account.sa["scheduler"].email
      audience              = "${local.name}-orchestrator"
    }
  }
}
