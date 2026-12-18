# Verification of this source package

Completed locally:
- Node syntax checks for main process, outbox, screenshot scheduling, UI and dashboard script.
- 10 automated unit tests: randomized capture counts; late start; inherited settings and disable override; public key safety; offline persistence; in-flight heartbeat safety; cross-employee queue isolation; temporary failure; permanent failure reporting; screenshot upload and metadata ordering.
- Actual static dashboard build with placeholder public credentials and subsequent rejection of a placeholder secret key.
- Tracker configuration generation with placeholder public credentials; placeholder configuration removed afterward.
- GitHub workflow runner labels reviewed against GitHub documentation.
- Source reviewed for private storage, RLS and role separation.

Not completed in this environment:
- Node dependency install (external packages were not available in the local npm cache).
- Actual Windows / macOS installer build, code signing, notarization or native screen capture / idle tests.
- SQL execution or policy tests on a live Supabase project.
- End-to-end deployment or validation against actual employee data.

Run the GitHub workflow and pilot checklist in SETUP-GUIDE.md before production. No existing database or deployed application was modified.
