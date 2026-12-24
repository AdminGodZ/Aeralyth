//! What proves an account's password, and what is stored for a new one.
//!
//! Browsers derive a credential from the password and send only that. With
//! version 1 it comes from a calculation of its own over the name and the
//! password. With version 2 it comes from the one that also opens the vault:
//! each guess then costs as much as one at the vault, and the name has no part
//! in it. Accounts of version 0 are from before that and still have the raw
//! password.

use actix_web::{Result, error};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};

/// The version accounts of version 1 move to when somebody signs in to them.
pub const SIGN_IN_VERSION: i16 = 1;

const CREDENTIAL_BYTES: usize = 32;
const SALT_BYTES: usize = 16;

/// Proof of one password, for each version an account may have. While both are
/// in use nobody is told which one an account has, so browsers send both.
#[derive(Clone, Default)]
pub struct PasswordProof {
    raw_password: Option<String>,
    first: Option<String>,
    second: Option<String>,
}

impl PasswordProof {
    pub fn new(
        raw_password: Option<String>,
        first: Option<String>,
        second: Option<String>,
    ) -> Result<Self> {
        for credential in [&first, &second].into_iter().flatten() {
            decode_fixed::<CREDENTIAL_BYTES>(credential, "authentication credential")?;
        }
        Ok(Self {
            raw_password: raw_password.filter(|password| !password.is_empty()),
            first,
            second,
        })
    }

    pub fn raw(password: &str) -> Self {
        Self {
            raw_password: Some(password.to_owned()).filter(|password| !password.is_empty()),
            ..Self::default()
        }
    }

    /// What an account with this version is signed in to with.
    pub fn for_version(&self, version: i16) -> Option<&str> {
        match version {
            0 => self.raw_password.as_deref(),
            1 => self.first.as_deref(),
            2 => self.second.as_deref(),
            _ => None,
        }
    }

    /// Any derived credential, to spend the time of a check on.
    pub fn any_credential(&self) -> Option<&str> {
        self.first.as_deref().or(self.second.as_deref())
    }

    pub fn is_empty(&self) -> bool {
        self.raw_password.is_none() && self.any_credential().is_none()
    }

    /// Whether this comes from a program that knows only the first version. An
    /// account may be past that, so a refusal then says how to go on.
    pub fn knows_only_the_first_version(&self) -> bool {
        self.first.is_some() && self.second.is_none()
    }
}

/// What a browser made of a new password.
#[derive(Clone)]
pub struct NewCredential {
    pub credential: String,
    /// 1 or 2.
    pub version: i16,
    salt: [u8; SALT_BYTES],
}

impl NewCredential {
    /// Without a version this comes from a page that knows only the first one.
    pub fn new(credential: String, salt: &str, version: Option<i16>) -> Result<Self> {
        decode_fixed::<CREDENTIAL_BYTES>(&credential, "authentication credential")?;
        let version = version.unwrap_or(1);
        if !matches!(version, 1 | 2) {
            return Err(error::ErrorBadRequest("authentication version is unknown"));
        }
        Ok(Self {
            salt: decode_fixed(salt, "authentication salt")?,
            credential,
            version,
        })
    }

    /// The value for `users.auth_kdf_salt`, which only the first version uses.
    pub fn first_salt(&self) -> Option<&[u8]> {
        (self.version == 1).then_some(self.salt.as_slice())
    }

    /// The value for `users.password_salt`, which only the second one uses.
    pub fn second_salt(&self) -> Option<&[u8]> {
        (self.version == 2).then_some(self.salt.as_slice())
    }
}

fn decode_fixed<const N: usize>(value: &str, label: &str) -> Result<[u8; N]> {
    let decoded = URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| error::ErrorBadRequest(format!("{label} is invalid")))?;
    decoded
        .try_into()
        .map_err(|_| error::ErrorBadRequest(format!("{label} has an invalid length")))
}

#[cfg(test)]
mod tests {
    use super::{NewCredential, PasswordProof};
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};

    fn encoded<const N: usize>(seed: u8) -> String {
        URL_SAFE_NO_PAD.encode([seed; N])
    }

    #[test]
    fn a_proof_answers_for_each_version_with_what_belongs_to_it() {
        let (first, second) = (encoded::<32>(1), encoded::<32>(2));
        let proof = PasswordProof::new(
            Some("the password".to_owned()),
            Some(first.clone()),
            Some(second.clone()),
        )
        .unwrap();
        assert_eq!(proof.for_version(0), Some("the password"));
        assert_eq!(proof.for_version(1), Some(first.as_str()));
        assert_eq!(proof.for_version(2), Some(second.as_str()));
        assert_eq!(proof.for_version(3), None);
        assert!(!proof.is_empty() && !proof.knows_only_the_first_version());

        let older = PasswordProof::new(None, Some(first), None).unwrap();
        assert_eq!((older.for_version(0), older.for_version(2)), (None, None));
        assert!(older.knows_only_the_first_version());
        let newer = PasswordProof::new(None, None, Some(second.clone())).unwrap();
        assert_eq!(newer.any_credential(), Some(second.as_str()));
        assert!(!newer.knows_only_the_first_version());
        assert!(PasswordProof::raw("").is_empty());
        assert!(
            PasswordProof::new(Some(String::new()), None, None)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn only_whole_credentials_are_taken() {
        for malformed in ["", "not a credential", &encoded::<31>(1), &encoded::<33>(1)] {
            let malformed = Some(malformed.to_owned());
            assert!(PasswordProof::new(None, malformed.clone(), None).is_err());
            assert!(PasswordProof::new(None, None, malformed).is_err());
        }
    }

    #[test]
    fn a_new_credential_has_the_salt_of_its_version_alone() {
        let new = |version| {
            NewCredential::new(encoded::<32>(1), &encoded::<16>(2), version).map(|new| {
                (
                    new.version,
                    new.first_salt().is_some(),
                    new.second_salt().is_some(),
                )
            })
        };
        assert_eq!(new(None).unwrap(), (1, true, false));
        assert_eq!(new(Some(1)).unwrap(), (1, true, false));
        assert_eq!(new(Some(2)).unwrap(), (2, false, true));
        assert!(new(Some(0)).is_err() && new(Some(3)).is_err());
        assert!(NewCredential::new(encoded::<31>(1), &encoded::<16>(2), None).is_err());
        assert!(NewCredential::new(encoded::<32>(1), &encoded::<15>(2), None).is_err());
    }
}
