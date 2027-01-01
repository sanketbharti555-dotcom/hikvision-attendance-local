# Token safety

- A GitHub token is used **only** for the initial push / CI deploy, passed via environment
  variable or GitHub Actions secrets — never written into code, files, or commit messages.
- Prefer a **fine-grained PAT** (single repo, contents:write) over a classic token.
- **Revoke the token immediately after the push** (GitHub → Settings → Developer settings).
- If a token is ever committed by accident: revoke it first, then purge it from history
  (`git filter-repo` / BFG) and rotate anything it could access.
