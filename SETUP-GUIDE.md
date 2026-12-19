# GATP Time Tracker 1.5 — deployment and pilot guide

This package contains the original GATP Electron desktop tracker and its admin dashboard, updated for a shared Supabase project, randomized screenshots and GitHub Actions installer builds. It is an independent GATP design. There is no Hubstaff integration and the installer does not contain any Hubstaff code.

## 1. Create your private GitHub repository

1. Extract this source ZIP on your computer.
2. Create a **private** GitHub repository named `gatp-time-tracker`.
3. Upload the extracted contents to the repository root (`.github`, `dashboard`, `tracker`, `supabase`, `scripts`, and the files at the root). Do not upload the ZIP itself. GitHub Desktop is a convenient way to publish the extracted folder and include hidden folders. GitHub's website may require adding hidden directories separately.
4. Push to the default branch (usually `main`). Do not commit a real `.env`, server key, database password, npm dependencies or installers.

## 2. Create and configure Supabase

Use a new dedicated Supabase project for the first pilot. Choose the region and plan appropriate for your actual team, data residency and storage use. If upgrading an existing tracker, back it up first and test the SQL in a separate project before running it against existing data.

1. Open Supabase → SQL Editor → New query.
2. Copy all of `supabase/schema.sql` into the editor and run it. This is a transactional schema for a new project and includes additive fields/targeted policy replacements for earlier GATP tracker installs. It does not delete historic time records. Existing custom policies, if any, must be audited separately before production.
3. Check the tables, the `v_time_entries` view and the private `screenshots` Storage bucket. RLS is enabled on GATP tables.
4. Configure Google sign-in once in Google Auth Platform and Supabase:
   - Use a Google Cloud project owned by GATP's Google Workspace organization. Set the OAuth audience to **Internal** where supported. Request only standard sign-in scopes: openid, email, profile.
   - Create a **Web application** OAuth client named GATP Time Tracker. Add authorized JavaScript origins `https://gatp-time-tracker.vercel.app` and `https://tracker.gatpsolutions.com` (if using the custom domain).
   - Add the Supabase callback URL to Google **Authorized redirect URIs**: `https://iwpcdnpbaakpqhectvkl.supabase.co/auth/v1/callback` (replace with the correct project for another install).
   - In Supabase Authentication → Providers → Google, enable Google and enter the generated Client ID and Client Secret. Keep the secret in Supabase; do not put it in GitHub, Vercel frontend variables or the desktop app. No SMTP or email OTP templates are needed.
   - In Supabase Authentication → URL Configuration set the Site URL to the deployed dashboard origin, and explicitly allow `https://gatp-time-tracker.vercel.app/`, `https://tracker.gatpsolutions.com/` (if using the custom domain), and `gatptime://auth/callback` for Windows/macOS. Do not allow arbitrary wildcard or localhost redirect URLs for production.
   - The desktop app uses the OS's default browser, a registered `gatptime://` app link, and PKCE code exchange; it never asks the user to enter their Google credentials in an embedded window.
5. Sign in once with the company's initial administrator's Google account. For a new install only, after confirming its identity, promote its verified profile from SQL Editor (replace this example with the approved administrator email):

```sql
update public.profiles set role='admin' where email='accounting@gatpsolutions.com';
```

Existing installations retain their admin roles and deactivated accounts. New profiles require a verified company email and the trusted Google provider metadata. Only verified Google OAuth sessions can access tracker data, including existing accounts. After the administrator has successfully logged in with Google, turn off the Email provider in Supabase Authentication → Providers to stop issuance of email/password and email-code sessions. Do not disable email confirmations or authorize new users by user-editable metadata.

6. Open Supabase **Settings → API Keys** and copy the project URL and public publishable key. A legacy anon key is also supported by this package. Never paste the service-role or secret key into a frontend, installer, GitHub repository or screenshot.

## 3. Deploy the admin dashboard to Vercel

1. Vercel → Add New → Project → Import your private GitHub repository.
2. Use these settings:

| Setting | Value |
|---|---|
| Framework Preset | Other |
| Root Directory | dashboard |
| Build Command | npm run build |
| Output Directory | dist |
| Install Command | Default |
| Node.js | 24.x (or a supported modern Node version) |

