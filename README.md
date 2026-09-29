# Loan Consulting CRM — Pilot v1

This is a working local pilot of the CRM we designed together. It has two parts
that both need to run at the same time:

- **backend** — stores your data (a single file called `local.db`, created
  automatically the first time you start it — this file IS your entire database,
  back it up by simply copying it).
- **frontend** — the actual app you click around in, in your browser.

## First time setup

You'll need Node.js installed on your laptop (download from nodejs.org if you
don't have it — the "LTS" version).

1. Start the backend first — open `backend/README.md` and follow those 3 steps.
2. Then start the frontend — open `frontend/README.md` and follow those steps.
3. Open the link the frontend shows you (usually http://localhost:5173) in
   your browser (Chrome recommended).

Every time you want to use the app afterward, you repeat: start backend,
then start frontend, then open the browser link. Two terminal windows stay
open in the background while you work.

## What changed in this update (Required fields, stricter duplicate rule, New Contact layout)

Only these three things changed. Everything else in the app is untouched.

- **Name and Mobile are now required** on both New Contact and New Lead. If either
  is blank, "Save", "Save & Create Lead/Task" and "Save & Create Loan Files" all refuse
  and show a red message inside the form instead of saving.
- **Stricter duplicate rule: Mobile number + Role only.** Two records of the SAME
  role (Lead, Connector or Banker) can no longer share a mobile number, no matter what
  name is on them. Before, the name also had to match exactly, so the same number typed
  with a slightly different name slipped through. Mobile 2 counts too (a match in
  either field is a duplicate). The same person can still be a Lead AND a Connector
  AND a Banker with one number, because the check only compares records of the same role.
  The rule is enforced by the server on every create and every edit, so it applies the
  same way in New Contact, New Lead, the Lead/Contact cards and the Lead detail page.
  Editing a record and leaving its own number alone never flags itself.
- **New Contact layout:** "Contact Type" (and "Bank / NBFC" when Banker is chosen) now
  sit side by side at the very top of the form, above Name. Behavior is unchanged.

**Please note:** because the rule now looks only at the mobile number, two different
people who genuinely share one number in the same role (for example two bankers using
one office phone) will now be blocked. That is the trade-off of this stricter rule.

## Deploying (GitHub + Render + Turso)

1. On GitHub, delete the current `backend` and `frontend` folders in your repo.
2. Drag-and-drop the `backend` and `frontend` folders from this zip back in,
   using GitHub's web upload interface (no command line needed).
3. Render auto-redeploys both services a few moments after the push.
4. The free-tier backend service sleeps after ~15 minutes idle; the first
   request after that takes 30–60 seconds to wake up — this is expected.

## Your data

Everything you enter lives in Turso (production) or `backend/local.db`
(local testing only). To back up production data, use the Reporting page's
CSV export for Loan Files — note this does not cover Leads, Contacts,
Queries, or Communication Log data (no full-database export exists yet).
