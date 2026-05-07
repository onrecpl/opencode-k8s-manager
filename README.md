# OpenCode Helm Chart

Helm chart dla OpenCode web UI + Project Manager (SSH/GPG + git clone).

To repozytorium zawiera **generyczny** chart. Konfiguracja konkretnego klastra
(Infisical credentials, nazwy obrazow itp.) powinna byc dostarczana jako **override values**
przez GitOps repo (np. `onrec-playground-argo/apps/values/opencode.yaml`).

## Uzycie

```bash
helm install opencode . -f /sciezka/do/override-values.yaml
```

## Wymagane override values

Chart domyslnie ma wylaczone Infisical i nie ustawia danych git.
Minimalny override dla produkcji:

```yaml
infisical:
  enabled: true
  hostAPI: "http://infisical-backend.infisical.svc.cluster.local:8080/api"
  authentication:
    universalAuth:
      secretsScope:
        projectId: "twoj-project-id"
        envSlug: "prod"
  managedSecret:
    data:
      OPENROUTER_API_KEY: "{{ .OPENROUTER_API_KEY.Value }}"
      OPENCODE_API_KEY: "{{ .OPENCODE_API_KEY.Value }}"
      ZEN_API_KEY: "{{ .ZEN_API_KEY.Value }}"

git:
  config:
    userName: "Jan Kowalski"
    userEmail: "jan@example.com"

projectMgr:
  enabled: true
  image:
    repository: twoj-registry/opencode-project-mgr
    tag: "latest"
```

## Project Manager

Panel webowy do zarzadzania kluczami SSH/GPG i klonowania repozytoriow git.

### Funkcje panelu

- **SSH Key** — generowanie/regeneracja klucza ED25519, skanowanie known_hosts
- **GPG Key** — generowanie/regeneracja klucza RSA 4096 (bez passphrase)
- **Projects** — klonowanie repozytoriow git

Klucze prywatne na oddzielnym PVC (`/keys`) — OpenCode nie ma do niego dostepu.
Panel wyswietla tylko klucze publiczne.

### Budowanie obrazu

```bash
cd src/project-mgr
docker build -t twoj-registry/opencode-project-mgr:latest .
docker push twoj-registry/opencode-project-mgr:latest
```

### Architektura

```
Pod: opencode
├── opencode (ghcr.io/anomalyco/opencode)
│   └── /data (PVC) — projekty i klucze (skopiowane przez init container)
├── project-mgr (sidecar)
│   ├── /data (PVC) — klonowanie projektow
│   └── /keys (PVC) — klucze SSH/GPG (niedostepne dla opencode)
└── init: git-setup (alpine)
    ├── /data — kopiowanie kluczy z /keys
    └── /keys (read-only)
```
