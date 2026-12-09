# Collab Space AI on Google Cloud (Day 7). NOT APPLIED: validated with `terraform validate` only.
#
#   Browser ──HTTPS──> Global external Application Load Balancer (managed TLS certificate, one origin)
#                        ├── /api/*  -> Cloud Run "csa-api"  (HTTP + WebSocket, session affinity)
#                        └── /*      -> Cloud Run "csa-web"  (nginx serving the built SPA)
#   csa-api ──Direct VPC egress──> Cloud SQL PostgreSQL 16 (private IP)  +  Memorystore Redis 7
#   Secrets (JWT, database URL, metrics token, optional model key) come from Secret Manager.
#   Migrations run as the Cloud Run job "csa-migrate" before a new API revision takes traffic.

locals {
  labels   = { app = "collab-space-ai" }
  registry = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.images.repository_id}"
  use_ai   = var.anthropic_api_key_secret != ""
}

resource "google_project_service" "apis" {
  for_each = toset([
    "run.googleapis.com",
    "sqladmin.googleapis.com",
    "redis.googleapis.com",
    "secretmanager.googleapis.com",
    "artifactregistry.googleapis.com",
    "compute.googleapis.com",
    "servicenetworking.googleapis.com",
  ])
  service            = each.value
  disable_on_destroy = false
}

resource "google_artifact_registry_repository" "images" {
  repository_id = "collab-space-ai"
  location      = var.region
  format        = "DOCKER"
  labels        = local.labels
  depends_on    = [google_project_service.apis]
}

# ----------------------------------------------------------------------------- network
resource "google_compute_network" "vpc" {
  name                    = "csa-vpc"
  auto_create_subnetworks = false
  depends_on              = [google_project_service.apis]
}

resource "google_compute_subnetwork" "run" {
  name                     = "csa-run"
  network                  = google_compute_network.vpc.id
  region                   = var.region
  ip_cidr_range            = "10.10.0.0/24"
  private_ip_google_access = true
}

# Private services access: Cloud SQL and Memorystore get addresses inside the VPC, no public IP.
resource "google_compute_global_address" "private_services" {
  name          = "csa-private-services"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = 20
  network       = google_compute_network.vpc.id
}

resource "google_service_networking_connection" "private_services" {
  network                 = google_compute_network.vpc.id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.private_services.name]
}

# ----------------------------------------------------------------------------- PostgreSQL
resource "google_sql_database_instance" "pg" {
  name                = "csa-postgres"
  database_version    = "POSTGRES_16"
  region              = var.region
  deletion_protection = true
  depends_on          = [google_service_networking_connection.private_services]

  settings {
    tier              = var.db_tier
    availability_type = var.db_high_availability
    disk_autoresize   = true
    user_labels       = local.labels

    ip_configuration {
      ipv4_enabled    = false
      private_network = google_compute_network.vpc.id
      ssl_mode        = "ENCRYPTED_ONLY"
    }

    # Daily backups kept 14 days + point-in-time recovery (write-ahead logs for 7 days).
    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
      start_time                     = "02:00"
      transaction_log_retention_days = 7
      backup_retention_settings {
        retained_backups = 14
      }
    }

    maintenance_window {
      day  = 7
      hour = 3
    }

    insights_config {
      query_insights_enabled = true
    }
  }
}

resource "google_sql_database" "app" {
  name     = "collab_space"
  instance = google_sql_database_instance.pg.name
}

resource "random_password" "db" {
  length  = 32
  special = false
}

resource "google_sql_user" "app" {
  name     = "collab"
  instance = google_sql_database_instance.pg.name
  password = random_password.db.result
}

# ----------------------------------------------------------------------------- Redis
resource "google_redis_instance" "cache" {
  name                    = "csa-redis"
  tier                    = var.redis_tier
  memory_size_gb          = 1
  region                  = var.region
  redis_version           = "REDIS_7_2"
  authorized_network      = google_compute_network.vpc.id
  connect_mode            = "PRIVATE_SERVICE_ACCESS"
  transit_encryption_mode = "DISABLED" # inside the VPC; enable SERVER_AUTHENTICATION + rediss:// if policy requires it
  labels                  = local.labels
  depends_on              = [google_service_networking_connection.private_services]
}

# ----------------------------------------------------------------------------- secrets
resource "random_password" "jwt" {
  length  = 64
  special = false
}

resource "random_password" "metrics" {
  length  = 32
  special = false
}

locals {
  secrets = {
    "csa-jwt-secret"    = random_password.jwt.result
    "csa-database-url"  = "postgres://${google_sql_user.app.name}:${random_password.db.result}@${google_sql_database_instance.pg.private_ip_address}:5432/${google_sql_database.app.name}?sslmode=no-verify"
    "csa-redis-url"     = "redis://${google_redis_instance.cache.host}:${google_redis_instance.cache.port}"
    "csa-metrics-token" = random_password.metrics.result
  }
}

