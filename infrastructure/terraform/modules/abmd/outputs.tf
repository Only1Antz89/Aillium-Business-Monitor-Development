output "service_urls" {
  description = "Cloud Run URLs (callers should use the custom audiences for ID tokens)."
  value       = { for k, s in google_cloud_run_v2_service.svc : k => s.uri }
}

output "service_audiences" {
  description = "ID token audiences per service."
  value       = { for k, s in google_cloud_run_v2_service.svc : k => s.custom_audiences[0] }
}

output "core_caller_service_account" {
  description = "Account Core impersonates through Workload Identity Federation."
  value       = google_service_account.sa["core"].email
}

output "workload_identity_provider" {
  description = "Provider resource name for Core's STS exchange (audience of Core's federation token)."
  value       = google_iam_workload_identity_pool_provider.core.name
}

output "push_service_account" {
  description = "Email in the OIDC token on report-ready pushes. Core allows only this sender."
  value       = google_service_account.sa["push"].email
}

output "dataset" {
  value = google_bigquery_dataset.core.dataset_id
}

output "intelligence_dataset" {
  value = google_bigquery_dataset.intelligence.dataset_id
}

output "buckets" {
  value = { for k, b in google_storage_bucket.buckets : k => b.name }
}

output "artifact_repository" {
  value = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.images.repository_id}"
}
