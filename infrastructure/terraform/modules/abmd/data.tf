# BigQuery, Firestore, Cloud Storage, Pub/Sub, Secret Manager, Artifact Registry.

resource "google_bigquery_dataset" "core" {
  project                    = var.project_id
  dataset_id                 = "abmd_${var.short_env}"
  location                   = var.region
  description                = "ABMD records: append-only revisions, one table per logical entity. Claude-owned schema."
  labels                     = local.labels
  delete_contents_on_destroy = false
  depends_on                 = [google_project_service.apis]
}

resource "google_bigquery_dataset" "intelligence" {
  project                    = var.project_id
  dataset_id                 = "abmd_intelligence_${var.short_env}"
  location                   = var.region
  description                = "Gemini-owned analytical tables and BigQuery ML models. Schema extensions go here, not in the core dataset."
  labels                     = merge(local.labels, { owner = "gemini" })
  delete_contents_on_destroy = false
  depends_on                 = [google_project_service.apis]
}

resource "google_bigquery_table" "tables" {
  for_each            = local.tables
  project             = var.project_id
  dataset_id          = google_bigquery_dataset.core.dataset_id
  table_id            = each.key
  description         = each.value.description
  labels              = merge(local.labels, { writer = each.value.geminiWrites ? "gemini-workers" : "platform" })
  schema              = jsonencode(each.value.schema)
  clustering          = each.value.clustering
  deletion_protection = true

  time_partitioning {
    type  = each.value.partition.type
    field = each.value.partition.column
  }
}

resource "google_firestore_database" "state" {
  project                           = var.project_id
  name                              = local.name
  location_id                       = var.region
  type                              = "FIRESTORE_NATIVE"
  concurrency_mode                  = "PESSIMISTIC"
  point_in_time_recovery_enablement = "POINT_IN_TIME_RECOVERY_ENABLED"
  delete_protection_state           = "DELETE_PROTECTION_ENABLED"
  deletion_policy                   = "ABANDON"
  depends_on                        = [google_project_service.apis]
}

resource "google_storage_bucket" "buckets" {
  for_each                    = var.retention_days
  project                     = var.project_id
  name                        = "${var.project_id}-${local.name}-${each.key}"
  location                    = var.region
  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  labels                      = merge(local.labels, { content = each.key })

  versioning {
    enabled = true
  }

  lifecycle_rule {
    condition {
      age = each.value
    }
    action {
      type = "Delete"
    }
  }

  lifecycle_rule {
    condition {
      days_since_noncurrent_time = 30
    }
    action {
      type = "Delete"
    }
  }
}

locals {
  topics = ["report-ready", "material-change", "pipeline-status", "observations-ingested", "intelligence-requested"]
}

resource "google_pubsub_topic" "topics" {
  for_each                   = toset(local.topics)
  project                    = var.project_id
  name                       = "${local.name}-${each.key}"
  labels                     = local.labels
  message_retention_duration = "604800s"
  message_storage_policy {
    allowed_persistence_regions = [var.region]
  }
  depends_on = [google_project_service.apis]
}

resource "google_pubsub_topic" "dead_letter" {
  project = var.project_id
  name    = "${local.name}-dead-letter"
  labels  = local.labels
  message_storage_policy {
    allowed_persistence_regions = [var.region]
  }
}

# Report-ready events are pushed to AilliumOS Core with a Google-signed OIDC
# token (audience = the Core URL). Core verifies the token and the
# push service account email before creating notifications.
resource "google_pubsub_subscription" "report_ready_to_core" {
  project                    = var.project_id
  name                       = "${local.name}-report-ready-to-core"
  topic                      = google_pubsub_topic.topics["report-ready"].id
  ack_deadline_seconds       = 60
  message_retention_duration = "604800s"
  labels                     = local.labels

  push_config {
    push_endpoint = var.core_events_url
    oidc_token {
      service_account_email = google_service_account.sa["push"].email
      audience              = var.core_events_url
    }
    attributes = {
      x-goog-version = "v1"
    }
  }

  retry_policy {
    minimum_backoff = "30s"
    maximum_backoff = "600s"
  }

  dead_letter_policy {
    dead_letter_topic     = google_pubsub_topic.dead_letter.id
    max_delivery_attempts = 10
  }
}

resource "google_pubsub_subscription" "dead_letter_hold" {
  project                    = var.project_id
  name                       = "${local.name}-dead-letter-hold"
  topic                      = google_pubsub_topic.dead_letter.id
  message_retention_duration = "604800s"
  labels                     = local.labels
}

resource "google_pubsub_topic_iam_member" "dead_letter_publisher" {
  project = var.project_id
  topic   = google_pubsub_topic.dead_letter.name
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-pubsub.iam.gserviceaccount.com"
}

resource "google_pubsub_subscription_iam_member" "dead_letter_subscriber" {
  project      = var.project_id
  subscription = google_pubsub_subscription.report_ready_to_core.name
  role         = "roles/pubsub.subscriber"
  member       = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-pubsub.iam.gserviceaccount.com"
}

# Secret containers only. Values are added by an operator; Terraform never sees them.
resource "google_secret_manager_secret" "secrets" {
  for_each  = toset(var.secret_names)
  project   = var.project_id
  secret_id = each.value
  labels    = local.labels
  replication {
    user_managed {
      replicas {
        location = var.region
      }
    }
  }
  depends_on = [google_project_service.apis]
}

resource "google_artifact_registry_repository" "images" {
  project       = var.project_id
  location      = var.region
  repository_id = local.name
  format        = "DOCKER"
  description   = "ABMD service images"
  labels        = local.labels

  cleanup_policies {
    id     = "keep-recent"
    action = "KEEP"
    most_recent_versions {
      keep_count = 10
    }
  }
  depends_on = [google_project_service.apis]
}