3. Under Environment Variables, configure the following in the environments you intend to deploy:

| Variable | Value |
|---|---|
| SUPABASE_URL | Your Supabase project URL |
| SUPABASE_PUBLISHABLE_KEY | Your public publishable key |

If you use the legacy anon key, use `SUPABASE_ANON_KEY` instead of `SUPABASE_PUBLISHABLE_KEY`. Do not set both unless intentionally preferring the publishable key.

4. Deploy. The supplied build script writes the public client configuration to the deployment output. The dashboard uses it automatically; it will not ask each admin to enter the key.
5. In Supabase Authentication → URL Configuration, set Site URL to the production dashboard URL. Add only the specific auth redirect URLs you use.
6. The hosted dashboard accepts administrators, managers and employees. Employees can only view their own tracked activity; managers have read-only reports for all users, and administrators manage users, clients, settings and time. Database policies enforce these privileges.

## 4. Build the Windows and macOS installers

The deployed GATP repository already includes the Hubstafff **public client configuration** for building installers. It automatically builds on tracker-source changes to main, and the workflow can also be run manually. For another project, override the built-in public configuration in GitHub → Settings → Secrets and variables → Actions → **New repository secret**, using:

- `SUPABASE_URL`
- `SUPABASE_PUBLISHABLE_KEY` (or `SUPABASE_ANON_KEY`)

Then open GitHub → Actions → **Build Desktop Tracker** → **Run workflow**.

There are three separate jobs:
- `tracker-Windows-x64`: Windows 64-bit NSIS .exe installer.
- `tracker-macOS-arm64`: Apple Silicon Mac .dmg.
- `tracker-macOS-x64`: Intel Mac .dmg.

After all builds succeed, the main-branch release job publishes the three native installer files as versioned GitHub Release assets. Employees can download directly at https://tracker.gatpsolutions.com/?download=1 after Google sign-in, without a GitHub account. Assets are public binaries; verified company Google sessions remain necessary to access the application. GitHub Actions artifacts are only a fallback. Do not attempt to install the source ZIP. A version tag such as `v1.5.0` also triggers the workflow. Private repository runner minutes may be billable depending on your GitHub plan.

This package is source, not signed installers. The actual native builds must complete on GitHub's Windows/macOS runners. For a reliable organization-wide rollout, arrange Windows code signing and macOS signing/notarization through IT. Review any unsigned-build warning rather than bypassing security controls. macOS also requires the employee to grant Screen Recording in System Settings for screenshot functionality.

## 5. Sign in and manage people

1. Install and open the tracker on the test admin computer. First visible launch opens Google in the system browser; if needed, click Continue with Google. The download page also offers Open desktop tracker, which hints the verified work email and requires the same account in the PKCE flow.
2. Sign in at the Vercel admin URL. Create clients and tasks under **Clients & tasks**.
3. Employees use Continue with Google and choose their GATP work account; they automatically appear in **Team** after verified sign-in. Admins can deactivate/reactivate accounts and correct time (Timesheets → person → Edit/History). Assign manager only when all-team report access is intended.
4. In **Settings**, set screenshot frequency, blur, notifications, multi-monitor capture, idle threshold and app usage. In **Team → Tracking** you can override settings for an individual employee. The company-wide master screenshot switch overrides all employee settings.
5. Before testing or rollout, inform each employee clearly in writing about what information is collected, what the settings are, who can view it and how long it is retained. Confirm authorization for the company devices and obtain any required acknowledgment. Avoid using this tracker on personal devices or sensitive screens. The app shows a first-sign-in tracking notice and visible timer, provides a Stop button, and shows the configured screenshot frequency in the expanded tracker menu or system tray under Tracking information. Employees cannot remove recorded screenshots or edit historical activity. Provide an administrator contact for correction and privacy requests.
6. Employees select a project and press Start. In Settings → Timer entry fields the admin can enable task selection and work notes independently. Both are off by default. They do not manually upload or capture screenshots. The header minus button keeps a compact timer visible; expand to change projects or any enabled optional fields. Native OS minimize hides the app, and restoring it returns to compact view. Closing/minimizing retains the visible tray tracking indicator while tracking. Locking, sleep and system shutdown stop the timer; restart explicitly after returning. After the configured idle threshold (default 10 minutes), the timer pauses back to the last input. On return, choose Keep or Discard and Stop or Resume. Kept idle and manually added time count at 0% activity; discarded idle time is not added. No images are captured during a paused review. Deactivation blocks server access immediately; an online desktop client stops when refreshed (about 15 seconds). An offline device can only learn about deactivation when it reconnects.

