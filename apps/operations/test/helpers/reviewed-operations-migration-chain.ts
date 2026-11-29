import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Test artifact contracts are JavaScript modules without declarations.
// @ts-expect-error reviewed test-only JavaScript module
import { BOOTSTRAP_APPS, CLIENT_CURRENT_SOURCE_MIGRATION_CHAIN, OPERATIONS_LATEST_SOURCE_MIGRATION_CHAIN } from "../../../../scripts/staging-bootstrap.mjs";
// @ts-expect-error reviewed test-only JavaScript module
import { REQUIRED_STAGING_MIGRATIONS } from "../../../../scripts/staging-requirements.mjs";

const initialOperationsMigrations = Object.freeze([
  "0001_operations.sql",
  "0002_seed_acl.sql",
  "0003_airspace_retention.sql",
  "0004_project_alpha_authority.sql",
  "0005_project_alpha_ops_acl.sql",
  "0006_airspace_sync_fingerprints.sql",
  "0007_pa_projection_fingerprints.sql",
  "0008_project_units_task_assignments.sql",
  "0009_project_managers.sql",
  "0010_delivery_reliability.sql",
  "0011_r2_crud_jobs.sql",
  "0012_incoming_request_acl.sql",
  "0013_dropbox_import.sql",
]);

const initialClientMigrations = Object.freeze([
  "0001_initial.sql",
  "0002_seed_initial_staff.sql",
  "0003_delivery_platform.sql",
  "0004_stream_resumable.sql",
  "0005_share_lifecycle.sql",
  "0006_download_quota.sql",
  "0007_aliases_workflow_jobs.sql",
  "0008_trash_tombstones.sql",
  "0090_aliases_incoming_requests.sql",
  "0091_client_notifications.sql",
  "0092_preview_derivative_identity.sql",
  "0093_reusable_incoming_uploads.sql",
  "0094_cloud_transfers.sql",
  "0095_trash_object_manifests.sql",
]);

// Separately reviewed application successors are byte-validated, but never
// enter the frozen Operations199/Client149 inventories returned by this helper.
const operationsSuccessors = Object.freeze({
  "0248_client_onboarding_invite_mail_outbox.sql": "c9d2a0854844f217d778c64ee7ddeac4f2679c71b834fd8fa67262d33802d5b9",
  "0247_client_onboarding_destination_target_proofs.sql": "163ba3df5e2283e656a75c6ab2ffbff36dfdd963468b041619b59a7c3f6d7113",
  "0244_staff_operations_access_writer.sql": "e291acac31395ae7bd22c5b43ed44331ee9f989f074869a92dd26dd69547f815",
  "0243_staff_logs_device_eligibility.sql": "60dee9a1e92fc881d52f2f7d21b0307f6afe1571d07421c929c3e0defea179b5",
  "0242_native_staff_onboarding_approval_actor_authority.sql": "045db046a21b80e42aec764cb693615cca8737a2a0a4686676d60baf15664cee",
  "0240_flight_logs_permissions.sql": "7dae537a441d929cb8d33390dc88abe2ba766886a5b4d6bf2b0861575e41eb3a",
  "0241_staff_usernames.sql": "44a707432e16ea06c8ea161d4181582baa6fa2b916b654cae92165d5989e53c5",
  "0231_owner_google_ads_summary.sql": "d1c778d0e10a21b25663f89783ceb7ace664e4d70eb2b5e121375e6ef1f80481",
  "0230_app_release_pilot.sql": "824bdd58e12a2db1821131aadec48982ff324219cd15c257d7ccc897eaabe45b",
  "0229_owner_intel_source_feed.sql": "50e6dbd1899a2e601e8218feb4d7af4ca60717551c768b8d904f56cad4ac4c5d",
  "0227_owner_intel_reads.sql": "7e0d5efb1fdd99020b9f49292aa3fc06231c2ebabc99828c58a8959f8b06ece9",
  "0228_competitor_intel_ingest.sql": "8aec846b8a170ff36fcd6bd6036a3c725ced3e1c0e9b0677bdc9a9661e360b8d",
  "0225_native_staff_lifecycle_bridge.sql": "1363221a710d774fc9e4c7547f7199d2bdc6b41ca62c8078c98ac5334603c175",
  "0226_staff_login_bindings.sql": "c25b03f4499c6de80d586a583c0e59b8c39b264248645c59733304ebe751d0c5",
  "0222_employee_read_roots.sql": "1b91e7eebe6580df7a780a8b473e3325fde2d9a8a8dc37282bc40c6f32e8edda",
  "0223_employee_read_provisioning.sql": "d55a0d5e16f37f231e0938516a1ee7248b0e3b4190e8de5e6c68e1e9a3e1810a",
  "0224_windows_portal_publication_chain_index.sql": "4252667cceb62ca9bbbb3efd8804a7dc69f58dae1396240f0109fbac6abbcd15",
  "0221_portal_correspondence_lifecycle_write_guards.sql": "10aba7d094dbcf35276d95552f8d518fbfeed41ca8ce91f04818e1c863793e18",
  "0220_directory_profile_generation_recovery.sql": "87285f8df2703fc4d4ee09dba92f96008ecbefa74a3a6692ca18c65f359b37c2",
  "0219_staging_agent_read_authority.sql": "622f41e5e61b9389fa2d01ad40bd38a3483b75be5e9f36e17786f7f6f22f272d",
  "0218_client_onboarding_shared_company_approval.sql": "623a3303ed58f260866735a1d4c769c12f8ffeae5e7dc2d4ad6a774b7c88801b",
  "0217_client_onboarding_shared_company_plans.sql": "6178a51a9a7153ed3224569cdd98cd5080986f941009731bb5eb53b3bddfd934",
  "0213_client_onboarding_notification_attempts.sql": "6247935f8aab5f63998951a3945857b23967242586e153412bd75d0e33a02b6c",
  "0214_client_onboarding_portal_activation.sql": "120bc89960d04ead6fd772285775aa574a2b6071a982c03c91dfb8f0f37463a4",
  "0215_local_project_division_authority.sql": "62556fe4aa0af571d0c85eab197bea498ba73e76d6408a2a87f376d0c99f58c4",
  "0216_client_onboarding_existing_company.sql": "f60c4c9c8784fd2660c655cb691e2f7d96350e0caf25cc3d0b21d002f177049a",
  "0212_primary_portal_directory_correspondence.sql": "3ac44b2cda2182a1bff154da4e6909d7ace02ba7ac17f1cbc4fc734796935d6f",
  "0211_native_directory_create_observations.sql": "cb5ef5f3f0986e71f4a4f5ea7736306e1ef23ddf97e509d2a2566f1b52dbbca7",
  "0206_native_directory_existing_import.sql": "0af4b3a078eda8a701fdfc1e898e5dc539831537e0d2a461f6acee124ce6b7c2",
  "0207_shared_directory_profiles.sql": "cdd4947b8bf5ab672184ed3e4f8f3fb0b4afbd0edd0707e1772569f66f4f3d49",
  "0208_shared_profile_portal_authority.sql": "a00f580d85f8e857399a2520437836e3a1f09e7bddba1b4a6b27a6b66f3e9688",
  "0209_shared_profile_portal_native_writes.sql": "635ee4f206e95ca584097159b1bd9a8489ea77cb900aa5c1106832d42b7e0f8f",
  "0210_admin_finance_summary_permission.sql": "723c8c17880a9a8909422422b55275a8aadcf424ff7ba3bcc93f92c52917fe9d",
});

