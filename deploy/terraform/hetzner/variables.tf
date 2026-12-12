variable "hcloud_token" {
  description = "Hetzner Cloud API token"
  type        = string
  sensitive   = true
}

variable "name" {
  description = "Resource name prefix"
  type        = string
  default     = "mush-bot"
}

variable "server_type" {
  description = "Hetzner server type (cx32 = 4 vCPU / 8 GB, cx42 = 8 vCPU / 16 GB)"
  type        = string
  default     = "cx32"
}

variable "location" {
  description = "Hetzner location (ash = US-East Ashburn, fsn1 = Falkenstein, hel1 = Helsinki)"
  type        = string
  default     = "ash"
}

variable "image" {
  description = "Ubuntu OS image"
  type        = string
  default     = "ubuntu-24.04"
}

variable "ssh_public_key_path" {
  description = "Path to local SSH public key"
  type        = string
  default     = "~/.ssh/id_ed25519.pub"
}

variable "allowed_ssh_cidrs" {
  description = "CIDRs allowed for SSH (required; e.g. [\"203.0.113.10/32\"]; wildcards 0.0.0.0/0 and ::/0 are rejected)"
  type        = list(string)

  validation {
    condition     = length(var.allowed_ssh_cidrs) > 0
    error_message = "allowed_ssh_cidrs must contain at least one CIDR block."
  }

  validation {
    condition     = !contains(var.allowed_ssh_cidrs, "0.0.0.0/0") && !contains(var.allowed_ssh_cidrs, "::/0")
    error_message = "allowed_ssh_cidrs must not allow open-world SSH (0.0.0.0/0 or ::/0)."
  }

  validation {
    condition     = alltrue([for cidr in var.allowed_ssh_cidrs : can(cidrhost(cidr, 0))])
    error_message = "Each entry in allowed_ssh_cidrs must be a valid CIDR block (e.g. 203.0.113.10/32)."
  }
}

variable "dashboard_port" {
  description = "Optional control-plane/dashboard TCP port (null to keep closed)"
  type        = number
  default     = null
}

variable "allowed_dashboard_cidrs" {
  description = "CIDRs allowed to reach dashboard_port"
  type        = list(string)
  default     = []
}
