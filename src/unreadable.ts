/**
 * Why Google won't open a Google Ads account for this login, and what to do about it: one table, read by the account check
 * (session.ts account(), the error a tool returns), list_accounts (each `unreadable` entry's next_step) and the first email
 * (lifecycle.ts first_steps). Before this, any reason but CUSTOMER_NOT_ENABLED read "most likely closed or cancelled; don't
 * call it again", even TWO_STEP_VERIFICATION_NOT_ENROLLED on an open account (#69617, 2026-12-05), and first_steps sent a
 * blocked login the campaign question (6 of 11 such users, 2026-11-21 → 12-06).
 *
 * `model` goes to the AI (it already has Google's own text beside it); `user` is the email paragraph, in the user's words,
 * no ids. CUSTOMER_NOT_ENABLED's model text stays in session.ts (it names the accounts to use instead); its email is here.
 */
export type NextStep = { code: string; model: string; subject: string; user: string };

const STEPS: NextStep[] = [
  {
    code: "NOT_GRANTED",
    model: "",   // list_accounts carries the grant_url and its own note
    subject: "Camberstack isn't allowed into Google Ads yet",
    user: "When you connected Camberstack, Google Ads wasn't one of the things you let it use, so it can't see your account. "
      + "Ask Claude or ChatGPT \"List my Google Ads accounts\": the answer has a link that adds Google Ads in one click. You don't need to reconnect.",
  },
  {
    code: "TWO_STEP_VERIFICATION_NOT_ENROLLED",
    model: "The account is open, not closed: an administrator requires 2-Step Verification on every login that uses it, and this "
      + "Google login doesn't have it turned on. Tell the user to turn it on at https://myaccount.google.com/security, then try "
      + "again; nothing needs reconnecting.",
    subject: "Your Google Ads account needs 2-Step Verification",
    user: "Your Google Ads account is fine, but an administrator set it to require 2-Step Verification on every Google login that "
      + "uses it, apps like Camberstack included, and the login you connected with doesn't have it on yet. Turn it on at "
      + "myaccount.google.com/security, then ask again. You don't need to reconnect.",
  },
  {
    code: "CUSTOMER_NOT_ENABLED",
    model: "",   // session.ts: the new-account / closed wording, with the accounts to use instead
    subject: "Your Google Ads account isn't open yet",
    user: "Google won't open your Google Ads account to apps yet. A new account stays like this until its setup in Google Ads is "
      + "finished: the steps Google asks for, such as billing, business details and a first campaign. Finish those at "
      + "ads.google.com and Camberstack can read it, usually within minutes. A closed or cancelled account gives the same answer; "
      + "if yours was closed, reopening it in Google Ads works too.",
  },
  {
    code: "USER_PERMISSION_DENIED",
    model: "This Google login isn't allowed to read that account (its access was removed or never covered it). It isn't closed. "
      + "Ask the user to have an account admin check Google Ads, Admin > Access and security; don't call it again until they have.",
    subject: "Your Google login can't open that Google Ads account",
    user: "Google says the login you connected with isn't allowed to read your Google Ads account: its access was removed, or "
      + "never covered that account. An admin of the account can check in Google Ads, under Admin, then Access and security.",
  },
  {
    code: "ACCOUNT_SUSPENDED",
    model: "Google has suspended this account; it isn't closed. The user can see why and appeal in Google Ads. Don't call it again "
      + "until they say it's reinstated.",
    subject: "Google has suspended your Google Ads account",
    user: "Google has suspended your Google Ads account, so no app can read it. Google Ads shows why, and how to appeal, when you sign in.",
  },
  {
    code: "NOT_ADS_USER",
    model: "This Google login has no access to any Google Ads account. The account is most likely under another login: the user "
      + "checks which one in Google Ads (Admin > Access and security) and connects with that.",
    subject: "Camberstack can't find a Google Ads account",
    user: "The Google login you connected with doesn't have access to any Google Ads account. If your account is under a different "
      + "login (a work one, say), disconnect Camberstack in Claude or ChatGPT and connect again with that login; in Google Ads, "
      + "Admin, then Access and security, shows which logins have access. If you don't have a Google Ads account yet, you'd create "
      + "one at ads.google.com first.",
  },
];

/** The step for Google's error text (or a users.ads_unreadable list of codes), first match in table order; null if none fits. */
export function nextStep(errorOrCodes: string | null | undefined): NextStep | null {
  if (!errorOrCodes) return null;
  return STEPS.find((s) => errorOrCodes.includes(s.code)) ?? null;
}