resource "google_secret_manager_secret" "app" {
  for_each  = local.secrets
  secret_id = each.key
  labels    = local.labels
  replication {
    auto {}
  }
  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "app" {
  for_each    = local.secrets
  secret      = google_secret_manager_secret.app[each.key].id
  secret_data = each.value
}

resource "google_service_account" "api" {
  account_id   = "csa-api"
  display_name = "Collab Space AI API"
}

resource "google_secret_manager_secret_iam_member" "api" {
  for_each  = local.secrets
  secret_id = google_secret_manager_secret.app[each.key].id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.api.email}"
}

resource "google_secret_manager_secret_iam_member" "anthropic" {
  count     = local.use_ai ? 1 : 0
  secret_id = var.anthropic_api_key_secret
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.api.email}"
}

# ----------------------------------------------------------------------------- Cloud Run
locals {
  api_env = {
    NODE_ENV      = "production"
    HOST          = "0.0.0.0"
    WEB_ORIGIN    = "https://${var.domain}"
    COOKIE_SECURE = "true"
    LOG_LEVEL     = "info"
    # Requests arrive through Google's front ends. VERIFY ON FIRST DEPLOY (see docs/deployment.md): if the
    # API logs every request with the same client address, these ranges are wrong and rate limits are shared.
    TRUST_PROXY = "linklocal,35.191.0.0/16,130.211.0.0/22"
    # The outbox worker and the indexer run in every API instance (safe: SKIP LOCKED leases, idempotency keys,
    # per-sheet advisory locks). That is why CPU stays allocated and min instances is at least 1.
    OUTBOX_WORKER_ENABLED  = "true"
    AI_INDEXER_ENABLED     = "true"
    AI_CHAT_PROVIDER       = local.use_ai ? "anthropic" : "fake"
    AI_REAL_CALLS_ENABLED  = local.use_ai ? "true" : "false"
    AI_EMBEDDING_PROVIDER  = "fake"
    COLLAB_MAX_CONNECTIONS = "1000"
    API_DOCS_ENABLED       = "false"
  }
  api_secrets = merge(
    {
      JWT_SECRET    = "csa-jwt-secret"
      DATABASE_URL  = "csa-database-url"
      REDIS_URL     = "csa-redis-url"
      METRICS_TOKEN = "csa-metrics-token"
    },
    local.use_ai ? { ANTHROPIC_API_KEY = var.anthropic_api_key_secret } : {},
  )
}

resource "google_cloud_run_v2_service" "api" {
  name                = "csa-api"
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
  deletion_protection = false
  labels              = local.labels
  depends_on          = [google_secret_manager_secret_iam_member.api, google_secret_manager_secret_version.app]

  template {
    service_account                  = google_service_account.api.email
    session_affinity                 = true    # best effort: keeps a browser's sockets on one instance (fewer relayed rooms)
    timeout                          = "3600s" # WebSocket lifetime cap; the client reconnects and resyncs
    max_instance_request_concurrency = 250     # WebSockets count as requests for their whole life

    scaling {
      min_instance_count = var.api_min_instances
      max_instance_count = var.api_max_instances
    }

    vpc_access {
      egress = "PRIVATE_RANGES_ONLY"
      network_interfaces {
        network    = google_compute_network.vpc.id
        subnetwork = google_compute_subnetwork.run.id
      }
    }

    containers {
      image = "${local.registry}/api:${var.image_tag}"
      ports {
        container_port = 4000
      }
      resources {
        limits   = { cpu = "1", memory = "1Gi" }
        cpu_idle = false # background loops (heartbeats, outbox, indexer) need CPU between requests
      }

      dynamic "env" {
        for_each = local.api_env
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = local.api_secrets
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = env.value
              version = "latest"
            }
          }
        }
      }

      startup_probe {
        http_get {
          path = "/health/ready"
        }
        period_seconds    = 5
        failure_threshold = 12
      }
      liveness_probe {
        http_get {
          path = "/health/live"
        }
        period_seconds = 15
      }
    }
  }
}

