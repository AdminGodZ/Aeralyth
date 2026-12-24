/**
 * Why an admin's change was not made. The API answers forms with a redirect to
 * the users page that carries one of these codes.
 */
export const ADMIN_REFUSALS: Readonly<Record<string, string>> = {
  "invalid-username":
    "Usernames are 3 to 32 letters, digits, dots, dashes or underscores.",
  "invalid-role": "The role must be admin or user.",
  "invalid-status": "The status must be active or disabled.",
  "user-exists": "A user with that name already exists.",
  "invite-exists": "An open invitation for that name already exists.",
  "self-protected": "An admin cannot change or delete their own account here.",
  "last-admin": "The last admin cannot be removed or demoted.",
  "sign-in-first":
    "The password of this account only works with its current name. Its owner has to sign in once more, then the name can be changed.",
  missing: "No such user or invitation.",
};

/** The refusal in the address of the users page, or null. */
export function adminRefusal(search: string): string | null {
  const parameters = new URLSearchParams(search);
  for (const name of ["user", "invite"]) {
    const outcome = parameters.get(name) ?? "";
    if (Object.hasOwn(ADMIN_REFUSALS, outcome)) return ADMIN_REFUSALS[outcome];
  }
  return null;
}
