# Deploying ABMD (prepared, not authorised)

**Nothing in this document has been run.** Each numbered stage below creates
billable resources, changes production or uploads live data, and needs Antz's
explicit go-ahead for that stage. The Terraform roots refuse to apply unless
`deploy_confirmation` is typed exactly (`deploy abmd dev`,
`deploy abmd staging`, `deploy abmd production`).

## 0. Before anything

- [ ] Antz approves the environment (dev first) and a monthly budget in £.
- [ ] Choose the Google Cloud organisation/billing account. Region is fixed to
      `europe-west2` (London); model endpoints must be EU (`eu`). If a model is
      not offered in the required location, leave its profile disabled; never
      substitute a region.
- [ ] Record the lawful basis / LIA and data-processing terms (see
      `SECURITY.md`).
- [ ] Tools: Terraform ≥ 1.9 (CI pins 1.17.3), gcloud, Node 22, OpenSSL.
- [ ] Note: `terraform validate` passes in CI but `plan` has never run;
      run `terraform init && terraform validate` in the env root first.

## 1. Core signing key (on the Mac, written into the VPS env)

```bash
openssl ecparam -name prime256v1 -genkey -noout \
  | openssl pkcs8 -topk8 -nocrypt -out abmd-core-signing.pem
# Public JWK for Terraform (core_jwks_json) and checks:
node -e "const c=require('crypto');const k=c.createPublicKey(require('fs').readFileSync('abmd-core-signing.pem'));console.log(JSON.stringify({keys:[{...k.export({format:'jwk'}),kid:'abmd-1',alg:'ES256',use:'sig'}]}))"
```

Store the PEM only in `/opt/aillium/env/.env` as `ABMD_SIGNING_KEY` (newlines
as `\n`). Delete the local file after. Never commit it.

## 2. Project, state bucket and APIs (dev)

```bash
gcloud projects create aillium-abmd-dev --name="ABMD dev"   # or an existing project
gcloud billing projects link aillium-abmd-dev --billing-account=<id>
gcloud storage buckets create gs://aillium-abmd-dev-abmd-tfstate \
  --location=europe-west2 --uniform-bucket-level-access --public-access-prevention
```

Uncomment the `backend "gcs"` block in `infrastructure/terraform/environments/dev/main.tf`.

## 3. Registry, image, then everything

```bash
cd infrastructure/terraform/environments/dev
cp terraform.tfvars.example terraform.tfvars   # fill in; git-ignored; no secrets
terraform init
terraform plan -out plan.tfplan                 # review with Antz
# Registry first so the image can be pushed:
terraform apply -target=module.abmd.google_project_service.apis \
  -target=module.abmd.google_artifact_registry_repository.images
cd ../../../..
gcloud builds submit --project aillium-abmd-dev --config cloudbuild.yaml \
  --substitutions=_REPO=europe-west2-docker.pkg.dev/aillium-abmd-dev/abmd-dev/abmd,_TAG=$(git rev-parse --short HEAD)
# Pin the digest in terraform.tfvars (image = ...@sha256:...), then:
cd infrastructure/terraform/environments/dev && terraform apply plan.tfplan
terraform output
```

Scheduler jobs are created **paused** (`scheduler_paused = true`).

## 4. Connect Core (VPS) — needs a Core deploy go-ahead

Add to `/opt/aillium/env/.env` (names only; values from `terraform output`):

| Core variable | Value |
|---|---|
| `BUSINESS_MONITOR_ENABLED` | `true` (leave `false` until everything below is set) |
| `ABMD_TENANT_ID` | IntAillium tenant UUID (same as `intaillium_tenant_id`) |
| `ABMD_API_URL`, `ABMD_INGESTION_URL` | `service_urls.api`, `service_urls.ingestion` |
| `ABMD_API_AUDIENCE`, `ABMD_INGESTION_AUDIENCE` | `service_audiences.api`, `service_audiences.ingestion` |
| `ABMD_ASSERTION_ISSUER` | same as `core_issuer` |
| `ABMD_ASSERTION_AUDIENCE` | `abmd-gcp-dev` (`auth.audience` of the environment config) |
| `ABMD_SIGNING_KEY`, `ABMD_SIGNING_KEY_ID` | PEM from step 1, `abmd-1` |
| `ABMD_WIF_PROVIDER` | `workload_identity_provider` |
| `ABMD_CORE_CALLER_SA` | `core_caller_service_account` |
| `ABMD_EVENTS_AUDIENCE` | same string as `core_events_url` |
| `ABMD_PUSH_SA_EMAIL` | `push_service_account` |
| `ABMD_REQUESTER_USER_ID` | optional: the admin who owns summary requests |

