import { VaultApiError } from "@/features/vault/vault-api";

/**
 * Requests for the parts of the API the vault modules do not wrap: account,
 * profile and admin endpoints. Several of those answer a form post with a
 * redirect whose query says how it went, as the browser forms expect.
 */

async function failure(response: Response, fallback: string): Promise<never> {
  const message = (await response.text()).trim();
  throw new VaultApiError(
    message || `${fallback} (${response.status}).`,
    response.status,
    response.headers.get("Retry-After"),
  );
}

/** Sends JSON with the CSRF header and returns the JSON answer, if any. */
export async function postJson<T>(
  path: string,
  csrfToken: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) return failure(response, "Aeralyth refused the request");
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/**
 * Posts a form the way the browser pages do (CSRF token first) and returns
 * the redirect target, or null when the answer was not a redirect.
 */
export async function postForm(
  path: string,
  csrfToken: string,
  fields: Record<string, string>,
  signal?: AbortSignal,
): Promise<URL | null> {
  const body = new URLSearchParams({ csrf_token: csrfToken, ...fields });
  return locationOf(
    await fetch(path, {
      method: "POST",
      headers: {
        Accept: "text/html",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
      signal,
    }),
  );
}

/** Posts multipart form data (CSRF token first) and returns the redirect. */
export async function postMultipart(
  path: string,
  csrfToken: string,
  fields: Array<[string, string | Blob, string?]>,
  signal?: AbortSignal,
): Promise<URL | null> {
  const form = new FormData();
  form.append("csrf_token", csrfToken);
  for (const [name, value, fileName] of fields) {
    if (typeof value === "string") form.append(name, value);
    else form.append(name, value, fileName);
  }
  return locationOf(
    await fetch(path, {
      method: "POST",
      headers: { "X-CSRF-Token": csrfToken },
      body: form,
      signal,
    }),
  );
}

async function locationOf(response: Response): Promise<URL | null> {
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("Location");
    // Only the path and query matter; the base keeps relative targets valid.
    return location ? new URL(location, "https://aeralyth.invalid") : null;
  }
  if (!response.ok) return failure(response, "Aeralyth refused the request");
  await response.body?.cancel();
  return null;
}
