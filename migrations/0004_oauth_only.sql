-- Password login and invite codes removed: sign-in is GitHub / Google only and
-- registration is open (doc/DEVELOPMENT.md, D1 tables).
--
-- Migrations are applied BEFORE the new Worker version is deployed, so this one must not
-- break the code that is still serving for those few minutes. That code still reads
-- `invites` (admin account page, sign-up) and `login_throttle` (password login), and its
-- INSERT INTO identities names the password columns. So nothing is dropped here: the
-- tables and columns stay (unused by the new code) and only their data is removed. A later
-- migration can drop them once no deployed version uses them.

-- Password identities: a user whose only login was a password can no longer sign in
-- (accepted; such an account can be deleted by the operator).
DELETE FROM identities WHERE provider = 'password';
UPDATE identities SET password_hash = NULL, salt = NULL, iterations = NULL
  WHERE password_hash IS NOT NULL OR salt IS NOT NULL OR iterations IS NOT NULL;

-- Web sessions that were established with a password end now.
DELETE FROM web_sessions WHERE method = 'password';

-- No more invite codes or password-login throttling.
DELETE FROM invites;
DELETE FROM login_throttle;
