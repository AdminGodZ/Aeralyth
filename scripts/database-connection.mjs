import { createHash, createHmac, pbkdf2Sync } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Turns DATABASE_URL into what the migration and start scripts need: the PG*
// variables psql reads, so that no address with a password ever appears in an
// argument list, and the name and password of the API's own database role.
// `backend/src/db_tls.rs` holds the same rules for encryption.

const variables = {
  host: "PGHOST",
  hostaddr: "PGHOSTADDR",
  port: "PGPORT",
  dbname: "PGDATABASE",
  user: "PGUSER",
  password: "PGPASSWORD",
  options: "PGOPTIONS",
  application_name: "PGAPPNAME",
  connect_timeout: "PGCONNECT_TIMEOUT",
  target_session_attrs: "PGTARGETSESSIONATTRS",
  channel_binding: "PGCHANNELBINDING",
  sslmode: "PGSSLMODE",
  sslrootcert: "PGSSLROOTCERT",
};
const systemAuthorities = "/etc/ssl/certs/ca-certificates.crt";
const urlPattern =
  /^(?<scheme>postgres(?:ql)?:\/\/)(?:(?<credentials>[^@/]*)@)?(?<hosts>[^/?]*)(?:\/(?<database>[^?]*))?(?:\?(?<query>.*))?$/su;

/** Reads a connection URL or a list of `key=value` pairs, like libpq. */
export function parseDatabaseAddress(address) {
  const settings = {};
  const url = urlPattern.exec(address)?.groups;
  if (!url) {
    const pairs =
      /([a-z_]+)\s*=\s*(?:'((?:[^'\\]|\\.)*)'|((?:[^\s\\]|\\.)*))/gu;
    for (const [, key, quoted, plain] of address.matchAll(pairs)) {
      settings[key] = (quoted ?? plain).replace(/\\(.)/gu, "$1");
    }
    if (Object.keys(settings).length === 0) {
      throw new Error("DATABASE_URL is not a PostgreSQL address");
    }
    return settings;
  }
  if (url.credentials !== undefined) {
    const [, user, , password] = /^([^:]*)(:(.*))?$/su.exec(url.credentials);
    if (user) settings.user = decodeURIComponent(user);
    if (password) settings.password = decodeURIComponent(password);
  }
  const hosts = url.hosts
    .split(",")
    .map((entry) => /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/u.exec(entry));
  if (hosts.some((entry) => !entry)) {
    throw new Error("DATABASE_URL names a host that cannot be read");
  }
  const names = hosts.map(([, host]) =>
    decodeURIComponent(host.replace(/^\[|\]$/gu, "")),
  );
  if (names.some(Boolean)) settings.host = names.join(",");
  if (hosts.some(([, , port]) => port)) {
    settings.port = hosts.map(([, , port]) => port ?? "").join(",");
  }
  if (url.database) settings.dbname = decodeURIComponent(url.database);
  for (const parameter of url.query?.split("&") ?? []) {
    const [, key, value] = /^([^=]*)=?(.*)$/su.exec(parameter);
    if (key) settings[key] = decodeURIComponent(value);
  }
  return settings;
}

/** Whether a host is on this machine or in a private network. */
export function isPrivateHost(host) {
  const name = host.replace(/\.+$/u, "").toLowerCase();
  if (name.startsWith("/")) return true;
  if (name.includes(":")) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(name);
    if (mapped) return isPrivateHost(mapped[1]);
    return (
      name === "::1" || /^f[cd][0-9a-f]{2}:|^fe[89ab][0-9a-f]:/u.test(name)
    );
  }
  const octets = /^(\d+)\.(\d+)\.\d+\.\d+$/u.exec(name)?.slice(1).map(Number);
  if (octets) {
    const [first, second] = octets;
    return (
      first === 127 ||
      first === 10 ||
      (first === 172 && second >= 16 && second < 32) ||
      (first === 192 && second === 168) ||
      (first === 169 && second === 254) ||
      // Shared address space, which hosting providers use inside.
      (first === 100 && second >= 64 && second < 128)
    );
  }
  return !name.includes(".") || /\.(?:internal|local|localhost)$/u.test(name);
}

