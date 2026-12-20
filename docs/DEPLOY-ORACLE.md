# Hosting Creatign Ledger on Oracle Cloud (free)

This guide runs Creatign Ledger on an Oracle Cloud **Always Free** VM, so hosting costs nothing. It is written for a VM that **already runs other apps**. Creatign Ledger gets its own folder, its own private network, its own database, and its own port, so it doesn't touch them.

Everything is in [`deploy/oracle`](../deploy/oracle):

| File | What it does |
| --- | --- |
| `compose.yml` | The app, MySQL 8.4, a daily backup job and an optional Caddy HTTPS proxy, run with Docker Compose |
| `.env.example` | All settings. `install.sh` copies it to `.env` and generates the passwords |
| `setup-vm.sh` | Installs Docker and opens ports 80/443 in the VM's firewall. Skips anything already in place |
| `install.sh` | First-time setup: asks for the domain and owner email, then builds and starts everything |
| `import-json.sh` | Brings existing books in from a `db.json` file |
| `restore.sh` | Restores a backup, or a MySQL dump from another server |
| `update.sh` | Takes a backup, pulls the latest code, rebuilds and restarts |

```
 Browser ──HTTPS──► your existing nginx/Caddy ──► 127.0.0.1:4010 ──► app container ──► MySQL container
                    (or the bundled Caddy)                              │                  │
                                                                        ▼                  ▼
                                                         deploy/oracle/data/app   deploy/oracle/data/mysql
                                                         (attachments)            (the books)
                                                         backup job ──► deploy/oracle/data/backups (daily)
```

## What it costs and uses

* **Money:** nothing, as long as the VM stays inside the Always Free limits. Always Free Ampere (ARM) VMs share **4 OCPUs and 24 GB of RAM** in total, plus **200 GB** of block storage. See Oracle's [Always Free resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/resourceref.htm) page for the current limits.
* **Memory:** about **300 MB** when running (MySQL about 215 MB, the app about 60 MB, Caddy about 15 MB). The first build briefly needs about 1.5 GB.
* **Disk:** about 1.5 GB for the images, plus the books and 14 days of backups, which is usually well under 1 GB.
* It works on both ARM (Ampere A1) and AMD VMs. On the tiny 1 GB AMD micro VM, set `MYSQL_BUFFER_POOL=128M`. `setup-vm.sh` adds swap there so the build doesn't run out of memory.

Two things to know about Always Free:

