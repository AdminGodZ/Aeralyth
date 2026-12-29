//! Finds a seed account that still has its published password after it moved to
//! a derived credential. SQL can compare a stored hash with the password itself,
//! but not with what a browser derives from it, so the migration script passes
//! those accounts through here.

use std::io::BufRead;

use argon2::{Algorithm, Argon2, Params, Version};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

/// The command of the server binary that runs this check.
pub const COMMAND: &str = "check-seed-passwords";

/// `admingod` was the seed account before it was renamed.
const SEED_PASSWORDS: [&str; 2] = ["aeralyth", "admingod"];
const CREDENTIAL_INFO: &[u8] = b"aeralyth/account-auth/v2";

/// One line for each account: status, version, name, hash and salt, separated
/// by tabs. False if an active account still has a seed password.
pub fn check(accounts: impl BufRead) -> Result<bool, String> {
    let mut acceptable = true;
    for line in accounts.lines() {
        let line = line.map_err(|error| error.to_string())?;
        let fields = line.split('\t').collect::<Vec<_>>();
        let [status, version, name, hash, salt] = fields[..] else {
            return Err("an account does not have five fields".to_owned());
        };
        let salt = decode_hex(salt).ok_or("a salt is not hexadecimal")?;
        if !has_seed_password(version, name, hash, &salt)? {
            continue;
        }
        if status == "active" {
            eprintln!(
                "production refuses to start while an account uses the local seed password: \
                 choose a new one for {name:?} where this database was used before"
            );
            acceptable = false;
        } else {
            eprintln!(
                "account {name:?} is {status} and still has the local seed password; \
                 create a new account instead of enabling this one"
            );
        }
    }
    Ok(acceptable)
}

fn has_seed_password(version: &str, name: &str, hash: &str, salt: &[u8]) -> Result<bool, String> {
    for password in SEED_PASSWORDS {
        let credential = match version {
            "1" => first_credential(name, password, salt)?,
            "2" => second_credential(password, salt)?,
            _ => return Err(format!("sign-in version {version:?} is unknown")),
        };
        let credential = URL_SAFE_NO_PAD.encode(credential);
        if bcrypt::verify(credential, hash).map_err(|error| error.to_string())? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The same as `deriveAuthCredential` in the browser.
fn first_credential(name: &str, password: &str, salt: &[u8]) -> Result<[u8; 32], String> {
    let name = name.trim().to_lowercase();
    argon2id(
        format!("aeralyth/account-auth/v1/{name}\0{password}").as_bytes(),
        salt,
        64,
    )
}

/// The same as `derivePasswordCredential` in the browser: HKDF-SHA256 over the
/// key that opens the vault. One block of output is all it takes.
fn second_credential(password: &str, salt: &[u8]) -> Result<[u8; 32], String> {
    let base = argon2id(password.as_bytes(), salt, 256)?;
    let key = keyed_hash(salt, &[&base]);
    Ok(keyed_hash(&key, &[CREDENTIAL_INFO, &[1]]))
}

fn argon2id(password: &[u8], salt: &[u8], mebibytes: u32) -> Result<[u8; 32], String> {
    let mut output = [0; 32];
    Params::new(mebibytes * 1024, 3, 1, Some(output.len()))
        .and_then(|params| {
            Argon2::new(Algorithm::Argon2id, Version::V0x13, params).hash_password_into(
                password,
                salt,
                &mut output,
            )
        })
        .map_err(|error| error.to_string())?;
    Ok(output)
}

fn keyed_hash(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts keys of any length");
    for part in parts {
        mac.update(part);
    }
    mac.finalize().into_bytes().into()
}

fn decode_hex(text: &str) -> Option<Vec<u8>> {
    let digits = text.bytes().all(|digit| digit.is_ascii_hexdigit());
    if !digits || !text.len().is_multiple_of(2) {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&text[index..index + 2], 16).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{URL_SAFE_NO_PAD, check, decode_hex, first_credential, second_credential};
    use base64::Engine as _;

    const SALT: [u8; 16] = [7; 16];
    // Calculated with the library the browser uses.
    const FIRST: &str = "F3PtJ9z1kPOt2Py0qMoSb9g_t1ZbZUsacCXk43NWJgE";
    const SECOND: &str = "3R2elu8imeywkdu0j8aO9cnW4pqUmtn0Qnz_iypQBXQ";
    const OLDER_SECOND: &str = "nVj64-ma4IDRHLp9bmcl_dgckPG_ewEZxcSkL0vUFvM";

    #[test]
    fn derives_what_a_browser_does() {
        let first = first_credential(" Aeralyth ", "aeralyth", &SALT).unwrap();
        assert_eq!(URL_SAFE_NO_PAD.encode(first), FIRST);
        let second = second_credential("aeralyth", &SALT).unwrap();
        assert_eq!(URL_SAFE_NO_PAD.encode(second), SECOND);
    }

    #[test]
    fn finds_the_seed_password_behind_a_derived_credential() {
        let account = |status: &str, version: i16, credential: &str| {
            let hash = bcrypt::hash(credential, 4).unwrap();
            format!(
                "{status}\t{version}\taeralyth\t{hash}\t{}\n",
                "07".repeat(16)
            )
        };
        let other = URL_SAFE_NO_PAD.encode([9_u8; 32]);
        assert!(check("".as_bytes()).unwrap());
        assert!(check(account("active", 1, &other).as_bytes()).unwrap());
        assert!(check(account("disabled", 1, FIRST).as_bytes()).unwrap());
        for (version, credential) in [(1, FIRST), (2, SECOND), (2, OLDER_SECOND)] {
            let accounts = account("active", 1, &other) + &account("active", version, credential);
            assert!(!check(accounts.as_bytes()).unwrap());
        }
    }

    #[test]
    fn refuses_what_it_cannot_read() {
        for accounts in [
            "active\t2\tname\thash\n",
            "active\t3\tname\thash\t00\n",
            "active\t2\tname\thash\t0\n",
            "active\t2\tname\thash\t\u{e4}\n",
        ] {
            assert!(check(accounts.as_bytes()).is_err(), "{accounts:?}");
        }
        assert_eq!(decode_hex("00fF"), Some(vec![0, 255]));
    }
}
