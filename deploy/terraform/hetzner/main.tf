terraform {
  required_version = ">= 1.5.0"

  required_providers {
    hcloud = {
      source  = "hetznercloud/hcloud"
      version = "~> 1.48"
    }
  }
}

provider "hcloud" {
  token = var.hcloud_token
}

resource "hcloud_ssh_key" "default" {
  name       = "${var.name}-key"
  public_key = file(var.ssh_public_key_path)
}

resource "hcloud_firewall" "mush_bot" {
  name = "${var.name}-fw"

  rule {
    direction  = "in"
    protocol   = "tcp"
    port       = "22"
    source_ips = var.allowed_ssh_cidrs
  }

  dynamic "rule" {
    for_each = var.dashboard_port != null ? [var.dashboard_port] : []
    content {
      direction  = "in"
      protocol   = "tcp"
      port       = tostring(rule.value)
      source_ips = var.allowed_dashboard_cidrs
    }
  }
}

resource "hcloud_server" "mush_bot" {
  name         = var.name
  image        = var.image
  server_type  = var.server_type
  location     = var.location
  ssh_keys     = [hcloud_ssh_key.default.id]
  firewall_ids = [hcloud_firewall.mush_bot.id]

  user_data = <<-EOF
    #cloud-config
    package_update: true
    packages:
      - curl
      - git
  EOF
}

output "server_ipv4" {
  description = "Public IPv4 of the Hetzner VPS"
  value       = hcloud_server.mush_bot.ipv4_address
}
