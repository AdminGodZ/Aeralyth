\set ON_ERROR_STOP on

-- The seed accounts that no longer have a raw password, with what it takes to
-- tell whether the seed password still opens them.
SELECT users.status,
       users.auth_version,
       users.username,
       users.password_hash,
       encode(
         CASE users.auth_version
           WHEN 1 THEN users.auth_kdf_salt
           ELSE COALESCE(users.password_salt, user_vaults.kdf_salt)
         END,
         'hex'
       )
FROM users
LEFT JOIN user_vaults ON user_vaults.user_id = users.id
WHERE users.id IN ('usr_aeralyth', 'usr_admingod')
  AND users.auth_version IN (1, 2)
ORDER BY users.id;
