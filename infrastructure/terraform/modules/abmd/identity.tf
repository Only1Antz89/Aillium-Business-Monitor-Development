# AilliumOS Core (on the VPS, outside Google Cloud) gets short-lived Google
# credentials through Workload Identity Federation. No service account key
# exists anywhere.
#
# Flow: Core signs a short JWT with its ES256 key (iss = core_issuer,
# aud = this provider, client = "core") -> STS token exchange -> impersonate
# the Core caller account -> generateIdToken for the Cloud Run audience ->
# X-Serverless-Authorization. The same Core key signs the ABMD assertion.

resource "google_iam_workload_identity_pool" "core" {
  project                   = var.project_id
  workload_identity_pool_id = "${local.name}-core"
  display_name              = "AilliumOS Core (${var.short_env})"
  description               = "Identity federation for AilliumOS Core calling ABMD."
  depends_on                = [google_project_service.apis]
}

resource "google_iam_workload_identity_pool_provider" "core" {
  project                            = var.project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.core.workload_identity_pool_id
  workload_identity_pool_provider_id = "core-es256"
  display_name                       = "Core ES256"
  attribute_mapping = {
    "google.subject"   = "assertion.sub"
    "attribute.client" = "assertion.client"
  }
  attribute_condition = "assertion.client == 'core'"
  oidc {
    issuer_uri = var.core_issuer
    # Core's public keys are uploaded directly, so Core needs no public OIDC discovery document.
    jwks_json = var.core_jwks_json
  }
}

locals {
  core_principal = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.core.name}/attribute.client/core"
}

resource "google_service_account_iam_member" "core_wif_user" {
  service_account_id = google_service_account.sa["core"].name
  role               = "roles/iam.workloadIdentityUser"
  member             = local.core_principal
}

resource "google_service_account_iam_member" "core_id_tokens" {
  service_account_id = google_service_account.sa["core"].name
  role               = "roles/iam.serviceAccountOpenIdTokenCreator"
  member             = local.core_principal
}
