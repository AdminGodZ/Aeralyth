\set ON_ERROR_STOP on

-- A disabled account that still has the seed password would open to anyone as
-- soon as it is enabled again. It cannot sign in now, so its password becomes
-- one that nobody knows instead of stopping the deployment.
DO $inactive_seed_accounts$
DECLARE
  account RECORD;
BEGIN
  FOR account IN
    UPDATE users
    SET password_hash = crypt(encode(gen_random_bytes(32), 'hex'), gen_salt('bf')),
        updated_at = now()
    WHERE status <> 'active'
      AND CASE WHEN password_hash LIKE '$2%' THEN
        password_hash = crypt('aeralyth', password_hash)
        OR password_hash = crypt('admingod', password_hash)
      ELSE FALSE END
    RETURNING username, status
  LOOP
    RAISE WARNING 'account % is % and still had the local seed password; it now has a random one, so create a new account instead of enabling this one', account.username, account.status;
  END LOOP;
END
$inactive_seed_accounts$;
