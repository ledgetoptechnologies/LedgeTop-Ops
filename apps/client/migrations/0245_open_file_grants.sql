-- Single-file Client Workspace grants (Hub 2496ea83), step B2.
-- The Client Worker enforces file grants by exact object_path since step B1, so staff may now create them.
-- A file grant never carries project access terms: those extend project-history retention and drive expiry
-- notices, which stay folder-only.
DROP TRIGGER portal_v2_authenticated_delivery_grants_file_scope_closed;

CREATE TRIGGER portal_v2_authenticated_delivery_grants_file_without_terms
BEFORE INSERT ON portal_v2_authenticated_delivery_grants
WHEN NEW.object_path IS NOT NULL AND NEW.access_terms_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'file grants cannot carry access terms');
END;

CREATE TRIGGER portal_v2_authenticated_delivery_grants_file_terms_unchanged
BEFORE UPDATE OF access_terms_id ON portal_v2_authenticated_delivery_grants
WHEN NEW.object_path IS NOT NULL AND NEW.access_terms_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'file grants cannot carry access terms');
END;
