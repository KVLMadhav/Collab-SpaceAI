output "load_balancer_ip" {
  description = "Point the domain's A record here; the managed certificate becomes ACTIVE after DNS resolves."
  value       = google_compute_global_address.lb.address
}

output "image_registry" {
  description = "Push the api and web images here (see docs/deployment.md)."
  value       = local.registry
}

output "migrate_job" {
  description = "Run before shifting traffic to a new API revision: gcloud run jobs execute <name> --region <region> --wait"
  value       = google_cloud_run_v2_job.migrate.name
}
