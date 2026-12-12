variable "tenancy_ocid" {
  type      = string
  sensitive = true
}

variable "user_ocid" {
  type      = string
  sensitive = true
}

variable "fingerprint" {
  type      = string
  sensitive = true
}

variable "private_key_path" {
  type    = string
  default = "~/.oci/oci_api_key.pem"
}

variable "compartment_ocid" {
  type      = string
  sensitive = true
}

variable "region" {
  type    = string
  default = "sa-saopaulo-1"
}

variable "ad_index" {
  description = "Availability Domain index (0, 1, 2)"
  type        = number
  default     = 0
}

variable "name" {
  type    = string
  default = "mush-bot-arm"
}

variable "ocpus" {
  description = "Always Free allows up to 4 OCPUs"
  type        = number
  default     = 4
}

variable "memory_in_gbs" {
  description = "Always Free allows up to 24 GB RAM"
  type        = number
  default     = 24
}

variable "boot_volume_gb" {
  type    = number
  default = 100
}

variable "ssh_public_key_path" {
  type    = string
  default = "~/.ssh/id_ed25519.pub"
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
