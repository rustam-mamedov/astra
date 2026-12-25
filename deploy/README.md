# Self-hosting

The stack runs on one Linux server with Docker Compose: Postgres, Redis, the api, the engine and Caddy, which serves
the UI and gets the TLS certificate. Nothing in this repository points at a real server; `astra.example.com` and
`ghcr.io/your-account` below stand for your own.

By default the engine runs in simulation: real public market data, simulated fills, no real orders. Real orders need
`VENUE_MODE=live`; read [Real money](#real-money) before you set it.

| File                             | Purpose                                                                       |
| -------------------------------- | ----------------------------------------------------------------------------- |
| `docker-compose.yml`             | the stack; every service without extra privileges, only Caddy publishes ports |
| `astra.env.example`              | settings: domain, image registry, venue mode, IP allowlist                    |
| `bootstrap-secrets.sh`           | generates keys and passwords on the server                                    |
| `build-images.sh`                | builds (and optionally pushes) the images of the checked-out commit           |
| `deploy.sh`                      | rolls out one commit, checks it and rolls back when a check fails             |
| `scan-secrets.sh`                | proves that no secret value reached logs, database, Redis or the journal      |
| `cloud-init.yaml`                | example first boot of an Ubuntu server: users, sshd, firewall, Docker         |
| `test-deploy.sh`, `test-edge.sh` | tests of `deploy.sh` and of the edge image; CI runs both                      |

## 1. Prepare the server

You need:

- a Linux server with Docker Engine and the Compose plugin; the default Postgres settings assume about 8 GB of memory;
- a DNS name whose A / AAAA records point to it;
- open ports 80 and 443 (TCP, and 443 UDP for HTTP/3);
- a user `deploy` with uid 1000 in the `docker` group. The backend image runs as uid 1000 and reads the secret files
  with it. Membership in `docker` equals root on that host.

`cloud-init.yaml` sets all of this up on a fresh Ubuntu 24.04. On an existing server create the directory yourself:

```sh
sudo install -d -m 755 -o deploy -g deploy /opt/astra
```

The commands in sections 2 and 3 run on the server as `deploy`; the ones with `sudo` need an administrator.

## 2. Settings, images and secrets

```sh
git clone https://github.com/rustam-mamedov/astra.git /opt/astra/src   # or your fork
cd /opt/astra/src
cp deploy/astra.env.example /opt/astra/astra.env      # then set ASTRA_DOMAIN and ASTRA_REGISTRY

export ASTRA_REGISTRY=ghcr.io/your-account            # the same value as in astra.env
SHA="$(git rev-parse HEAD)"
./deploy/build-images.sh
```

Images built on the server need no registry: `ASTRA_REGISTRY` is only the prefix of their names. Now choose a long
login password. Only its argon2id hash is stored:

```sh
read -rs PASSWORD
printf '%s' "$PASSWORD" | docker run --rm -i "$ASTRA_REGISTRY/astra-api:$SHA" node --input-type=module -e '
  import { hash } from "argon2";
  import { text } from "node:stream/consumers";
  process.stdout.write(await hash(await text(process.stdin)));' > /tmp/admin.hash
sudo bash deploy/bootstrap-secrets.sh < /tmp/admin.hash
rm /tmp/admin.hash; unset PASSWORD
```

The script writes to `/opt/astra/secrets` and keeps what already exists. **Back up `astra_master_key`** somewhere safe:
it encrypts the stored account credentials, and without it every account has to be connected again.

## 3. Deploy

```sh
install -D -m 644 deploy/docker-compose.yml "/opt/astra/releases/$SHA/docker-compose.yml"
./deploy/deploy.sh "$SHA" < /dev/null
```

`deploy.sh` migrates the database, starts the new api, Caddy and engine, and then checks the site from the server, over
the public name. If a step or a check fails it goes back to the previous release and exits with 1. Open
`https://astra.example.com` and log in as `admin`.

- **Update**: `git pull`, set `SHA` again, build, then repeat this section.
- **Roll back**: `./deploy/deploy.sh <older sha> < /dev/null`. The last five releases and their images stay on the
  server. Migrations only go forward; `deploy.sh` refuses an image that is too old for the data.
- **IP allowlist**: with `ALLOWED_IPS` set, include the server's own public addresses, or the checks get 403.
- **New password**: write the new hash with `bootstrap-secrets.sh` and restart the api with
  `docker compose -p astra restart api`. All sessions end.
- **Check for leaked secrets**: `sudo bash deploy/scan-secrets.sh`.

State lives in the Docker volumes `astra_pgdata`, `astra_redisdata`, `astra_journal`, `astra_edge_data` and
`astra_edge_config`. The stack makes no backups; `docker compose -p astra exec -T postgres pg_dump -U astra astra`
prints a dump.

## Deploy from GitHub Actions (optional)

`.github/workflows/deploy.yml` does the same from your own repository: it builds the images of a commit of `main` that
passed CI, pushes them to GHCR and runs `deploy.sh` over SSH. It starts only by hand (Actions → Deploy → Run workflow)
and is skipped until you turn it on:

1. On the server: finish section 1, write `astra.env` with `ASTRA_REGISTRY=ghcr.io/<owner of the repository>`, and
   create the secrets.
2. In the repository, under Settings → Secrets and variables → Actions, add three secrets. Better still, add them to an
   environment named `production` and give it a required reviewer.

   | Secret               | Value                                                                              |
   | -------------------- | ---------------------------------------------------------------------------------- |
   | `DEPLOY_HOST`        | address of the server                                                              |
   | `DEPLOY_SSH_KEY`     | private key of the user `deploy`, used for nothing else                            |
   | `DEPLOY_KNOWN_HOSTS` | the server's `known_hosts` line; compare its fingerprint with the server's console |

3. Add the repository variable `DEPLOY_ENABLED` with the value `true`.

In a public repository the logs of a run are public too. GitHub masks secrets in them but not variables, which is why
the address of the server is a secret.

## Real money

With `VENUE_MODE=live` bots of live accounts send real orders and can lose real money. You run the software at your own
risk. Check first that you may use Polymarket where you live and where the server stands; the engine asks Polymarket
about the server's location and sends no live orders unless the answer is yes. Start with paper accounts, keep the site
behind `ALLOWED_IPS`, and connect a wallet that holds only what you are ready to lose.
