const express = require("express");
const { exec, execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const PORT = parseInt(process.env.PORT || "3000", 10);
const KEYS_DIR = process.env.KEYS_DIR || "/keys";
const PROJECTS_DIR = process.env.PROJECTS_DIR || "/data/projects";
const BASE_PATH = process.env.BASE_PATH || "";

const SSH_DIR = path.join(KEYS_DIR, "ssh");
const GPG_DIR = path.join(KEYS_DIR, "gpg");
const SSH_KEY_FILE = path.join(SSH_DIR, "id_ed25519");
const SSH_PUB_FILE = path.join(SSH_DIR, "id_ed25519.pub");
const KNOWN_HOSTS_FILE = path.join(SSH_DIR, "known_hosts");

function sh(cmd, opts = {}) {
  return new Promise((resolve, reject) => {
    exec(cmd, { timeout: 120000, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve((stdout || "").trim());
    });
  });
}

function ensureDir(dir, mode = 0o700) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode });
}

// ─── SSH ───────────────────────────────────────────────

function getSSHStatus() {
  if (!fs.existsSync(SSH_KEY_FILE)) return { exists: false };

  let fingerprint = "";
  try {
    fingerprint = execSync(`ssh-keygen -lf "${SSH_KEY_FILE}"`, { encoding: "utf8" }).trim();
  } catch {}
  let publicKey = "";
  try {
    publicKey = fs.readFileSync(SSH_PUB_FILE, "utf8").trim();
  } catch {}

  return { exists: true, fingerprint, publicKey };
}

async function generateSSHKey(hosts = ["github.com", "gitlab.com"]) {
  ensureDir(SSH_DIR);

  if (fs.existsSync(SSH_KEY_FILE)) {
    throw new Error("SSH key already exists. Use regenerate instead.");
  }

  await sh(`ssh-keygen -t ed25519 -f "${SSH_KEY_FILE}" -N "" -C "opencode" -q`);
  fs.chmodSync(SSH_KEY_FILE, 0o600);

  if (hosts.length > 0) {
    const hostsArg = hosts.join(" ");
    try {
      const result = await sh(`ssh-keyscan -t rsa,ecdsa,ed25519 ${hostsArg} 2>/dev/null`);
      fs.writeFileSync(KNOWN_HOSTS_FILE, result + "\n", { mode: 0o644 });
    } catch {}
  }

  return getSSHStatus();
}

async function regenerateSSHKey(hosts) {
  if (fs.existsSync(SSH_KEY_FILE)) {
    fs.rmSync(SSH_DIR, { recursive: true, force: true });
  }
  return generateSSHKey(hosts);
}

// ─── GPG ───────────────────────────────────────────────

function getGPGStatus() {
  const signingIdFile = path.join(GPG_DIR, "signing-key-id");
  if (!fs.existsSync(signingIdFile)) return { exists: false };

  const keyId = fs.readFileSync(signingIdFile, "utf8").trim();
  let name = "";
  let email = "";
  try {
    const listing = execSync(
      `GNUPGHOME="${GPG_DIR}" gpg --list-secret-keys --with-colons --keyid-format LONG "${keyId}" 2>/dev/null`,
      { encoding: "utf8" }
    );
    const uid = listing.split("\n").find((l) => l.startsWith("uid:"));
    if (uid) {
      const parts = uid.split(":");
      const uidStr = parts[9] || "";
      const m = uidStr.match(/^(.*?)\s*<([^>]+)>/);
      if (m) { name = m[1]; email = m[2]; }
    }
  } catch {}

  let publicKey = "";
  try {
    publicKey = execSync(
      `GNUPGHOME="${GPG_DIR}" gpg --export --armor "${keyId}" 2>/dev/null`,
      { encoding: "utf8" }
    ).trim();
  } catch {}

  return { exists: true, keyId, name, email, publicKey };
}

