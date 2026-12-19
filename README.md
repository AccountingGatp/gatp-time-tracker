# GATP Time Tracker v1.2.0

An Electron time tracker (Windows/macOS) and web dashboard for the GATP team.

Start with **[SETUP-GUIDE.md](SETUP-GUIDE.md)**. The repository is intentionally split into `tracker/` (native app), `dashboard/` (Vercel root), `supabase/` (database schema), and `.github/workflows/` (installer workflow). Vercel uses environment variables. The desktop installer is configured with Hubstafff public client settings; GitHub Actions secrets can override these settings. No privileged credentials are included.

The ZIP contains source only. Build installers from GitHub Actions → **Build Desktop Tracker**. See the guide for the deployment and pilot checklist, test limits and tracking/privacy behavior.

## Sign-in and employee management

Employees enter their `@gatpsolutions.com` address and a six-digit email login code. The first verified sign-in creates a member profile automatically; administrators see it in Team. Existing password accounts can still sign in. The hosted dashboard supports read-only employee reporting. Admins can deactivate accounts and add/correct time, with an audit history. Configure the one-time Supabase email templates and production SMTP as described in the setup guide before rollout.
