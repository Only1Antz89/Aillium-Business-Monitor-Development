# One service account per service, least privilege (brief section 25).

locals {
  service_accounts = {
    api          = "ABMD Business Dev API"
    ingestion    = "ABMD ingestion from AilliumOS"
    mcp          = "ABMD read-only MCP server"
    orchestrator = "ABMD orchestration and intelligence workers"
    scheduler    = "ABMD Cloud Scheduler caller"
    push         = "ABMD Pub/Sub push to AilliumOS"
    core         = "AilliumOS Core caller (via Workload Identity Federation)"
  }
}

resource "google_service_account" "sa" {
  for_each     = local.service_accounts
  project      = var.project_id
  account_id   = "${local.name}-${each.key}"
  display_name = each.value
  depends_on   = [google_project_service.apis]
}

# BigQuery: jobs in the project; data access per dataset.
resource "google_project_iam_member" "bq_job_user" {
  for_each = toset(["api", "ingestion", "mcp", "orchestrator"])
  project  = var.project_id
  role     = "roles/bigquery.jobUser"
  member   = google_service_account.sa[each.key].member
}

resource "google_bigquery_dataset_iam_member" "editors" {
  for_each   = toset(["api", "ingestion", "orchestrator"])
  project    = var.project_id
  dataset_id = google_bigquery_dataset.core.dataset_id
  role       = "roles/bigquery.dataEditor"
  member     = google_service_account.sa[each.key].member
}

resource "google_bigquery_dataset_iam_member" "mcp_viewer" {
  project    = var.project_id
  dataset_id = google_bigquery_dataset.core.dataset_id
  role       = "roles/bigquery.dataViewer"
  member     = google_service_account.sa["mcp"].member
}

# MCP writes only its audit trail.
resource "google_bigquery_table_iam_member" "mcp_audit" {
  project    = var.project_id
  dataset_id = google_bigquery_dataset.core.dataset_id
  table_id   = google_bigquery_table.tables["audit_events"].table_id
  role       = "roles/bigquery.dataEditor"
  member     = google_service_account.sa["mcp"].member
}

resource "google_bigquery_dataset_iam_member" "intelligence_editor" {
  project    = var.project_id
  dataset_id = google_bigquery_dataset.intelligence.dataset_id
  role       = "roles/bigquery.dataEditor"
  member     = google_service_account.sa["orchestrator"].member
}

# Firestore (transactional state: locks, idempotency, budgets, pauses, outbox).
resource "google_project_iam_member" "datastore_user" {
  for_each = toset(["api", "ingestion", "mcp", "orchestrator"])
  project  = var.project_id
  role     = "roles/datastore.user"
  member   = google_service_account.sa[each.key].member
}

# Objects: workers create (write-once) and read; the API reads reports and evidence.
resource "google_storage_bucket_iam_member" "orchestrator_create" {
  for_each = google_storage_bucket.buckets
  bucket   = each.value.name
  role     = "roles/storage.objectCreator"
  member   = google_service_account.sa["orchestrator"].member
}

resource "google_storage_bucket_iam_member" "readers" {
  for_each = { for pair in setproduct(["api", "mcp", "orchestrator"], keys(google_storage_bucket.buckets)) : "${pair[0]}-${pair[1]}" => { sa = pair[0], bucket = pair[1] } }
  bucket   = google_storage_bucket.buckets[each.value.bucket].name
  role     = "roles/storage.objectViewer"
  member   = google_service_account.sa[each.value.sa].member
}

resource "google_pubsub_topic_iam_member" "publishers" {
  for_each = google_pubsub_topic.topics
  project  = var.project_id
  topic    = each.value.name
  role     = "roles/pubsub.publisher"
  member   = google_service_account.sa["orchestrator"].member
}

# Model calls (still disabled in configuration until a budget is approved).
resource "google_project_iam_member" "orchestrator_vertex" {
  project = var.project_id
  role    = "roles/aiplatform.user"
  member  = google_service_account.sa["orchestrator"].member
}

resource "google_secret_manager_secret_iam_member" "orchestrator_secrets" {
  for_each  = google_secret_manager_secret.secrets
  project   = var.project_id
  secret_id = each.value.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.sa["orchestrator"].member
}

resource "google_project_iam_member" "log_writer" {
  for_each = toset(["api", "ingestion", "mcp", "orchestrator"])
  project  = var.project_id
  role     = "roles/logging.logWriter"
  member   = google_service_account.sa[each.key].member
}

resource "google_project_iam_member" "metric_writer" {
  for_each = toset(["api", "ingestion", "mcp", "orchestrator"])
  project  = var.project_id
  role     = "roles/monitoring.metricWriter"
  member   = google_service_account.sa[each.key].member
}

# Pub/Sub needs to mint OIDC tokens as the push account.
resource "google_service_account_iam_member" "pubsub_token_creator" {
  service_account_id = google_service_account.sa["push"].name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-pubsub.iam.gserviceaccount.com"
}