/** Encrypts connections to public hosts and refuses to do without. */
function encryptionMode(settings) {
  const mode = settings.sslmode;
  const publicHost = (settings.hostaddr || settings.host || "")
    .split(",")
    .find((host) => host && !isPrivateHost(host));
  if (!publicHost) return mode;
  if (mode === "disable") {
    throw new Error(
      `${publicHost} is a public address, so the database connection must be encrypted; remove sslmode=disable`,
    );
  }
  return !mode || mode === "allow" || mode === "prefer" ? "require" : mode;
}

/** The environment that makes psql connect to this address. */
export function psqlEnvironment(address) {
  const settings = parseDatabaseAddress(address);
  settings.sslmode = encryptionMode(settings);
  if (settings.sslmode?.startsWith("verify-")) {
    // This psql cannot be told to use the system's authorities by name.
    if (!settings.sslrootcert || settings.sslrootcert === "system") {
      settings.sslrootcert = systemAuthorities;
    }
  }
  return Object.fromEntries(
    Object.entries(variables)
      .filter(([key]) => settings[key])
      .map(([key, name]) => [name, settings[key]]),
  );
}

/**
 * The API's own role. Its password is a keyed hash of the owner's, so the
 * migration step and the start script agree on it without configuration, and
 * it says nothing about the owner's. Null without a password to start from.
 */
export function apiRole(address) {
  const { user, password } = parseDatabaseAddress(address);
  if (!user || !password) return null;
  const name = `${user.slice(0, 59)}_api`;
  const derive = (purpose) =>
    createHmac("sha256", password).update(`${purpose}:${name}`).digest();
  const secret = derive("aeralyth-api-role").toString("base64url");
  return {
    name,
    password: secret,
    verifier: scramVerifier(
      secret,
      derive("aeralyth-api-role-salt").subarray(0, 16),
    ),
  };
}

/** What PostgreSQL stores for a password, so it never sees the password. */
function scramVerifier(password, salt, iterations = 4096) {
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const key = (label) => createHmac("sha256", salted).update(label).digest();
  const stored = createHash("sha256").update(key("Client Key")).digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${stored.toString("base64")}:${key("Server Key").toString("base64")}`;
}

/** The same address for another user. */
export function withCredentials(address, user, password) {
  const url = urlPattern.exec(address)?.groups;
  // In a list of pairs, the last one counts.
  if (!url) return `${address} user=${user} password=${password}`;
  const query = url.query
    ?.split("&")
    .filter((parameter) => !/^(?:user|password)=/u.test(parameter))
    .join("&");
  return [
    url.scheme,
    `${encodeURIComponent(user)}:${encodeURIComponent(password)}@${url.hosts}`,
    url.database === undefined ? "" : `/${url.database}`,
    query ? `?${query}` : "",
  ].join("");
}

/** Everything the scripts read, as variables. */
export function connectionVariables(environment) {
  const address = environment.DATABASE_URL;
  const explicit = environment.AERALYTH_API_DATABASE_URL?.trim();
  const settings = psqlEnvironment(address);
  if (environment.PGOPTIONS) {
    settings.PGOPTIONS = [settings.PGOPTIONS, environment.PGOPTIONS]
      .filter(Boolean)
      .join(" ");
  }
  if (explicit) {
    // Checked here, where a mistake can still be explained.
    const { PGUSER = "" } = psqlEnvironment(explicit);
    return { ...settings, api_role: PGUSER, api_database_url: explicit };
  }
  const role = apiRole(address);
  if (!role) return settings;
  return {
    ...settings,
    api_role: role.name,
    api_role_password: role.password,
    api_role_verifier: role.verifier,
    api_database_url: withCredentials(address, role.name, role.password),
  };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    for (const [name, value] of Object.entries(
      connectionVariables(process.env),
    )) {
      process.stdout.write(`${name}=${value}\0`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
