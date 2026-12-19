# GATP Time Tracker v1.4.0

An Electron time tracker (Windows/macOS) and web dashboard for the GATP team.

Start with **[SETUP-GUIDE.md](SETUP-GUIDE.md)**. The repository is intentionally split into `tracker/` (native app), `dashboard/` (Vercel root), `supabase/` (database schema), and `.github/workflows/` (installer workflow). Vercel uses environment variables. The desktop installer is configured with Hubstafff public client settings; GitHub Actions secrets can override these settings. No privileged credentials are included.

The ZIP contains source only. Build installers from GitHub Actions → **Build Desktop Tracker**. See the guide for the deployment and pilot checklist, test limits and tracking/privacy behavior.

## Google Workspace sign-in and employee management

Employees select **Continue with Google**, choose their `@gatpsolutions.com` Google work account, and are created as employees on the first verified Google sign-in. No separate registration or email OTP is needed. The application accepts verified Google OAuth sessions only; email/password and email-code sessions cannot access tracker data. Your verified existing administrator stays an administrator when Google links to the matching account. The hosted dashboard supports read-only employee reporting. Admins can deactivate accounts and add/correct time, with an audit history.

Configure the dedicated Google OAuth client and Supabase Google provider and redirect allowlist once, as described in the setup guide. Only public Supabase client settings are shipped. Keep the Google client secret in Supabase.