const clientSuccessors = Object.freeze({
  "0241_app_release_pilot.sql": "c93f3549f143bcb7cdfe64131b4ae7616df72c8fb9881562a082534b5f5f5048",
  "0240_viewer_direct_grant_receipt_immutability.sql": "01e72b268ce49b3b7d684a68be2809c972414033a8e60e543d1d8aa442427af2",
  "0239_native_project_assignment_proof_v3.sql": "40d2e31d4d8d4fbf60752aee8fd4ec8d65ece6d7a728d7215303372b48a4e40a",
  "0237_viewer_direct_client_grants.sql": "6c8527f21d7c8bc44a54c3fe66731a18e7e8b0a185a6f61c8a8af4fc02efc4cd",
  "0238_viewer_direct_session_intents.sql": "597a058166aadbe1fe00c10158fb70467956e97f4fb99cd0a047a4022d256d18",
  "0235_windows_portal_successor_candidates.sql": "50046477dda2efe378d4b01c7de9f4ff2383d1511cf56c4c7a9633b4e41c0841",
  "0236_windows_portal_successor_content_start_audit.sql": "fcbc6f9f802dee3e2bfe592f1476f485b24d7f5414ca86143ddd9a299e82ffcf",
  "0232_shared_profile_edit_authority.sql": "3c2b3ddbdb920739c8f4ab8f437808749f5f83581b098518c5efd41c2e0b0073",
  "0233_explicit_primary_workspace_folder_ownership.sql": "7d419b99aab73086c60571cd854d49b62351d5c43ad4347e5da1a1e2fb18878a",
  // Reviewed reenrollment receipts preserve revoked identity history and fence
  // secondary membership changes; this never expands the frozen Client149 prefix.
  "0234_pa_principal_reenrollment.sql": "40d6e811b19ade969ecfd68a6ea223e80cf67e8adadf818e7b1f885befa1a49b",
  // Exact application successor admission; it does not change the frozen Client149 inventory.
  "0242_client_ops_triage_inquiries.sql": "8f25db33d95c77425a52031d0e4255b133e2a2b91025d427c0d118ee305a4b66",
  // Model report choice on a direct client share: one nullable column and the same immutability trigger.
  "0243_viewer_direct_grant_model_report.sql": "203c4ac7d82b121662d4435a8dcf1396a5df9fd671b7042bee99833bbc3dea40",
  // Single-file grant scope: one nullable checked column, two guard triggers and a folder-only view.
  "0244_file_grant_scope.sql": "43ac849ffea16b29dfe264c5b7e9b040769896d4985f02264583894e96f8b51c",
  // Opens single-file grants: drops 0244's closed insert trigger, adds two no-access-terms guard triggers.
  "0245_open_file_grants.sql": "7da2cfbd0f80515aa36d3a636eaa0fbe76c0674248f532c86807017a5ac41ade",
});

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Returns only the exact reviewed release migration inventory. Unknown physical
 * SQL files are not silently admitted to a full-chain test. Both the ordered
 * names and every source byte must match the immutable bootstrap contract.
 */
