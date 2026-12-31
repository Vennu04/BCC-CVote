// Text for sending someone their login (WhatsApp, SMS). The password is
// only ever shown once — right after the account is made or reset — so the
// copy buttons are the admin's one chance to pass it on.
export const loginText = ({ name, team_code, password }) =>
  `${name ? `${name} — ` : ""}BCC-CVote login\nCode: ${team_code}\nPassword: ${password}\n(You'll choose a new password the first time.)`;

export const allLoginsText = (people = []) =>
  ["BCC-CVote logins (choose a new password the first time)", "",
    ...people.map((p, i) => `${i + 1}. ${p.name} — Code: ${p.team_code} · Password: ${p.password}`)].join("\n");

export async function copyText(text, toast, what = "Copied") {
  try {
    await navigator.clipboard.writeText(text);
    toast?.success?.(what, { duration: 1500 });
    return true;
  } catch {
    toast?.error?.("Couldn't copy — your browser may be blocking clipboard access");
    return false;
  }
}
