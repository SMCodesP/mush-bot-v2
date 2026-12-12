# Terraform (Opcional) — `mush-bot`

Templates declarativos para provisionar a VPS única recomendada em [research/hosting.md](../../research/hosting.md):

- `hetzner/`: Hetzner Cloud (`cx32` / `cx42`, Ubuntu 24.04, firewall SSH + porta opcional do dashboard).
- `oracle/`: Oracle Cloud Always Free (`VM.Standard.A1.Flex`, 4 OCPU / 24 GB RAM ARM64 em `sa-saopaulo-1` ou outra região, VCN + subnet pública + security list).

## Uso

> **Nunca** comite `terraform.tfvars` ou arquivos `.tfstate` com segredos/IPs sensíveis.

1. Escolha o diretório (`hetzner` ou `oracle`).
2. Copie `terraform.tfvars.example` para `terraform.tfvars` e preencha suas credenciais/chaves SSH.
3. Execute:
   ```bash
   terraform init
   terraform plan
   terraform apply
   ```
4. Após o provisionamento, rode `deploy/provision.sh` na instância
   (ex.: `sudo REPO_URL=... APP_DIR=/opt/mush-bot bash deploy/provision.sh`).