resource "google_cloud_run_v2_job" "migrate" {
  name                = "csa-migrate"
  location            = var.region
  deletion_protection = false
  labels              = local.labels
  depends_on          = [google_secret_manager_secret_iam_member.api, google_secret_manager_secret_version.app]

  template {
    task_count = 1
    template {
      service_account = google_service_account.api.email
      max_retries     = 0
      vpc_access {
        egress = "PRIVATE_RANGES_ONLY"
        network_interfaces {
          network    = google_compute_network.vpc.id
          subnetwork = google_compute_subnetwork.run.id
        }
      }
      containers {
        image   = "${local.registry}/api:${var.image_tag}"
        command = ["node", "--import", "tsx", "src/db/migrate-cli.ts"]
        env {
          name  = "NODE_ENV"
          value = "production"
        }
        dynamic "env" {
          for_each = { JWT_SECRET = "csa-jwt-secret", DATABASE_URL = "csa-database-url", REDIS_URL = "csa-redis-url" }
          content {
            name = env.key
            value_source {
              secret_key_ref {
                secret  = env.value
                version = "latest"
              }
            }
          }
        }
      }
    }
  }
}

resource "google_cloud_run_v2_service" "web" {
  name                = "csa-web"
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
  deletion_protection = false
  labels              = local.labels

  template {
    scaling {
      min_instance_count = 0
      max_instance_count = 3
    }
    containers {
      image = "${local.registry}/web:${var.image_tag}"
      ports {
        container_port = 8080
      }
      resources {
        limits = { cpu = "1", memory = "256Mi" }
      }
    }
  }
}

# The load balancer is the only caller; IAM still requires an invoker binding for unauthenticated users.
resource "google_cloud_run_v2_service_iam_member" "public" {
  for_each = { api = google_cloud_run_v2_service.api.name, web = google_cloud_run_v2_service.web.name }
  name     = each.value
  location = var.region
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# ----------------------------------------------------------------------------- load balancer (one origin, TLS)
resource "google_compute_region_network_endpoint_group" "api" {
  name                  = "csa-api-neg"
  region                = var.region
  network_endpoint_type = "SERVERLESS"
  cloud_run {
    service = google_cloud_run_v2_service.api.name
  }
}

resource "google_compute_region_network_endpoint_group" "web" {
  name                  = "csa-web-neg"
  region                = var.region
  network_endpoint_type = "SERVERLESS"
  cloud_run {
    service = google_cloud_run_v2_service.web.name
  }
}

resource "google_compute_backend_service" "api" {
  name                  = "csa-api"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  protocol              = "HTTPS"
  backend {
    group = google_compute_region_network_endpoint_group.api.id
  }
}

resource "google_compute_backend_service" "web" {
  name                  = "csa-web"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  protocol              = "HTTPS"
  enable_cdn            = false
  # The SPA's other security headers come from nginx (docker/security-headers.conf); HSTS belongs at the TLS edge.
  custom_response_headers = ["Strict-Transport-Security: max-age=31536000; includeSubDomains"]
  backend {
    group = google_compute_region_network_endpoint_group.web.id
  }
}

resource "google_compute_url_map" "https" {
  name            = "csa-https"
  default_service = google_compute_backend_service.web.id
  host_rule {
    hosts        = [var.domain]
    path_matcher = "app"
  }
  path_matcher {
    name            = "app"
    default_service = google_compute_backend_service.web.id
    path_rule {
      paths   = ["/api/*"]
      service = google_compute_backend_service.api.id
    }
  }
}

resource "google_compute_managed_ssl_certificate" "cert" {
  name = "csa-cert"
  managed {
    domains = [var.domain]
  }
}

resource "google_compute_ssl_policy" "modern" {
  name            = "csa-tls"
  profile         = "MODERN"
  min_tls_version = "TLS_1_2"
}

resource "google_compute_target_https_proxy" "https" {
  name             = "csa-https"
  url_map          = google_compute_url_map.https.id
  ssl_certificates = [google_compute_managed_ssl_certificate.cert.id]
  ssl_policy       = google_compute_ssl_policy.modern.id
}

resource "google_compute_global_address" "lb" {
  name = "csa-lb-ip"
}

resource "google_compute_global_forwarding_rule" "https" {
  name                  = "csa-https"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  target                = google_compute_target_https_proxy.https.id
  ip_address            = google_compute_global_address.lb.id
  port_range            = "443"
}

# Plain HTTP only redirects to HTTPS.
resource "google_compute_url_map" "redirect" {
  name = "csa-http-redirect"
  default_url_redirect {
    https_redirect         = true
    strip_query            = false
    redirect_response_code = "MOVED_PERMANENTLY_DEFAULT"
  }
}

resource "google_compute_target_http_proxy" "redirect" {
  name    = "csa-http-redirect"
  url_map = google_compute_url_map.redirect.id
}

resource "google_compute_global_forwarding_rule" "http" {
  name                  = "csa-http"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  target                = google_compute_target_http_proxy.redirect.id
  ip_address            = google_compute_global_address.lb.id
  port_range            = "80"
}
