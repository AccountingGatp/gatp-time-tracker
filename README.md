# GATP Time Tracker v1.8.1

An Electron time tracker (Windows/macOS) and web dashboard for the GATP team.

Start with **[SETUP-GUIDE.md](SETUP-GUIDE.md)**. The repository is intentionally split into `tracker/` (native app), `dashboard/` (Vercel root), `supabase/` (database schema), and `.github/workflows/` (installer workflow). Vercel uses environment variables. The desktop installer is configured with Hubstafff public client settings; GitHub Actions secrets can override these settings. No privileged credentials are included.

The ZIP contains source only. Build installers from GitHub Actions → **Build Desktop Tracker**. See the guide for the deployment and pilot checklist, test limits and tracking/privacy behavior.

## Google Workspace sign-in and employee management

Employees select **Continue with Google**, choose their `@gatpsolutions.com` Google work account, and are created as employees on the first verified Google sign-in. No separate registration or email OTP is needed. The application accepts verified Google OAuth sessions only; email/password and email-code sessions cannot access tracker data. Your verified existing administrator stays an administrator when Google links to the matching account. The hosted dashboard supports read-only employee reporting. Admins can deactivate accounts and add/correct time, with an audit history.

Configure the dedicated Google OAuth client and Supabase Google provider and redirect allowlist once, as described in the setup guide. Only public Supabase client settings are shipped. Keep the Google client secret in Supabase.

## Desktop download and project-only mode

Visit https://tracker.gatpsolutions.com/?download=1, sign in using Google Workspace, then choose the Windows or macOS installer. The website offers public release binaries to verified GATP users without a GitHub login. The app authenticates separately using Google PKCE in the system browser; Open desktop tracker on the download page supplies only the work-email hint, not a session token. Google may still require consent or MFA.

Project selection is required. Task selection and work notes default to off and can be enabled independently by an administrator under Settings → Timer entry fields. Historical data is retained. Installers are pilot builds and require OS-level testing and signing before broad deployment.

## Compact desktop tracker

Use the minus button inside the tracker header to keep the compact timer visible. Expand with the square button or maximize the window to change projects or use enabled task/work-note fields. Normal OS minimize hides the window without stopping the timer. Restore to the compact view. Dashboard access, launch preferences, tracking disclosure and sign-out are available from the expanded tracker menu and system tray. Routine sync badges and screenshot previews are no longer shown; permission or actual tracking errors remain visible.

## Idle review and manual activity

After 10 minutes without input (or a configured per-person threshold), the timer closes at the last input, then counts an unrecorded idle interval locally. On return, choose Keep (0% activity) or Discard, followed by Stop or Resume. The review opens in its own small window, even when the main timer is hidden. Resume continues the displayed project total while starting a new database entry at the decision time. The displayed project timer resets when switching projects or starting a new local calendar day (midnight), including when the app stays open, is minimized, or resumes after restart. It continues across start/stop and idle review within the same project and day; only the current-day portion of an interval crossing midnight is shown. Recorded time is preserved. On upgrade from an older undated clock the large display resets once, while recorded Today time and history remain intact. No screenshots or app usage are collected during the paused interval. Lock and sleep also pause and offer review on return; their time is retained only by explicit choice. Shutdown and app-closed time are excluded. Kept idle and admin-added manual time appear as inactive timeline cards; both reduce weighted overall activity. Select a project in Timesheets or Reports to prefill Add time.
