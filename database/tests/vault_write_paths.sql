\set ON_ERROR_STOP on
BEGIN;
INSERT INTO users (id, username, password_hash, role)
VALUES ('batch_owner', 'batch_owner', 'unused', 'user'),
       ('other_owner', 'other_owner', 'unused', 'user');
INSERT INTO files(id,owner_id,original_name,storage_name,size_bytes,entry_type)
VALUES ('batch_root','batch_owner','root','batch/root',0,'folder'),
       ('batch_peer','batch_owner','peer','batch/peer',0,'folder');

INSERT INTO vault_uploads(id,node_id,owner_id,parent_id,entry_type,generation_number,
  generation_id,object_key,ciphertext_length,chunk_count,upload_mode)
VALUES ('held','held_node','batch_owner','batch_root','file',1,gen_random_bytes(16),'held',23,1,'single'),
       ('free','free_node','batch_owner','batch_peer','file',1,gen_random_bytes(16),'free',23,1,'single');
INSERT INTO tree_operation_jobs(owner_id,root_id,action)
VALUES ('batch_owner','batch_root','trash') RETURNING id AS job \gset

DO $$
BEGIN
  BEGIN
    INSERT INTO vault_uploads(id,node_id,owner_id,parent_id,entry_type,generation_number,
      generation_id,object_key,ciphertext_length,chunk_count,upload_mode)
    VALUES ('other','other_node','other_owner',NULL,'file',1,gen_random_bytes(16),'other',23,1,'single'),
           ('blocked','blocked_node','batch_owner','batch_root','file',1,gen_random_bytes(16),'blocked',23,1,'single');
    RAISE EXCEPTION 'mixed-owner insert allowed a fenced parent';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL; END;
  IF EXISTS (SELECT FROM vault_uploads WHERE id = 'other') THEN
    RAISE EXCEPTION 'mixed-owner insert was not atomic';
  END IF;
  BEGIN
    UPDATE vault_uploads SET parent_id = 'batch_peer' WHERE id IN ('held','free');
    RAISE EXCEPTION 'update ignored the old parent';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL; END;
  BEGIN
    UPDATE vault_uploads SET parent_id = 'batch_root' WHERE id = 'free';
    RAISE EXCEPTION 'update ignored the new parent';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL; END;
  BEGIN
    UPDATE vault_uploads SET node_id = 'batch_root' WHERE id = 'free';
    RAISE EXCEPTION 'update ignored the fenced node';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL; END;
  UPDATE vault_uploads SET expires_at = now() + interval '1 hour' WHERE id = 'free';
  UPDATE vault_uploads SET expires_at = now() WHERE false;
END;
$$;
SELECT set_config('aeralyth.tree_job_id', :'job', true);
UPDATE vault_uploads SET expires_at = now() WHERE id = 'held';
ROLLBACK;
