resource "google_project_service" "apis" {
  for_each = toset([
    "apigee.googleapis.com",
    "compute.googleapis.com",
    "logging.googleapis.com"
  ])
  project            = var.project_id
  service            = each.key
  disable_on_destroy = false
}

data "google_apigee_instance" "apigee_instance" {
  name   = var.instance_name
  org_id = "organizations/${var.project_id}"
}

# The environment "<APIGEE_ENV>" already exists.
# We will create a NEW Env Group for the custom domain.
resource "google_apigee_envgroup" "apigee_env_group" {
  name      = var.env_group_name
  org_id    = "organizations/${var.project_id}"
  hostnames = [var.env_group_hostname]
}

# Attach existing "<APIGEE_ENV>" to our new Env Group
resource "google_apigee_envgroup_attachment" "apigee_envgroup_attachment" {
  envgroup_id = google_apigee_envgroup.apigee_env_group.id
  environment = "<APIGEE_ENV>"
}