Check the public paths through the VPS proxy before applying Terraform:
`core_jwks_uri` must reach Core's `GET /.well-known/abmd-jwks.json` and
`core_events_url` must reach `POST /business-monitor/events` (on this VPS
the Portal reaches Core under `/api`). Compose may not pass every `.env`
line: add the `ABMD_*` names to the core-api service environment like the
`ORG_ENGINE_ENABLED` passthrough.

Deploy Core from `release/<date>` built on the live line plus branch
`claude/project-thread-cf1q9g` (migration `20261208120000_business_monitor_outbox`
is additive). Back up the database first. Portal: build with
`VITE_BUSINESS_DEV_ENABLED=1` to show the launcher icon to admins.

## 3a. Market Intelligence Engine (AMIE) job

Cloud Build now builds two images from the same commit: `abmd` (services)
and `abmd-amie` (services plus Python 3.12 and Last30Days pinned to commit
9549d211bc68559e42d29463c6febee29d57a193 = tag v4.9.0, hash checked in the Dockerfile).

```bash
gcloud builds submit --project aillium-abmd-dev --config cloudbuild.yaml \
  --substitutions=_REPO=europe-west2-docker.pkg.dev/aillium-abmd-dev/abmd-dev/abmd,_TAG=$(git rev-parse --short HEAD)
# terraform.tfvars:
#   image      = ".../abmd@sha256:..."
#   amie_image = ".../abmd-amie@sha256:..."   # empty string = no AMIE job at all
terraform plan -out plan.tfplan && terraform apply plan.tfplan
```

This adds the 8 `amie_*` BigQuery tables, the `abmd-dev-amie` service account
(BigQuery, Firestore, logging only: no model or secret access), the Cloud
Run job `abmd-dev-amie` and the Scheduler job `abmd-dev-amie-daily`
(05:15 London, paused while `scheduler_paused = true`). The same run does the
weekly comparison on the research profile's weekly day.

First collection by hand (no need to un-pause anything):

```bash
gcloud run jobs execute abmd-dev-amie --project aillium-abmd-dev --region europe-west2 --wait
```

Then check `GET /v1/amie/performance` (provider health, counts, cost) and
`GET /v1/amie/summary`. A feed that fails shows `degraded`/`failing` on its
own; the rest of the run carries on.

## 5. Turn on, in order

1. `curl https://<core>/api/.well-known/abmd-jwks.json` returns one EC key.
2. Run Core's export once (it also runs at 03:15): check
   `BusinessMonitorDelivery` rows go to `SENT`.
3. Open Business Dev as an admin: Overview shows "Collecting the first data"
   or the first figures, never zeros for missing.
4. Unpause the Scheduler jobs (`scheduler_paused = false`, apply).
5. Paid models stay disabled until Antz approves a budget per profile
   (`enabled`, `budgetApprovedBy`, pricing verified) and Gemini's production
   workers are registered.

## Rollback

| What | How | Data |
|---|---|---|
| Stop all processing | `POST /v1/ops/pauses {"target":{"scope":"global"},"paused":true}` (operate scope) or pause the Scheduler jobs | kept |
| Hide from AilliumOS | `BUSINESS_MONITOR_ENABLED=false`, recreate core-api; Portal without `VITE_BUSINESS_DEV_ENABLED` | Core outbox kept |
| Bad ABMD image | set `image` to the previous digest, `terraform apply` (Cloud Run keeps revisions; or `gcloud run services update-traffic --to-revisions=<prev>=100`) | kept |
| Remove Core code | redeploy the previous Core/Portal images (release rollback script); the outbox table is unused and harmless | table kept |
| Remove the environment | `terraform destroy` after exporting what must be kept; buckets with retention and the Firestore database need manual deletion | deleted |

## Costs (expected shape, not measured)

Cloud Run scales to zero with max 1–2 instances; BigQuery queries are capped
by `bigQueryMaxBytesBilledPerQuery`; GCS lifecycle rules; one billing budget
with alerts. The only material cost will be the monthly strategy model call
and any Gemini daily classification, both disabled until budgets are approved.
