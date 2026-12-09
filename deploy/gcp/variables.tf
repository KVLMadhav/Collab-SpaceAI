variable "project_id" {
  description = "Google Cloud project to deploy into."
  type        = string
}

variable "region" {
  description = "Region for Cloud Run, Cloud SQL and Memorystore (keep them together)."
  type        = string
  default     = "europe-west1"
}

variable "domain" {
  description = "Public host name, e.g. collab.example.com. A Google-managed TLS certificate is issued for it once DNS points at the load balancer IP."
  type        = string
}

variable "image_tag" {
  description = "Tag of the api and web images in Artifact Registry (build and push them first, see docs/deployment.md)."
  type        = string
}

variable "api_min_instances" {
  description = "Warm API instances. At least 1: the outbox worker and indexer run inside the API process."
  type        = number
  default     = 1
}

variable "api_max_instances" {
  description = "Upper bound for API autoscaling. More than one instance is safe: rooms are relayed through Redis."
  type        = number
  default     = 4
}

variable "db_tier" {
  description = "Cloud SQL machine tier."
  type        = string
  default     = "db-custom-1-3840"
}

variable "db_high_availability" {
  description = "REGIONAL (standby in another zone) or ZONAL. REGIONAL roughly doubles the database cost."
  type        = string
  default     = "ZONAL"
}

variable "redis_tier" {
  description = "BASIC (no replica, cheapest) or STANDARD_HA. Redis holds only rate-limit counters, presence and pub/sub, never documents."
  type        = string
  default     = "BASIC"
}

variable "anthropic_api_key_secret" {
  description = "Optional: name of an existing Secret Manager secret holding an Anthropic API key. Empty keeps the fake AI provider (no paid calls)."
  type        = string
  default     = ""
}