async function generateGPGKey(name, email) {
  ensureDir(GPG_DIR);

  const signingIdFile = path.join(GPG_DIR, "signing-key-id");
  if (fs.existsSync(signingIdFile)) {
    throw new Error("GPG key already exists. Use regenerate instead.");
  }

  const cfgFile = path.join(GPG_DIR, "keygen.conf");
  const cfg = [
    "%echo Generating GPG key",
    "Key-Type: RSA",
    "Key-Length: 4096",
    "Subkey-Type: RSA",
    "Subkey-Length: 4096",
    `Name-Real: ${name}`,
    `Name-Email: ${email}`,
    "Expire-Date: 0",
    "%no-protection",
    "%commit",
    "%echo Done",
  ].join("\n");

  fs.writeFileSync(cfgFile, cfg);

  await sh(`GNUPGHOME="${GPG_DIR}" gpg --batch --generate-key "${cfgFile}"`);
  fs.unlinkSync(cfgFile);

  const output = execSync(
    `GNUPGHOME="${GPG_DIR}" gpg --list-secret-keys --with-colons --keyid-format LONG 2>/dev/null`,
    { encoding: "utf8" }
  );
  const secLine = output.split("\n").find((l) => l.startsWith("sec:"));
  if (!secLine) throw new Error("Could not determine GPG key ID");
  const keyId = secLine.split(":")[4];
  fs.writeFileSync(signingIdFile, keyId + "\n");

  return getGPGStatus();
}

async function regenerateGPGKey(name, email) {
  const signingIdFile = path.join(GPG_DIR, "signing-key-id");
  let oldKeyId = "";
  if (fs.existsSync(signingIdFile)) {
    oldKeyId = fs.readFileSync(signingIdFile, "utf8").trim();
  }

  if (oldKeyId) {
    try {
      await sh(
        `GNUPGHOME="${GPG_DIR}" gpg --batch --yes --delete-secret-and-public-key "${oldKeyId}"`
      );
    } catch {}
  }

  fs.rmSync(GPG_DIR, { recursive: true, force: true });
  return generateGPGKey(name, email);
}

// ─── Projects ──────────────────────────────────────────

function safeName(name) {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 128);
}

function listProjects() {
  ensureDir(PROJECTS_DIR);
  try {
    return fs
      .readdirSync(PROJECTS_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => ({
        name: e.name,
        path: path.join(PROJECTS_DIR, e.name),
        git: fs.existsSync(path.join(PROJECTS_DIR, e.name, ".git")),
      }));
  } catch {
    return [];
  }
}

async function cloneRepo(url, name) {
  ensureDir(PROJECTS_DIR);
  const repoName = name || url.split("/").pop().replace(/\.git$/, "");
  const safe = safeName(repoName);
  const dest = path.join(PROJECTS_DIR, safe);

  if (fs.existsSync(dest)) {
    throw new Error(`Project "${safe}" already exists`);
  }

  await sh(`git clone "${url}" "${dest}"`);

  return { name: safe, path: dest };
}

function deleteProject(name) {
  const safe = safeName(name);
  const fullPath = path.join(PROJECTS_DIR, safe);
  if (!fs.existsSync(fullPath)) throw new Error("Project not found");
  if (!fullPath.startsWith(PROJECTS_DIR + path.sep)) throw new Error("Invalid path");
  fs.rmSync(fullPath, { recursive: true, force: true });
  return { deleted: safe };
}

// ─── Server ────────────────────────────────────────────

const app = express();
app.use(express.json());