function reviewedMigrationNames(directory: URL, application: "delivery" | "operations",
  initial: readonly string[], rejectExtras: boolean): readonly string[] {
  const contract = BOOTSTRAP_APPS[application] as {
    migrationCount: number;
    migrationNamesSha256: string;
    migrationContentsSha256: string;
  };
  const required = REQUIRED_STAGING_MIGRATIONS[application] as readonly string[];
  const names = [...initial, ...required.slice(0, contract.migrationCount - initial.length)] as string[];
  // Current source suffixes are reviewed independently; they must not become
  // part of the immutable bootstrap/release prefix returned by this helper.
  const currentSource = application === "operations"
    ? OPERATIONS_LATEST_SOURCE_MIGRATION_CHAIN : CLIENT_CURRENT_SOURCE_MIGRATION_CHAIN;
  const currentNames = [...new Set([...names, ...Object.keys(currentSource.appendedMigrations)])].sort();
  if (names.length !== contract.migrationCount || new Set(names).size !== names.length
    || sha256(names.join("\n")) !== contract.migrationNamesSha256) {
    throw new Error(`reviewed-${application}-migration-name-contract-mismatch`);
  }
  if (rejectExtras) {
    const directoryStat = lstatSync(fileURLToPath(directory));
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error(`reviewed-${application}-migration-directory-invalid`);
    const physical = readdirSync(fileURLToPath(directory), { withFileTypes: true })
      .filter(entry => /\.sql$/i.test(entry.name));
    const physicalNames = physical.map(entry => entry.name).sort();
    const successors = application === "operations" ? operationsSuccessors : clientSuccessors;
    const expectedNames = [...currentNames, ...Object.keys(successors)].sort();
    if (physical.some(entry => !/^\d{4}_.+\.sql$/.test(entry.name) || !entry.isFile() || entry.isSymbolicLink())
      || JSON.stringify(physicalNames) !== JSON.stringify(expectedNames)) {
      throw new Error(`reviewed-${application}-migration-physical-inventory-mismatch`);
    }
    const reviewedPrefix = physicalNames.slice(0, currentSource.count);
    if (reviewedPrefix.length !== currentSource.count
      || reviewedPrefix.at(-1) !== currentSource.finalMigration
      || sha256(reviewedPrefix.join("\n")) !== currentSource.namesSha256) {
      throw new Error(`reviewed-${application}-current-source-name-contract-mismatch`);
    }
  }
  const contents = names.map(name => {
    const url = new URL(name, directory), path = fileURLToPath(url);
    let stat;
    try { stat = lstatSync(path); }
    catch { throw new Error(`reviewed-${application}-migration-file-invalid:${name}`); }
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`reviewed-${application}-migration-file-invalid:${name}`);
    return `${name}\0${sha256(readFileSync(path))}`;
  });
  if (sha256(contents.join("\n")) !== contract.migrationContentsSha256) {
    throw new Error(`reviewed-${application}-migration-content-contract-mismatch`);
  }
  if (rejectExtras) {
    const currentContents = currentNames.map(name => {
      const path = fileURLToPath(new URL(name, directory));
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`reviewed-${application}-migration-file-invalid:${name}`);
      return `${name}\0${sha256(readFileSync(path))}`;
    });
    if (sha256(currentContents.join("\n")) !== currentSource.contentsSha256) {
      throw new Error(`reviewed-${application}-current-source-content-contract-mismatch`);
    }
    const successors = application === "operations" ? operationsSuccessors : clientSuccessors;
    for (const [name, expectedHash] of Object.entries(successors)) {
      // Canonical Git SQL is LF; accept the same bytes in a CRLF checkout.
      const normalized = readFileSync(fileURLToPath(new URL(name, directory)), "utf8").replace(/\r\n/g, "\n");
      if (sha256(normalized) !== expectedHash) throw new Error(`reviewed-${application}-successor-content-contract-mismatch`);
    }
  }
  return names;
}

export function reviewedOperationsMigrationNames(directory: URL, { rejectExtras = true }: Readonly<{ rejectExtras?: boolean }> = {}): readonly string[] {
  return reviewedMigrationNames(directory, "operations", initialOperationsMigrations, rejectExtras);
}

export function reviewedClientMigrationNames(directory: URL): readonly string[] {
  return reviewedMigrationNames(directory, "delivery", initialClientMigrations, true);
}