* Oracle may **reclaim an Always Free VM that sits idle** (very low CPU, network and memory use for 7 days). A VM that already serves other apps is rarely idle. Upgrading the account to Pay As You Go removes this risk and still charges nothing while you stay inside the free limits.
* Keep **copies of the backups off the VM** (see [Backups](#backups)). If the VM is lost, its disk goes with it.

## Before you start

On the VM, check what is already there:

```bash
free -h                              # free memory
df -h /                              # free disk
docker ps                            # apps already running in Docker
sudo ss -ltnp | grep -E ':(80|443|4010) '   # what already listens on these ports
```

If something already listens on **80/443** (another app's nginx, Caddy or Traefik), use the **Sharing the VM** setup below. If nothing does, the bundled Caddy can handle HTTPS by itself.

You also need:

1. **A domain name** for the app, for example `ledger.creatign.in`. Add a DNS **A record** pointing it at the VM's public IP address.
2. **Ports 80 and 443 open** in the VM's subnet: **Oracle Cloud console → Networking → Virtual cloud networks → your VCN → Security Lists → Ingress rules** (source `0.0.0.0/0`, TCP, ports 80 and 443). They are probably open already if the VM serves other websites.

## 1. Get the code onto the VM

The repository is private, so sign in to GitHub on the VM (for example with a [deploy key](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys) or `gh auth login`), then:

```bash
git clone git@github.com:jeevacreatign/Creatign-Book.git ~/creatign-ledger
cd ~/creatign-ledger/deploy/oracle
```

## 2. Prepare the VM (once)

```bash
./setup-vm.sh
```

It installs Docker and the Compose plugin if they're missing (Ubuntu or Oracle Linux), opens ports 80/443 in the VM's own firewall, and adds swap on small VMs. On a VM that already runs Docker apps, it changes nothing except the firewall rules, and only adds those if they're missing. Add `OPEN_PORTS=0` in front to skip the firewall step.

## 3. Install

```bash
./install.sh
```

It asks three things:

1. **The domain**, for example `ledger.creatign.in`.
2. **The owner's email.** Only this address can create the first Admin account, so a stranger who finds the site first can't take it over.
3. **Whether another app already serves websites on ports 80/443.** Answer **y** on a shared VM, and pick a local port (default `4010`).

It then writes `.env` with freshly generated passwords, builds the app (a few minutes the first time on ARM), starts everything and waits for it to report healthy. Before it starts, it checks that the ports it needs are free, so it never takes a port from another app.

**Save a copy of `.env`** in a password manager. `APP_SECRET` is needed to read passwords saved in Settings (such as the SMTP password), and `DB_ROOT_PASSWORD` is needed to restore backups.

If you answered **n**, open `https://<your domain>`. Caddy gets a free Let's Encrypt certificate on the first visit. If you answered **y**, finish with the next section.

## 4. Sharing the VM with other apps

The app listens on `127.0.0.1:4010` (or the port you chose). It can only be reached from the VM itself. Add a site for it to the web server that already runs there.

**nginx** (for example `/etc/nginx/sites-available/creatign-ledger`, then link it into `sites-enabled`):

```nginx
server {
    server_name ledger.creatign.in;
    client_max_body_size 110m;          # attachments: up to 10 files of 10 MB

    location / {
        proxy_pass http://127.0.0.1:4010;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 120s;
    }
}
```

Then `sudo nginx -t && sudo systemctl reload nginx`, and add HTTPS with `sudo certbot --nginx -d ledger.creatign.in`.

**Caddy** (add to the existing Caddyfile, then `caddy reload` or restart its container):

```caddy
ledger.creatign.in {
	request_body {
		max_size 110MB
	}
	reverse_proxy 127.0.0.1:4010
}
```

If that Caddy runs **in Docker**, `127.0.0.1` is the Caddy container itself, not the VM. Either attach it to this app's network (`docker network connect creatign-ledger <caddy container>`) and use `reverse_proxy creatign-ledger-app-1:4000`, or set `APP_BIND=172.17.0.1` in `.env` and proxy to `172.17.0.1:4010`.

**If the domain goes through Cloudflare** with the orange cloud (proxied) on, set `TRUST_PROXY=2` in `.env`, so sign-in rate limits see the visitor's real address.

**More than one copy on one VM** (for example a test site): clone the repository into a second folder and give its `.env` a different `COMPOSE_PROJECT_NAME`, `APP_PORT` and `DOMAIN`. Each copy has its own database, data folder and network.

## 5. Bring your books across, or start fresh

**Starting fresh:** open the site, choose **Sign up** and use the owner's email. You become the Admin.

**From a `db.json` file** (the app's own data file from the computer that ran it, which keeps everyone's passwords), copy it to the VM, then:

```bash
scp server/data/db.json ubuntu@<vm ip>:~/db.json     # from your computer
./import-json.sh ~/db.json                           # on the VM, in deploy/oracle
```

A **Settings → Data & Backup → Download Backup (JSON)** file works the same way. It leaves out passwords on purpose, so after importing it, everyone uses **Forgot password** (set up email in Settings first).

**From another MySQL database** (for example the local one from `docker-compose.yml`):

```bash
mysqldump -uledger -p --single-transaction --databases creatign_ledger | gzip > ledger.sql.gz   # on that machine
scp ledger.sql.gz ubuntu@<vm ip>:~/
./restore.sh ~/ledger.sql.gz                                                                     # on the VM
```

**From the AWS deployment**, if it was ever set up: download the JSON backup from the AWS site and use `import-json.sh` as above. To keep SMTP and other passwords saved in Settings, copy the AWS `APP_SECRET` into `.env` before importing (`aws secretsmanager get-secret-value --secret-id <the app secret's name> --query SecretString --output text`), then run `docker compose up -d`. Otherwise, type the SMTP password again in **Settings → Emails**. After you've checked the books on Oracle, the AWS stack can be removed (see [DEPLOY-AWS.md](DEPLOY-AWS.md#removing-it)) to stop the monthly bill.

Each of these asks you to type `REPLACE`, takes a safety backup of what is there, stops the app while it works, and starts it again.

## Backups

The `backup` service takes a backup **every day at 02:30** (India time, `BACKUP_TIME` and `TZ` in `.env`), and one shortly after the very first start. Each backup is two files in `deploy/oracle/data/backups`:

* `db-<date>-<time>.sql.gz`: a consistent dump of the whole database, taken without stopping the app
* `files-<date>-<time>.tar.gz`: the attachments and receipts

Backups older than **14 days** (`BACKUP_KEEP_DAYS`) are deleted. Restoring, importing and updating each take an extra backup first, labelled `pre-restore`, `pre-import` or `pre-update`.

| Task | Command (in `deploy/oracle`) |
| --- | --- |
| Back up now | `docker compose exec backup bash /scripts/backup.sh` |
| See backups | `ls -lh data/backups` |
| Backup log | `docker compose logs backup` |
| Restore one | `./restore.sh data/backups/db-….sql.gz data/backups/files-….tar.gz` |

**Copy them off the VM.** A backup on the same disk doesn't help if the VM is lost. The simplest free option is [rclone](https://rclone.org/) to Google Drive or Oracle Object Storage (Always Free includes 20 GB). After `rclone config` has set up a remote called `offsite`, add a daily cron job with `crontab -e`:

```cron
15 3 * * * rclone copy ~/creatign-ledger/deploy/oracle/data/backups offsite:creatign-ledger-backups --max-age 48h
```

## Updating to a new version

```bash
cd ~/creatign-ledger/deploy/oracle
./update.sh
```

It takes a backup, runs `git pull`, rebuilds the app and restarts it. The app is offline for about a minute. Only one copy ever runs, because two copies must never write to the same database.

## Day to day

| Task | Command (in `deploy/oracle`) |
| --- | --- |
| Status | `docker compose ps` |
| Follow the app's logs | `docker compose logs -f app` |
| Restart the app | `docker compose restart app` |
| Stop everything | `docker compose down` (the data stays in `data/`) |
| Start everything | `docker compose up -d` |
| Memory use | `docker stats --no-stream` |
| MySQL shell | `docker compose exec mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" creatign_ledger'` |

Everything restarts by itself after the VM reboots (`restart: unless-stopped`), as long as Docker starts at boot, which is the default.

## Settings (`.env`)

| Setting | Default | Meaning |
| --- | --- | --- |
| `DOMAIN` | | The site's address, without `https://` |
| `ADMIN_EMAIL` | | Only this email can create the first Admin account |
| `COMPOSE_PROFILES` | `caddy` | Keep `caddy` if nothing else uses 80/443. Comment it out on a shared VM |
| `APP_BIND`, `APP_PORT` | `127.0.0.1`, `4010` | Where the app listens on the VM, for your own proxy |
| `HTTP_PORT`, `HTTPS_PORT` | `80`, `443` | The bundled Caddy's ports |
| `COMPOSE_PROJECT_NAME` | `creatign-ledger` | Prefix for containers and the network. Change it for a second copy |
| `DATA_DIR` | `./data` | Where the database, attachments and backups are kept |
| `DB_PASSWORD`, `DB_ROOT_PASSWORD`, `APP_SECRET` | generated | Never commit these. Keep a copy safe |
| `BACKUP_TIME`, `BACKUP_KEEP_DAYS`, `TZ` | `02:30`, `14`, `Asia/Kolkata` | Daily backup time and how long backups are kept |
| `MYSQL_BUFFER_POOL` | `256M` | MySQL memory. `128M` on a 1 GB VM |
| `TRUST_PROXY` | `1` | Proxies in front of the app: `1` for Caddy or nginx, `2` with Cloudflare proxying too |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | | Optional Gmail linking. Add `https://<domain>/api/mail/google/callback` as a redirect URI in Google Cloud |
| `OPENEXCHANGERATES_APP_ID`, `FRED_API_KEY` | | Optional exchange-rate keys (see [DEPLOY-AWS.md](DEPLOY-AWS.md#3-after-deploying)) |

After changing `.env`, run `docker compose up -d` to apply it.