if (BASE_PATH) {
  const bp = BASE_PATH;
  app.use(bp, express.static(path.join(__dirname, "public")));
  app.get(bp, (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

  app.get(`${bp}/api/ssh/status`, (_req, res) => res.json(getSSHStatus()));
  app.post(`${bp}/api/ssh/generate`, async (req, res) => {
    try {
      const hosts = req.body.hosts || ["github.com", "gitlab.com"];
      const result = await generateSSHKey(hosts);
      res.json(result);
    } catch (e) {
      res.status(409).json({ error: e.message });
    }
  });
  app.post(`${bp}/api/ssh/regenerate`, async (req, res) => {
    try {
      const hosts = req.body.hosts || ["github.com", "gitlab.com"];
      const result = await regenerateSSHKey(hosts);
      res.json(result);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get(`${bp}/api/gpg/status`, (_req, res) => res.json(getGPGStatus()));
  app.post(`${bp}/api/gpg/generate`, async (req, res) => {
    try {
      if (!req.body.name || !req.body.email) {
        return res.status(400).json({ error: "name and email are required" });
      }
      const result = await generateGPGKey(req.body.name, req.body.email);
      res.json(result);
    } catch (e) {
      res.status(409).json({ error: e.message });
    }
  });
  app.post(`${bp}/api/gpg/regenerate`, async (req, res) => {
    try {
      if (!req.body.name || !req.body.email) {
        return res.status(400).json({ error: "name and email are required" });
      }
      const result = await regenerateGPGKey(req.body.name, req.body.email);
      res.json(result);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get(`${bp}/api/projects`, (_req, res) => res.json(listProjects()));
  app.post(`${bp}/api/projects/clone`, async (req, res) => {
    try {
      if (!req.body.url) return res.status(400).json({ error: "url is required" });
      const result = await cloneRepo(req.body.url, req.body.name);
      res.status(201).json(result);
    } catch (e) {
      res.status(409).json({ error: e.message });
    }
  });
  app.delete(`${bp}/api/projects/:name`, (req, res) => {
    try {
      const result = deleteProject(req.params.name);
      res.json(result);
    } catch (e) {
      res.status(404).json({ error: e.message });
    }
  });
} else {
  app.use(express.static(path.join(__dirname, "public")));
  app.get("/", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

  app.get("/api/ssh/status", (_req, res) => res.json(getSSHStatus()));
  app.post("/api/ssh/generate", async (req, res) => {
    try {
      const hosts = req.body.hosts || ["github.com", "gitlab.com"];
      const result = await generateSSHKey(hosts);
      res.json(result);
    } catch (e) {
      res.status(409).json({ error: e.message });
    }
  });
  app.post("/api/ssh/regenerate", async (req, res) => {
    try {
      const hosts = req.body.hosts || ["github.com", "gitlab.com"];
      const result = await regenerateSSHKey(hosts);
      res.json(result);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/gpg/status", (_req, res) => res.json(getGPGStatus()));
  app.post("/api/gpg/generate", async (req, res) => {
    try {
      if (!req.body.name || !req.body.email) {
        return res.status(400).json({ error: "name and email are required" });
      }
      const result = await generateGPGKey(req.body.name, req.body.email);
      res.json(result);
    } catch (e) {
      res.status(409).json({ error: e.message });
    }
  });
  app.post("/api/gpg/regenerate", async (req, res) => {
    try {
      if (!req.body.name || !req.body.email) {
        return res.status(400).json({ error: "name and email are required" });
      }
      const result = await regenerateGPGKey(req.body.name, req.body.email);
      res.json(result);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/projects", (_req, res) => res.json(listProjects()));
  app.post("/api/projects/clone", async (req, res) => {
    try {
      if (!req.body.url) return res.status(400).json({ error: "url is required" });
      const result = await cloneRepo(req.body.url, req.body.name);
      res.status(201).json(result);
    } catch (e) {
      res.status(409).json({ error: e.message });
    }
  });
  app.delete("/api/projects/:name", (req, res) => {
    try {
      const result = deleteProject(req.params.name);
      res.json(result);
    } catch (e) {
      res.status(404).json({ error: e.message });
    }
  });
}

app.listen(PORT, "0.0.0.0", () => {
  console.log(`project-mgr listening on :${PORT}, keys=${KEYS_DIR}, projects=${PROJECTS_DIR}, base=${BASE_PATH || "/"}`);
});
