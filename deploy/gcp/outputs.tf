output "load_balancer_ip" {
  description = "Point the domain's A record here; the managed certificate becomes ACTIVE after DNS resolves."
  value       = google_compute_global_address.lb.address
}

output "image_registry" {
  description = "Push the api and web images here (see docs/deployment.md)."
  value       = local.registry
}
