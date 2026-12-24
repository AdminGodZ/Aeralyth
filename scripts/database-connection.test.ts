import { execFileSync } from "node:child_process";
import { createHash, createHmac, pbkdf2Sync } from "node:crypto";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  apiRole,
  connectionVariables,
  isPrivateHost,
  parseDatabaseAddress,
  psqlEnvironment,
  withCredentials,
} from "./database-connection.mjs";
import hosts from "./test-fixtures/database-hosts.json";

const plain = (host: string) => host.replace(/^\[|\]$/gu, "");

describe("the database address for psql", () => {
  it("reads every part of an address", () => {
    expect(
      psqlEnvironment(
        "postgresql://ow%40ner:p%3Aa%2Fss@db.internal:6543/cloud%20db?application_name=a&connect_timeout=5",
      ),
    ).toEqual({
      PGHOST: "db.internal",
      PGPORT: "6543",
      PGDATABASE: "cloud db",
      PGUSER: "ow@ner",
      PGPASSWORD: "p:a/ss",
      PGAPPNAME: "a",
      PGCONNECT_TIMEOUT: "5",
    });
    expect(
      parseDatabaseAddress(
        String.raw`host=db user=owner password='a \'b\\' dbname=cloud`,
      ),
    ).toEqual({
      host: "db",
      user: "owner",
      password: String.raw`a 'b\ `.trimEnd(),
      dbname: "cloud",
    });
    expect(() => parseDatabaseAddress("nonsense")).toThrow("PostgreSQL");
  });

  it("encrypts connections to public hosts", () => {
    for (const host of hosts.private) {
      expect([host, isPrivateHost(plain(host))]).toEqual([host, true]);
      const address = `postgres://u:p@${host}/d`;
      expect(psqlEnvironment(address).PGSSLMODE).toBeUndefined();
      expect(psqlEnvironment(`${address}?sslmode=disable`).PGSSLMODE).toBe(
        "disable",
      );
    }
    for (const host of hosts.public) {
      expect([host, isPrivateHost(plain(host))]).toEqual([host, false]);
      const address = `postgres://u:p@${host}/d`;
      expect(psqlEnvironment(address).PGSSLMODE).toBe("require");
      expect(psqlEnvironment(`${address}?sslmode=prefer`).PGSSLMODE).toBe(
        "require",
      );
      expect(() => psqlEnvironment(`${address}?sslmode=disable`)).toThrow(
        "must be encrypted",
      );
    }
    expect(
      psqlEnvironment("postgres://u:p@db.example.com/d?sslmode=verify-full"),
    ).toMatchObject({
      PGSSLMODE: "verify-full",
      PGSSLROOTCERT: "/etc/ssl/certs/ca-certificates.crt",
    });
  });
});

describe("the database role of the API", () => {
  const address = "postgres://owner:owner-password@db.internal:5432/cloud?a=b";

  it("follows from the owner's password without containing it", () => {
    const role = apiRole(address);
    expect(role).toEqual(apiRole(address));
    expect(role?.name).toBe("owner_api");
    expect(role?.password).toMatch(/^[\w-]{43}$/u);
    expect(apiRole(address.replace("owner-", "other-"))?.password).not.toBe(
      role?.password,
    );
    // PostgreSQL accepts the password for this verifier.
    const [, iterations, salt, stored, server] =
      /^SCRAM-SHA-256\$(\d+):([^$]+)\$([^:]+):(.+)$/u.exec(
        role?.verifier ?? "",
      ) ?? [];
    const salted = pbkdf2Sync(
      role?.password ?? "",
      Buffer.from(salt, "base64"),
      Number(iterations),
      32,
      "sha256",
    );
    const sign = (text: string) =>
      createHmac("sha256", salted).update(text).digest();
    expect(
      createHash("sha256").update(sign("Client Key")).digest("base64"),
    ).toBe(stored);
    expect(sign("Server Key").toString("base64")).toBe(server);
  });

  it("replaces only the user and password of the address", () => {
    expect(withCredentials(address, "a b", "c:d")).toBe(
      "postgres://a%20b:c%3Ad@db.internal:5432/cloud?a=b",
    );
    expect(
      withCredentials("postgres://h/d?user=x&sslmode=require", "a", "b"),
    ).toBe("postgres://a:b@h/d?sslmode=require");
    expect(
      parseDatabaseAddress(withCredentials("host=h user=x", "a", "b")),
    ).toEqual({ host: "h", user: "a", password: "b" });
  });

  it("gives way to an address chosen for the API", () => {
    const chosen = "postgres://chosen:secret@db.internal/cloud";
    const variables: Record<string, string> = connectionVariables({
      DATABASE_URL: address,
      AERALYTH_API_DATABASE_URL: chosen,
    });
    expect(variables).toMatchObject({
      PGUSER: "owner",
      api_role: "chosen",
      api_database_url: chosen,
    });
    expect(variables.api_role_verifier).toBeUndefined();
  });

  it("is left out where the address has no password", () => {
    expect(
      connectionVariables({ DATABASE_URL: "postgres://owner@/cloud" }),
    ).toEqual({ PGUSER: "owner", PGDATABASE: "cloud" });
  });

  it("explains a mistake without repeating the address", () => {
    const run = () =>
      execFileSync(
        process.execPath,
        [resolve(import.meta.dirname, "database-connection.mjs")],
        {
          env: {
            NODE_ENV: "production",
            DATABASE_URL:
              "postgres://u:secret@db.example.com/d?sslmode=disable",
          },
          stdio: "pipe",
          encoding: "utf8",
        },
      );
    expect(run).toThrow("must be encrypted");
    expect(run).not.toThrow("secret");
  });
});
