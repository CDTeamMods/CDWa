# Security Policy 🛡️

Security and cryptographic integrity are fundamental pillars of **CDWA**. We take the protection of identity keys, session tokens, and the privacy of messages transmitted over the protocol seriously.

---

## 📦 Supported Versions

Only the latest versions actively receive security fixes and cryptographic patches:

| Version | Security Patch Support |
| :--- | :--- |
| `0.3.x` (Current) | ✅ |
| `< 0.3.0` | ❌ |

---

## 🚨 Reporting a Vulnerability

If you have discovered a security flaw, cryptographic memory leak, vulnerability in the Noise Protocol handshake, or weakness in credential storage, **please do not open a public GitHub Issue**.

### 1. Recommended Channel: GitHub Private Vulnerability Reporting
The safest and most direct way to report a vulnerability is by using GitHub's native feature:
1. Open the **Security** tab at the top of the repository.
2. Click **Advisories** in the left-hand sidebar.
3. Click the green **"Report a vulnerability"** button.

This opens a private, encrypted discussion between you and the project maintainers, allowing direct collaboration on a patch before public disclosure.

### 2. What to Include in Your Report:
To help us reproduce and fix the issue as quickly as possible, please include:
* A clear description of the vulnerability and its potential impact.
* Step-by-step instructions or Proof of Concept (PoC) code to reproduce it.
* Your Node.js version, operating system, and installed version of CDWA.
* Possible fixes or mitigation suggestions (if you have a proposed solution).

### 3. Response Timelines & Commitment (SLA):
* **Initial acknowledgment**: within **48 hours**.
* **Impact assessment and triage**: within **5 business days**.
* **Fix release**: top priority, with immediate publication of a new version to npm and credit to the researcher in the release *Advisory* (if you wish to be credited).

---

## 🔒 Security Best Practices for Users

When developing bots or automations with CDWA, follow these recommendations to keep your credentials secure:

1. **Use At-Rest Encryption**:
   Always use `useSecureAuthState(path, masterPassphrase)` with a strong passphrase or key loaded from environment variables (`process.env.SESSION_ENCRYPTION_KEY`). This ensures that `.json` files written to disk remain protected with **AES-256-GCM**.
2. **Never commit authentication folders**:
   Make sure the folder where credentials are stored (e.g., `auth_info/`, `creds/`) is listed in your `.gitignore` file.
3. **Keep dependencies up to date**:
   Periodically run `npm audit` and update to the latest package versions.
