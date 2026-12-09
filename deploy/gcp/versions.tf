terraform {
  required_version = ">= 1.6"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.0, < 8.0"
    }
    random = {
      source  = "hashicorp/random"
      version = ">= 3.6"
    }
  }
  # Use a remote state bucket for real deployments, e.g.:
  # backend "gcs" { bucket = "<your-state-bucket>" prefix = "collab-space-ai" }
}

provider "google" {
  project = var.project_id
  region  = var.region
}
