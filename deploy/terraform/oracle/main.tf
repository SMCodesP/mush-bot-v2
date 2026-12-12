terraform {
  required_version = ">= 1.5.0"

  required_providers {
    oci = {
      source  = "oracle/oci"
      version = "~> 6.0"
    }
  }
}

provider "oci" {
  tenancy_ocid     = var.tenancy_ocid
  user_ocid        = var.user_ocid
  fingerprint      = var.fingerprint
  private_key_path = var.private_key_path
  region           = var.region
}

data "oci_identity_availability_domains" "ads" {
  compartment_id = var.compartment_ocid
}

data "oci_core_images" "ubuntu_arm" {
  compartment_id           = var.compartment_ocid
  operating_system         = "Canonical Ubuntu"
  operating_system_version = "24.04"
  shape                    = "VM.Standard.A1.Flex"
  sort_by                  = "TIMECREATED"
  sort_order               = "DESC"
}

resource "oci_core_vcn" "mush_vcn" {
  compartment_id = var.compartment_ocid
  cidr_blocks    = ["10.0.0.0/16"]
  display_name   = "${var.name}-vcn"
  dns_label      = "mushbot"
}

resource "oci_core_internet_gateway" "mush_igw" {
  compartment_id = var.compartment_ocid
  vcn_id         = oci_core_vcn.mush_vcn.id
  display_name   = "${var.name}-igw"
}

resource "oci_core_route_table" "mush_rt" {
  compartment_id = var.compartment_ocid
  vcn_id         = oci_core_vcn.mush_vcn.id
  display_name   = "${var.name}-rt"

  route_rules {
    destination       = "0.0.0.0/0"
    destination_type  = "CIDR_BLOCK"
    network_entity_id = oci_core_internet_gateway.mush_igw.id
  }
}

resource "oci_core_security_list" "mush_sl" {
  compartment_id = var.compartment_ocid
  vcn_id         = oci_core_vcn.mush_vcn.id
  display_name   = "${var.name}-sl"

  egress_security_rules {
    destination = "0.0.0.0/0"
    protocol    = "all"
  }

  dynamic "ingress_security_rules" {
    for_each = var.allowed_ssh_cidrs
    content {
      protocol = "6" # TCP
      source   = ingress_security_rules.value
      tcp_options {
        min = 22
        max = 22
      }
    }
  }
}

resource "oci_core_subnet" "mush_subnet" {
  compartment_id    = var.compartment_ocid
  vcn_id            = oci_core_vcn.mush_vcn.id
  cidr_block        = "10.0.1.0/24"
  display_name      = "${var.name}-subnet"
  dns_label         = "mushsub"
  route_table_id    = oci_core_route_table.mush_rt.id
  security_list_ids = [oci_core_security_list.mush_sl.id]
}

resource "oci_core_instance" "mush_bot" {
  availability_domain = data.oci_identity_availability_domains.ads.availability_domains[var.ad_index].name
  compartment_id      = var.compartment_ocid
  display_name        = var.name
  shape               = "VM.Standard.A1.Flex"

  shape_config {
    ocpus         = var.ocpus
    memory_in_gbs = var.memory_in_gbs
  }

  create_vnic_details {
    subnet_id        = oci_core_subnet.mush_subnet.id
    assign_public_ip = true
  }

  source_details {
    source_type             = "image"
    source_id               = data.oci_core_images.ubuntu_arm.images[0].id
    boot_volume_size_in_gbs = var.boot_volume_gb
  }

  metadata = {
    ssh_authorized_keys = file(var.ssh_public_key_path)
  }
}

output "instance_public_ip" {
  description = "Public IP of the Oracle Always Free ARM64 instance"
  value       = oci_core_instance.mush_bot.public_ip
}
