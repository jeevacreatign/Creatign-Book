# Running Creatign Ledger on Oracle Cloud

This puts Creatign Ledger at **https://ledger.creatign.in** on Oracle Cloud, using only Always Free services.

```
 Browser ──HTTPS──► VM in public subnet: Caddy ──► app (Docker) ──TLS──► Oracle managed MySQL (HeatWave)
                    (free Let's Encrypt certificate)     │                 (private subnet, no internet access,
                                                         │                  automatic daily backups)
                                                         └──► /srv/ledger/uploads (attachments, nightly copy)
```

| Part | Always Free allowance |
| --- | --- |
| VM | Ampere A1 (Arm): 4 OCPU and 24 GB RAM in total across all your Arm VMs. This app is happy with **1 OCPU and 6 GB**. |
| Database | One HeatWave MySQL DB system with 50 GB storage and 50 GB of backups, in your home region |
| Disk | 200 GB of boot and block volumes in total |

> **Upgrade the account to Pay As You Go first** (Billing & Cost Management → Upgrade and Manage Payment). You still pay nothing while you stay inside the free limits, but on a free-only account Oracle can reclaim VMs it considers idle. Set a budget alert of ₹100 (Billing → Budgets) so you hear about any charge at once.

## 1. Network (once)

1. **Networking → Virtual Cloud Networks → Start VCN Wizard → Create VCN with Internet Connectivity.** Name it `ledger-vcn`. The wizard makes a public subnet (for the VM) and a private subnet (for the database).
2. Open the **public subnet's security list** and add ingress rules for TCP **80** and **443** from `0.0.0.0/0`. Leave SSH (22) as it is, or remove it if you only reach the VM through Tailscale.
3. Open the **private subnet's security list** and add one ingress rule: TCP **3306** from the public subnet's range (usually `10.0.0.0/24`). Nothing else.

## 2. Database (once)

**Databases → HeatWave MySQL → DB Systems → Create DB system**

* Choose **Always Free**.
* Name: `ledger-db`. Set an admin username and a strong password, and save both in your password manager.
* Network: `ledger-vcn`, **private subnet**.
* Backups: keep automatic backups on, and turn on **deletion protection** (and keep the final backup on delete).

When it shows **Active**, note its **private IP address**.

## 3. Server (once)

**Compute → Instances → Create instance**

* Name: `ledger`. Image: **Canonical Ubuntu 24.04**. Shape: **Ampere → VM.Standard.A1.Flex, 1 OCPU, 6 GB**.
  If Oracle says it is out of capacity, try another availability domain or try again later.
* Network: `ledger-vcn`, **public subnet**, assign a public IPv4 address.
* Add your SSH key, then create it and note its **public IP address**.

On the VM (Termius, or SSH):

```bash
sudo git clone https://github.com/<owner>/creatign-book /opt/creatign-ledger
cd /opt/creatign-ledger
sudo ./deploy/oracle/setup-server.sh
```

The script asks for the database's private IP, admin username and password. It then creates a separate `ledger` database user for the app, writes the settings to `deploy/oracle/.env`, opens ports 80/443 and starts the app. **Copy `APP_SECRET` from that `.env` into your password manager**: it unlocks passwords saved in Settings.

Tip: install Tailscale on the VM (`curl -fsSL https://tailscale.com/install.sh | sh`) like your other Oracle server, then you can close port 22 completely.

## 4. Address (once)

In **Cloudflare → creatign.in → DNS**, add an **A record**: name `ledger`, value the VM's public IP, proxy status **DNS only** (grey cloud). Within a minute or two Caddy fetches the certificate and https://ledger.creatign.in opens.

Choose **Sign up** with the owner email (`info@creatign.in` unless you changed it). You become the Admin.

## 5. Bring existing books across (only if the AWS site was in use)

Check whether the AWS version exists, on the computer that deployed it:

```bash
aws cloudformation describe-stacks --stack-name creatign-ledger --region ap-south-1 --query "Stacks[0].Outputs"
```

If it says the stack does not exist, there is nothing to move: skip to the end.

If it exists:

1. On the AWS site, go to **Settings → Data & Backup → Download Backup (JSON)**.
2. Copy the file to the VM (for example `scp backup.json ubuntu@<vm>:/tmp/`), then run
   `sudo ./deploy/oracle/import.sh /tmp/backup.json`.
3. That backup leaves passwords out on purpose, so set up email in **Settings → Emails**, and each person uses **Forgot password** once.
4. Attachments (receipts, bills) live on the AWS EFS disk and are not in the JSON. If you have attachments there, pack the uploads folder into a `.tar.gz` and pass it as the second argument to `import.sh`.

Check a few invoices, the balance sheet and some attachments on the new site before you switch AWS off.

## 6. Switch AWS off (after checking)

```bash
aws cloudformation delete-stack --stack-name creatign-ledger --region ap-south-1
```

The stack keeps a final database snapshot and the EFS disk on purpose. Once you are sure the Oracle site has everything, delete those too in the AWS console (RDS → Snapshots, EFS → File systems), or AWS keeps charging for them.

## Day to day

| Task | Command on the VM (in `/opt/creatign-ledger`) |
| --- | --- |
| Publish the latest code from GitHub | `sudo ./deploy/oracle/update.sh` |
| See whether it is running | `cd deploy/oracle && sudo docker compose ps` |
| Read the logs | `cd deploy/oracle && sudo docker compose logs -f app` |
| Back up attachments now | `sudo ./deploy/oracle/backup.sh` |

**Backups.** Oracle backs up the database every day automatically. Attachments are copied to `/srv/ledger/archives` every night and kept for 14 days. Admins can also download the whole book as JSON from **Settings → Data & Backup**; do that once a month and keep it somewhere outside Oracle (Google Drive, for example).

**Security notes.** The database has no public address and accepts connections only from the public subnet, always over TLS. Its certificate is self-signed by Oracle, so the app encrypts the connection without checking the certificate (`DATABASE_SSL=encrypt`); that is fine only because the database is reachable solely inside your private network. Never give the DB system a public endpoint.