## 6. Behavior and limitations

- **Screenshots:** default 2x / 10 minutes, configurable 0/1/2/3. Times are randomized in subdivisions of a clock-aligned ten-minute block. No missed-point catch-up, no extra captures through switching tasks, no capture while stopped, idle past the configured threshold or locked. In partial or idle blocks, fewer images are normal. One scheduled capture can produce multiple images if all screens are enabled.
- **Activity:** approximate combined system-input activity sampled each second, using Electron's system idle time. No actual typed characters, click content, or detailed per-input history. Separate keyboard/mouse metrics are not implemented; these require a separately vetted native input-counting component.
- **App/website usage:** disabled by default. If enabled, app name and, when separately enabled and supported by the OS/browser integration, hostname are stored. No new window titles or full URLs are collected. Historic reports may contain data collected by older builds.
- **Offline:** once the employee has verified settings, records and pending images are queued locally and uploaded when connectivity returns, under that person's session. New sign-in/start after a restart may require an online settings check. Permanent errors remain for IT review; legacy queue items of unknown ownership are retained but require review. Pending data lives in the OS user profile; use device encryption and restrict local access. Before upgrading an existing installed tracker, sync and back up its local data.
- **Retention:** configurable number of days (30 by default). The original dashboard cleanup button is retained; this package does not install a scheduled deletion job. Delete old screenshot files regularly in Settings, respecting your retention policy. The private bucket uses short-lived signed image URLs.
- There is no update server, trusted installer signing, standalone automatic retention job or Windows/macOS end-to-end test result included. These must be completed before broad rollout.

## 7. Required pilot checklist

Use a dedicated test project, two test employees, one test manager and one test admin, and nonsensitive desktop content.

- [ ] Run SQL and verify all schema objects in Supabase; confirm RLS and the storage bucket are private.
- [ ] Verify that a GATP account appears as an employee only after verified Google sign-in, that Google accounts outside the domain cannot register, that the desktop callback opens the installed tracker (including cancellation and retry), and that a disabled profile cannot reactivate itself.
- [ ] Build each required GitHub runner installer, then install on real Windows and macOS devices. Grant OS permissions normally.
- [ ] Start a timer and observe two full non-idle 10-minute blocks with 1x, 2x and 3x settings; verify no manual screenshot steps, correct frequencies, multiple monitors, blur and notification.
- [ ] Stop or lock during capture; verify no image is stored after stop/lock. Test automatic idle stop (including a 10-minute boundary), task switch, sleep and restart.
- [ ] Disconnect Wi-Fi with a running timer, then reconnect; verify correct time records and images without duplicate IDs. Test sign-out and account changes with pending items.
- [ ] Confirm that ordinary members cannot read or alter another employee's logs and images even by API, managers can read but not administer staff, only admins can change roles and settings, and deactivated employees cannot begin new tracking.
- [ ] Review the screenshot gallery, activity totals against expected elapsed time, local sync errors, manual retention and storage costs.

## 8. Developer verification

From the repository root:

```sh
cd tracker
npm ci
npm run check
npm test
```

The unit and syntax checks require Node only. The dashboard has a dependency-free build step (`npm --prefix dashboard run build`) using the two public environment variables. A live Supabase project is needed to validate database RLS/Auth/Storage integration; native Electron functionality requires Windows/macOS and the corresponding permissions.

Useful references:
- Vercel build settings: https://vercel.com/docs/builds/configure-a-build
- Supabase public keys: https://supabase.com/docs/guides/getting-started/api-keys
- GitHub hosted runners: https://docs.github.com/en/actions/reference/runners/github-hosted-runners

For upgraded live projects apply any missing migrations in `supabase/migrations/` in order rather than re-running the entire baseline. `supabase/test-onboarding.sql` is a rollback-only authorization regression test (requires an existing active administrator). Employee records are protected from normal UI editing and database updates after completion; a modified desktop client or compromised workstation is not a tamper-proof source of tracking events.
