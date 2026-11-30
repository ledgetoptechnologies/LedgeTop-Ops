import { localDivisionJoin } from "./local-project-division";
import { Hono, type Context } from "hono";
import { dispatchCompetitorIntelIngest } from "./competitor-intel-ingest-routes";
import { registerOperationsAppReleaseRoutes } from "./app-release-routes";
import { dispatchIntelIngest } from "./intel-ingest-routes";
import { reservePrimaryFolderMutation,attemptPrimaryFolderMutation,completePrimaryFolderMutation,reconcilePrimaryFolderMutation,readPrimaryFolderMutationReview,retryPrimaryDivisionMutation,type DivisionMutationWitness } from './primary-folder-authority-mutations';
import { backfillIncomingRcloneOutbox, drainIncomingRcloneOutbox } from "./incoming-rclone-outbox";
import { reconcileIncomingRcloneDispatched } from "./incoming-rclone-reconcile";
import { runIncomingRcloneRetention } from "./incoming-rclone-retention";
import { HTTPException } from "hono/http-exception";
import { notificationMigrationMaintenanceActive, notificationMigrationMaintenanceResponse } from "@ltds/shared";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import {
  buildServiceRequestNotificationSnapshot,
  isMovedSourceMarker,
  PRIMARY_ALPHA_SOURCE_ID,
  type Permission,
  type ServiceRequestNotificationLifecycle,
  type ServiceRequestNotificationSnapshot,
} from "@ltds/shared";
import { authenticateStaff } from "./auth";
import { registerNativeStaffCohortReviewRoute, registerStaffLoginClaimRoute, registerStaffLoginOwnerRoutes } from "./staff-login-link-routes";
import { ownerIntelCapability, registerOwnerIntelRoutes } from "./owner-intel";
import { OPERATIONS_NATIVE_STAFF_LIFECYCLE_BASE, handleOperationsNativeStaffLifecycleHttp } from "./operations-native-staff-lifecycle-http";
import { handleAgentRead } from "./agent-read-routes";
import { handleLogsDirectory, LOGS_DIRECTORY_PREFIX } from "./logs-directory-routes";
import { staffSessionStatus } from "./session-status";
import {
  airspaceView,
  markAirspaceStaleAndPurge,
  rebuildOperationAirspaceMatches,
  refreshSua,
  refreshTfrs,
} from "./airspace";
import {
  hasLocalGlobalAllow,
  isAdministrator,
  permissionKeys,
  requirePermission,
  sqlScope,
} from "./acl";
import {
  consumeFileEvents,
  reconcileFileIndex,
  refreshStreamStatuses,
  type R2Notification,
} from "./file-events";
import { consumeThumbnailDeadLetters, consumeThumbnailJobs, drainThumbnailCleanup, getThumbnailForAuthorizedSource, reconcileManagedThumbnailOrphans, reconcileThumbnailRegistrations, recoverExpiredThumbnailLeases, recoverTransientThumbnailFailures, republishPendingThumbnailFallbacks, thumbnailSourceEligible, type ThumbnailJobMessage } from "./image-thumbnails";
import { processThumbnailBackfills } from "./thumbnail-backfill";
import { processLegacyVideoThumbnailRecovery } from "./video-thumbnail-recovery";
import { enqueueImageLocationBackfill } from "./image-locations";
import { listDeliveryFolderLocations, resolveDeliveryLocationAsset } from "./delivery-locations";
import { dispatchThumbnailIngestRequest } from "./thumbnail-ingest-api";
import { dispatchThumbnailRendererApi } from "./thumbnail-renderer-api";
import {
  authorizeItem,
  authorizeSharePrefix,
  createDeliveryShare,
  decodeRef,
  deliveryBrowseRevision,
  encodeRef,
  getActiveDeliveryShare,
  listDeliveryFolder,
  listDeliveryFolderMedia,
  searchDeliveryItems,
  listDeliveryShares,
  mediaKind,
  revokeDeliveryShare,
  thumbnailQueueSummary,
  normalizePrefix,
} from "./delivery";
import { searchShareRecipients, shareDirectoryRecipientsEnabled } from "./share-recipients";
import { syncProjectAlpha } from "./project-alpha";
import {
  NATIVE_DIRECTORY_OUTBOX_CRON,
  NATIVE_DIRECTORY_RECONCILIATION_CRON,
  PROJECT_ALPHA_API_V2_MONITOR_CRON,
} from "./scheduled-crons";
import { runProjectAlphaSnapshotRecovery } from "./project-alpha-snapshot-recovery";
import { registerProjectAlphaConnectorAdminRoutes, portalAuthorityErrorResponse } from "./project-alpha-connector-admin";
import { registerPortalDirectoryCorrespondenceRoutes } from './portal-directory-correspondence-routes';
import { registerProjectAlphaProjectV2AcceptanceRoutes } from "./project-alpha-project-v2-acceptance-routes";
import { registerProjectAlphaPrivateAdminRoutes } from "./project-alpha-private-admin-routes";
import { registerProjectAlphaApiV2ReadAcceptanceRoutes } from "./project-alpha-api-v2-read-acceptance-routes";
import { registerProjectAlphaApiV2SyncRoutes } from "./project-alpha-api-v2-sync-routes";
import { registerProjectAlphaDirectoryReadAdoptionRoutes } from "./project-alpha-directory-read-adoption-routes";
import { registerStagingDirectoryOwnerViewGrantRoute } from "./staging-directory-owner-view-grant";
import { registerStagingDirectoryDestinationReadbackRoute } from "./staging-directory-destination-readback";
import { registerStagingDirectoryScalarSuccessorHeadRoute } from "./staging-directory-scalar-successor-head";
import { PROJECT_ALPHA_DIRECTORY_V2_BOOTSTRAP_ACCEPTANCE_ROUTE, projectAlphaDirectoryV2BootstrapAcceptanceEnabled, registerProjectAlphaDirectoryV2BootstrapAcceptanceRoutes } from "./project-alpha-directory-v2-bootstrap-acceptance-routes";
import { PortalSourceAuthorityError } from "../../../client/src/worker/project-alpha-portal-authority";
import { ensureDeploymentConfiguredProjectAlphaConnectors, ProjectAlphaConnectorError } from "./project-alpha-connectors";
import { ClientHubSourcesChangedError } from "./client-hub-directory";
import { buildConnectionSummaries, projectAlphaHealthIsStale, projectAlphaQuoteFreshness } from "./integration-health";
import { runProjectAlphaApiV2MonitorCycle } from "./project-alpha-api-v2-monitor-cycle";
import { selectProjectAlphaApiV2MonitorSchedulerRevision } from "./project-alpha-api-v2-monitor-scheduler-selection";
import { drainNativeDirectoryOutboxes } from "./native-directory-outbox-scheduler";
import { runNativeDirectoryReconciliationScheduler } from "./native-directory-reconciliation-scheduler";
import { handleProjectAlphaApiV2MonitorControlHttp,
  projectAlphaApiV2MonitorControlHttpRequest } from "./project-alpha-api-v2-monitor-control-http";
import { handleClientOnboardingStaffHttp } from "./client-onboarding-staff-http";
import { handleWorkspaceBindingAdminHttp } from "./client-portal-workspace-binding-admin-http";
import { handleAuthorityV3OwnerHttp } from "./client-portal-authority-v3-owner-http";
import { handleRecipientEnrollmentOwnerHttp } from "./client-portal-recipient-enrollment-owner-http";
import { handleOperationsNativeRecipientOwnerHttp } from "./operations-portal-native-recipient-owner-http";
import { handleOperationsNativeDirectoryLifecycleOwnerHttp,
  OPERATIONS_NATIVE_DIRECTORY_LIFECYCLE_OWNER_BASE } from "./operations-portal-native-directory-lifecycle-owner-http";
import { handleReviewedImportEnrollmentHttp, REVIEWED_IMPORT_ENROLLMENT_BASE } from "./reviewed-import-enrollment-http";
import { readReviewedImportEnrollmentReview, resolveReviewedImportEnrollmentDestinations } from "./reviewed-import-enrollment-destinations";
import { dispatchViewerWorkspaceRenewal } from "./viewer-workspace-renewal";
import { consumeNativeStaffOnboardingRateLimit } from "./native-staff-onboarding-rate-limit";
import {
  auditStatement,
  csrfToken,
  requireMutationSecurity,
} from "./request-security";
import type { Env, StaffPrincipal } from "./types";
import {
  employeePermissions,
  paCalendarFilter,
  paProjectFilter,
  paResourceFilter,
} from "./visibility";
import { deleteAlias, resolveAliasKey, upsertAlias } from "./aliases";
import { executeSourceDelete, previewSourceDelete } from "./source-delete";
import { runRetention } from "./retention";
import {
  listTrash,
  purgeTrash,
  r2PurgeEnabled,
  restoreTombstone,
} from "./trash";
import {
  cleanupBrowserUploadSessions,
  expireBrowserUploadSessions,
  processR2OperationJobs,
  purgeReplacementRecovery,
  registerR2CrudRoutes,
} from "./r2-crud";
import { requiresAdministratorForMutation } from "./r2-crud-validation";
import { anyGlobalAdministratorRoleSql, legacyStaffActorSql, legacyStaffAnotherAdministratorSql, legacyStaffPreCutoverSql, legacyStaffReactivationAllowedSql, nativeLifecycleSql, nativeReservedEmailSql } from "./legacy-staff-sql";
import { cleanupProjectMemoryAttachmentUploads } from "./project-memory-attachments";
import { listAdminAuditEvents } from "./admin-audit";
import { registerClientFeedbackRoutes, staffFeedbackEntryEnabled } from "./client-feedback";
import { processClientFeedbackNotifications } from "./client-feedback-notifications";
import { CLIENT_ONBOARDING_NOTIFICATION_CRON, processClientOnboardingNotifications } from "./client-onboarding-notifications";
import { CLIENT_ONBOARDING_PORTAL_ACTIVATION_CRON, processClientOnboardingPortalActivation } from "./client-onboarding-portal-activation";
import { processProjectAccessExpiryNotifications } from "./project-access-expiry-notifications";
import { maintainAuthenticatedDeliveryChanges } from "./delivery-change-maintenance";
import {
  enqueueExpiringNotifications,
  processClientOpsTriageInquiryNotifications,
  processClientPortalRequestNotifications,
  processDeliveryNotifications,
  processProjectAlphaDeliveryPortalNotifications,
} from "./notifications";
import {
  createIncomingStaffRouter,
  dispatchIncomingPublicRequest,
} from "./incoming";
import { processIncomingUploadNotifications } from "./incoming-upload-notifications";
import { incomingUploadsCapability } from "./incoming-policy";
import { servePdfSourceFile, serveSourceFile } from "./source-file";
import { directDeliveryUploadsCapability } from "./direct-upload-policy";
import { isFrameableOperationsPdfRequest } from "./frame-policy";
import { legacyViewerControllerCompatibilityAllowed, requestHostAllowed } from "./host-admission";
import { canonicalOperationsNavigationRedirect, isLegacyOperationsDropboxCallback } from "./canonical-navigation";
import {
  dropboxImportCapability,
  registerDropboxImportRoutes,
} from "./dropbox-import-routes";
import { cleanupDropboxImports } from "./dropbox-import";
import {
  effectiveStaffAccessControls,
  STAFF_ACCESS_CONTROLS,
  staffAccessControlEffect,
  type StaffAccessControl,
} from "./staff-access-controls";
import {
  createClientFolderGrant,
  findClientFolderGrantTargets,
  processClientFolderChangeNotifications,
  processClientFolderGrantNotifications,
  revokeClientFolderGrant,
} from "./client-folder-grants";
import {
  excludesNativeRequestStorageAccount,
  listLegacyClientAccountsForAdministration,
} from "./legacy-client-account-scope";
import { registerJobBriefRoutes } from "./job-brief";
import { registerSopRoutes } from "./sop";
import { registerClientRequestAttachmentRoutes } from "./client-request-attachments";
import {
  clientRequestServiceReview,
  type ClientRequestServiceReviewRow,
} from "./client-request-service-review";
import { registerProjectAlphaDraftQuoteRoutes } from "./project-alpha-draft-quote";
import { provePrimaryBusinessReferences } from "./project-alpha-primary-references";
import { registerTeamAssignedWorkRoutes } from "./team-assigned-work";
import { registerClientHubRoutes } from "./client-hub";
import { registerOpsServiceManagementRoutes } from "./ops-service-management-routes";
import { NATIVE_DIRECTORY_PROFILE_ROUTE, nativeDirectoryProfileWritesEnabled, registerNativeDirectoryProfileRoutes } from "./native-directory-profile-routes";
import { registerAdminFinanceSummaryRoutes } from './admin-finance-summary-routes';
import { registerFlightLogsRoutes } from "./flight-logs-routes";
import { registerLogsDeviceEligibilityRoutes } from "./logs-device-eligibility-http";
import { registerStaffOperationsAccessRoutes } from "./staff-operations-access-http";
import { readFinanceSummaryAuthority } from './admin-finance-summary-authority';
import { registerNativeDirectorySharedProfileRoutes } from "./native-directory-shared-profile-routes";
import { registerNativeDirectoryExistingImportRoutes } from "./native-directory-existing-import-routes";
import { DIRECTORY_BINDING_REFRESH_ROUTE, DIRECTORY_BINDING_REFRESH_PROTECTED_OWNER, directoryBindingRefreshEnabled,
  directoryBindingRefreshRecoveryEnabled } from './native-directory-binding-refresh';
import { registerNativeDirectoryBindingRefreshRoutes } from './native-directory-binding-refresh-routes';
import { directoryRelationshipRecoveryEnabled, isDirectoryRelationshipRecoveryPath,
  registerDirectoryRelationshipGenerationRecoveryRoutes } from "./project-alpha-directory-relationship-generation-recovery-routes";
import { NATIVE_DIRECTORY_STAGING_EMPTY_ENROLLMENT_FIXTURE_ROUTE, nativeDirectoryStagingEmptyEnrollmentFixtureEnabled, registerNativeDirectoryStagingEmptyEnrollmentFixtureRoutes } from "./native-directory-staging-empty-enrollment-fixture-routes";
import { registerBusinessPartyRoutes } from "./business-party-routes";
import { registerNotificationCenterRoutes } from "./notification-center";
import { registerStaffInboxRequestRoutes } from "./staff-inbox-requests";
import { registerNativeDeliveryBindingRoutes } from "./native-delivery-binding-routes";
import { searchClientShareRecipients } from "./client-share-recipients";
import { searchNativeShareProjects } from "./native-delivery-bindings";
import { dispatchOperationsPortalNativeOwnerRequest } from "./operations-portal-native-owner-routes";
import { dispatchOperationsUiReleaseRequest } from "./ui-release-routes";
import { registerInvitationReviewRoutes } from "./invitation-review-routes";
import { reconcileClientHubIndex } from "./client-hub-index";
import {
  decorateWorkContextsWithSops,
  registerWorkContextSopRoutes,
} from "./work-context-sops";
import {
  createDelegatedShareDelegation,
  createDelegatedShareTarget,
  delegatedShareProvisioningEnabled,
  delegatedShareFolderContext,
  listDelegatedShareProvisioning,
  revokeDelegatedShareProvisioningEntity,
  transferDelegatedShareDelegation,
} from "./client-delegated-share-provisioning";
import {
  clientWorkspaceManagerRecoveryEnabled,
  listClientWorkspaceManagerRecovery,
  transferClientWorkspaceManager,
} from "./client-workspace-manager-recovery";
import {
  activateClientAccountRoot,
  listClientAccountRootActivation,
} from "./client-account-root-activation";
import { reconcileClientPortalWorkspaces } from "./client-portal-workspace-reconciliation";
import { requestAreaKml, requestAreaKmlFilename } from "./request-area-kml";
import {
  createPortalIdentityDenial,
  listPortalIdentityDenials,
  portalDenyPolicyManagementEnabled,
  revokePortalIdentityDenial,
  searchPortalDenyIdentities,
  searchPortalDenyScopes,
} from "./client-portal-deny-policies";
import {
  createEligibilityBlock,
  retryClientPortalInvitation,
  revokeEligibilityBlock,
} from "./client-identity-eligibility";
import { isPortalIdentityCollection, listPortalIdentityCollection, listPortalIdentityPage, portalIdentityQuery } from "./client-portal-identity-read";
import {
  createAuthenticatedDeliveryGrant,
  previewAuthenticatedDeliveryGrant,
  resolveFileGrantTarget,
  type AuthenticatedDeliveryGrantInput,
  listAuthenticatedDeliveryGrants,
  restoreAuthenticatedDeliveryGrant,
  revokeAuthenticatedDeliveryGrant,
  searchAuthenticatedDeliveryGrantAudiences,
  type AuthenticatedGrantAudienceType,
} from "./authenticated-delivery-grants";
import { authenticatedDeliveryPilotReadiness } from "./authenticated-delivery-pilot-readiness";
import { portalWorkflowReadiness } from "./portal-workflow-readiness";
import { deliveryChangeRecoveryStatus } from "./delivery-change-recovery-status";
import { projectAlphaAccessTokenExpiryDiagnostic } from "./project-alpha-access-token-expiry";
import {
  compareAndSwapProjectFolderAssociation,
  createPrimaryWorkspaceBinding,
  primaryWorkspaceBindingInputSchema,
  primaryWorkspaceBindingRevokeSchema,
  revokePrimaryWorkspaceBinding,
  searchPrimaryWorkspaceBindingTargets,
  suspendPrimaryWorkspaceBindingsForFolderReassignment,
} from "./primary-delivery-workspace-bindings";
import { projectAccessTermsInputSchema } from '../../../client/src/worker/client-portal/project-access-terms';
import {
  parseStoredWorkArea,
  summarizeWorkAreaChange,
  validateStaffRequestArea,
  validateStaffRequestPois,
} from "./request-area-revision";
import {
  drainViewerSessionRevocations,
  pruneViewerSessionIssuanceReceipts,
  registerViewerIntegrationRoutes,
  viewerIntegrationEnabled,
} from "./viewer-integration";
import { registerDirectViewerClientRoutes } from "./viewer-direct-client-routes";
import { drainDirectViewerClientGrantRevocations } from "./viewer-direct-client-grants";
import { processDirectViewerShareNotices } from "./viewer-direct-client-share-notifications";
import { pruneDirectViewerSessionIntents } from "./viewer-direct-client-session-issuer";
import {
  registerViewerProcessingRoutes,
  processViewerProcessingNotifications,
  pruneViewerEventNonces,
  pruneViewerMachineRateLimits,
  viewerMachineEventRequest,
  viewerMachineHostRequest,
  viewerProcessingEnabled,
} from "./viewer-processing";
import { pruneClientViewerShareReceipts } from "./viewer-session-issuer";
import { defaultViewerUnits, resolveViewerUnits } from "./viewer-units";
import {
  handleProjectAlphaDeliveryIntent,
  handleProjectAlphaDeliveryIntentRevoke,
  handleProjectAlphaDeliveryPreflight,
  pruneProjectAlphaDeliveryIntentRateLimits,
  projectAlphaDeliveryMachineHostRequest,
  projectAlphaDeliveryMachineRequest,
} from "./project-alpha-delivery-intents";

type Variables = { principal: StaffPrincipal; administrator: boolean };
const app = new Hono<{ Bindings: Env; Variables: Variables }>();

type RequestNotificationDb = {
  prepare(query: string): D1PreparedStatement;
};
type ClientRequestReadDb = RequestNotificationDb;

function missingD1SchemaObject(error: unknown, objectName?: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (!/no such (?:table|column):/i.test(message)) return false;
  return !objectName || message.toLocaleLowerCase().includes(objectName.toLocaleLowerCase());
}

async function optionalClientRequestRows<T>(
  database: ClientRequestReadDb,
  tableName: string,
  sql: string,
  ...values: unknown[]
): Promise<T[]> {
  try {
    return (await database.prepare(sql).bind(...values).all<T>()).results;
  } catch (error) {
    if (!missingD1SchemaObject(error, tableName)) throw error;
    return [];
  }
}

async function requestNotificationSnapshot(
  db: RequestNotificationDb,
  requestId: string,
  lifecycle: ServiceRequestNotificationLifecycle,
  action: ServiceRequestNotificationSnapshot["action"],
): Promise<ServiceRequestNotificationSnapshot> {
  const row = await db
    .prepare(
      `SELECT r.title,r.project_id,r.service_category,r.location_text,r.latitude,r.longitude,p.project_name
       FROM client_service_requests r
       LEFT JOIN projects p ON p.id=r.project_id
       WHERE r.id=?`,
    )
    .bind(requestId)
    .first<{
      title: string;
      project_id: string | null;
      service_category: string | null;
      location_text: string | null;
      latitude: number | null;
      longitude: number | null;
      project_name: string | null;
    }>();
  if (!row) throw new HTTPException(404, { message: "Client request not found" });
  return buildServiceRequestNotificationSnapshot({
    title: row.title,
    projectId: row.project_id,
    projectName: row.project_name,
    serviceCategory: row.service_category,
    locationLabel: row.location_text,
    latitude: row.latitude,
    longitude: row.longitude,
    lifecycle,
    action,
  });
}

const PROJECT_ALPHA_PROJECTION_API_ROOTS = Object.freeze([
  "/api/dashboard",
  "/api/projects",
  "/api/operations",
  "/api/tasks",
  "/api/calendar",
  "/api/client-hub",
  "/api/business-parties",
  "/api/client-portal",
  "/api/viewer",
  "/api/team/clients",
  "/api/delivery/authenticated-grants",
  "/api/delivery/native-grants",
  "/api/delivery/client-share-recipients",
  "/api/admin/client-account-activation",
  "/api/admin/client-delegated-shares",
  "/api/admin/client-workspaces",
  "/api/admin/integrations/project-alpha",
] as const);

export function projectAlphaProjectionApiRequest(path: string, method = "GET"): boolean {
  // Connection control/observation must remain usable when an intentional
  // suspension differs from the deployment manifest. All normal staff,
  // administrator, deny-aware permission, Origin and CSRF guards still apply.
  if ((method === "POST" && path === "/api/admin/integrations/project-alpha/connectors/recover-portal-update")
    || (["GET", "POST"].includes(method) && /^\/api\/admin\/integrations\/project-alpha\/connectors\/[^/]+\/state$/.test(path))) return false;
  return PROJECT_ALPHA_PROJECTION_API_ROOTS.some(root => path === root || path.startsWith(`${root}/`))
    || /^\/api\/team\/staff\/[^/]+\/assigned-work(?:\/|$)/.test(path);
}

const lockedSecurityHeaders = secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    imgSrc: [
      "'self'",
      "https://ledgetopdroneservices.com",
      "https://*.mapbox.com",
      "https://server.arcgisonline.com",
      "data:",
      "blob:",
    ],
    styleSrc: ["'self'", "'unsafe-inline'"],
    scriptSrc: ["'self'"],
    connectSrc: [
      "'self'",
      "https://*.r2.cloudflarestorage.com",
      "https://api.mapbox.com",
      "https://events.mapbox.com",
      "https://viewer.ledgetopdroneservices.com",
      "https://viewer-staging.ledgetopdroneservices.com",
    ],
    workerSrc: ["'self'", "blob:"],
    mediaSrc: ["'self'", "blob:"],
    frameSrc: ["'self'", "https://viewer.ledgetopdroneservices.com", "https://viewer-staging.ledgetopdroneservices.com"],
    frameAncestors: ["'none'"],
    baseUri: ["'none'"],
    objectSrc: ["'none'"],
    formAction: ["'self'"],
  },
  referrerPolicy: "no-referrer",
  xContentTypeOptions: "nosniff",
  xFrameOptions: "DENY",
  xXssProtection: false,
});
const frameablePdfSecurityHeaders = secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    imgSrc: ["'self'", "https://ledgetopdroneservices.com", "data:"],
    styleSrc: ["'self'", "'unsafe-inline'"],
    scriptSrc: ["'self'"],
    connectSrc: ["'self'", "https://*.r2.cloudflarestorage.com"],
    mediaSrc: ["'self'", "blob:"],
    frameAncestors: ["'self'"],
    baseUri: ["'none'"],
    objectSrc: ["'none'"],
    formAction: ["'self'"],
  },
  referrerPolicy: "no-referrer",
  xContentTypeOptions: "nosniff",
  xFrameOptions: "SAMEORIGIN",
  xXssProtection: false,
});
app.use("*", (c, next) =>
  isFrameableOperationsPdfRequest(c.req.method, c.req.path)
    ? frameablePdfSecurityHeaders(c, next)
    : lockedSecurityHeaders(c, next),
);
app.use("*", async (c, next) => {
  const machine = viewerMachineEventRequest(c.req.method, c.req.path);
  const machineHostAllowed = viewerMachineHostRequest(c.req.url, c.req.method, c.env);
  const paMachine=projectAlphaDeliveryMachineRequest(c.req.method,c.req.path);
  const paMachineHostAllowed=projectAlphaDeliveryMachineHostRequest(c.req.url,c.req.method,c.env);
  if ((machine && !machineHostAllowed) || (paMachine && !paMachineHostAllowed))
    return c.json({ error: "Not found" }, 404);
  if (!machine && !paMachine) {
    const canonicalNavigation = canonicalOperationsNavigationRedirect(c.req.raw, c.env);
    if (canonicalNavigation) return canonicalNavigation;
    if (!requestHostAllowed(c.req.url, c.env)
      && !legacyViewerControllerCompatibilityAllowed(c.req.url, c.req.method, c.env)
      && !isLegacyOperationsDropboxCallback(c.req.raw, c.env))
      return c.json({ error: "Not found" }, 404);
  }
  await next();
  c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  c.header("X-Robots-Tag", "noindex, nofollow");
  if (c.req.path.startsWith("/api/")) {
    c.header("Cloudflare-CDN-Cache-Control", "no-store");
    if (!c.res.headers.has("Cache-Control"))
      c.header("Cache-Control", "no-store");
  }
});
// This native boundary deliberately runs before the legacy Operations staff
// middleware: monitor grants are native, global, deny-overridable authority,
// not a Project Alpha role or an ordinary Operations administrator session.
async function dispatchProjectAlphaApiV2MonitorControl(c: any) {
  if (!projectAlphaApiV2MonitorControlHttpRequest(c.req.method, c.req.path))
    return c.json({ error: "not_found" }, 404);
  return handleProjectAlphaApiV2MonitorControlHttp(c.req.raw, {
    configuration: {
      enabled: c.env.NATIVE_INTEGRATION_CONTROL_ENABLED === "true",
      issuer: c.env.TEAM_DOMAIN ?? "",
      staffAudience: c.env.OPERATIONS_AUD,
      origin: c.env.NATIVE_INTEGRATION_CONTROL_ORIGIN ?? "",
      csrfSecret: c.env.OPERATIONS_SESSION_SECRET,
    },
    database: c.env.OPS_DB,
    projectAlphaConnectionsJson: c.env.PROJECT_ALPHA_API_V2_CONNECTIONS,
    consumeRateLimit: (key, limit, periodSeconds) =>
      consumeNativeStaffOnboardingRateLimit(c.env.OPS_DB, key, limit, periodSeconds),
  });
}
// Independent service identities never enter human staff middleware or routes.
app.use("/api/agent/v1", c => handleAgentRead(c.req.raw, c.env));
app.use("/api/agent/v1/*", c => handleAgentRead(c.req.raw, c.env));
// The local Logs host's directory: its own Access service identity, before any staff middleware (default off).
app.use(`${LOGS_DIRECTORY_PREFIX}*`, async c => (await handleLogsDirectory(c.req.raw, c.env)) ?? c.json({ error: "Not found" }, 404));
app.use("/api/native-integrations/monitor", dispatchProjectAlphaApiV2MonitorControl);
app.use("/api/native-integrations/monitor/*", dispatchProjectAlphaApiV2MonitorControl);
// Native client-profile onboarding is deliberately dispatched before the
// legacy /api staff middleware. It never accepts legacy PA/portal identity.
async function dispatchClientOnboardingStaff(c: any) {
  return handleClientOnboardingStaffHttp(c.req.raw, {
    environment: c.env.ENVIRONMENT, expectedHost: c.env.EXPECTED_HOST,
    configuration: {
      enabled: c.env.CLIENT_ONBOARDING_ADMIN_ENABLED === "true",
      issuer: c.env.TEAM_DOMAIN ?? "",
      staffAudience: c.env.OPERATIONS_AUD,
      origin: c.env.CLIENT_ONBOARDING_ADMIN_ORIGIN ?? "",
      csrfSecret: c.env.OPERATIONS_SESSION_SECRET,
    },
    database: c.env.OPS_DB,
    operationsOrigins: c.env.OPERATIONS_ORIGINS,
    handoffKeyringJson: c.env.CLIENT_ONBOARDING_HANDOFF_KEYRING,
    inviteDestinationBindingsJson: c.env.CLIENT_ONBOARDING_INVITE_DESTINATION_BINDINGS,
    inviteTargetChoicesEnabled: c.env.CLIENT_ONBOARDING_INVITE_TARGET_CHOICES_ENABLED,
    inviteTargetIssuanceEnabled: c.env.CLIENT_ONBOARDING_INVITE_TARGET_ISSUANCE_ENABLED,
    // Onboarding opens in the client portal. Public links retain their own
    // configured origin so existing delivery URLs are not changed here.
    recipientOrigin: c.env.DELIVERY_BASE_URL,
    projectAlphaApiV2Connections: c.env.PROJECT_ALPHA_API_V2_CONNECTIONS,
  });
}
app.use("/api/client-onboarding/staff", dispatchClientOnboardingStaff);
app.use("/api/client-onboarding/staff/*", dispatchClientOnboardingStaff);
// This staging-only native owner boundary is deliberately separate from the
// general Operations administrator surface and runs before legacy PA auth.
async function dispatchWorkspaceBindingAdmin(c: any) {
  return handleWorkspaceBindingAdminHttp(c.req.raw, {
    environment: c.env.ENVIRONMENT,
    expectedHost: c.env.EXPECTED_HOST,
    operationsOrigins: c.env.OPERATIONS_ORIGINS,
    configuration: {
      enabled: c.env.CLIENT_PORTAL_WORKSPACE_BINDING_ADMIN_ENABLED === "true",
      issuer: c.env.TEAM_DOMAIN ?? "",
      staffAudience: c.env.OPERATIONS_AUD,
      origin: c.env.CLIENT_PORTAL_WORKSPACE_BINDING_ADMIN_ORIGIN ?? "",
      csrfSecret: c.env.OPERATIONS_SESSION_SECRET,
    },
    database: c.env.OPS_DB,
    dispatch: c.env,
  });
}
app.use("/api/native-client-portal/workspace-binding", dispatchWorkspaceBindingAdmin);
app.use("/api/native-client-portal/workspace-binding/*", dispatchWorkspaceBindingAdmin);
async function dispatchAuthorityV3Owner(c:Context<{Bindings:Env;Variables:Variables}>){return handleAuthorityV3OwnerHttp(c.req.raw,{environment:c.env.ENVIRONMENT,
  expectedHost:c.env.EXPECTED_HOST,operationsOrigins:c.env.OPERATIONS_ORIGINS,configuration:{enabled:c.env.CLIENT_PORTAL_AUTHORITY_V3_OWNER_ENABLED==="true",
    issuer:c.env.TEAM_DOMAIN??"",staffAudience:c.env.OPERATIONS_AUD,origin:c.env.CLIENT_PORTAL_AUTHORITY_V3_OWNER_ORIGIN??"",
    csrfSecret:c.env.OPERATIONS_SESSION_SECRET},database:c.env.OPS_DB,dispatch:c.env});}
app.use("/api/native-client-portal/authority-v3",dispatchAuthorityV3Owner);
app.use("/api/native-client-portal/authority-v3/*",dispatchAuthorityV3Owner);
async function dispatchRecipientEnrollmentOwner(c:Context<{Bindings:Env;Variables:Variables}>){
  return handleRecipientEnrollmentOwnerHttp(c.req.raw,{
    environment:c.env.ENVIRONMENT,expectedHost:c.env.EXPECTED_HOST,operationsOrigins:c.env.OPERATIONS_ORIGINS,
    configuration:{enabled:c.env.CLIENT_PORTAL_RECIPIENT_ENROLLMENT_ENABLED==="true"
      &&c.env.CLIENT_PORTAL_RECIPIENT_ENROLLMENT_OWNER_ENABLED==="true",
      issuer:c.env.TEAM_DOMAIN??"",staffAudience:c.env.OPERATIONS_AUD,
      origin:c.env.CLIENT_PORTAL_RECIPIENT_ENROLLMENT_OWNER_ORIGIN??"",recipientOrigin:c.env.DELIVERY_BASE_URL,
      csrfSecret:c.env.OPERATIONS_SESSION_SECRET},
    database:c.env.OPS_DB,dispatch:c.env,
  });
}
app.use("/api/native-client-portal/recipient-enrollment",dispatchRecipientEnrollmentOwner);
app.use("/api/native-client-portal/recipient-enrollment/*",dispatchRecipientEnrollmentOwner);
// Native Operations enrollment has its own target model and authority ledger.
// Dispatch before PA-backed staff admission; the handler verifies native staff.
async function dispatchOperationsNativeRecipientOwner(c: Context<{ Bindings: Env; Variables: Variables }>) {
  return handleOperationsNativeRecipientOwnerHttp(c.req.raw, {
    environment: c.env.ENVIRONMENT,
    expectedHost: c.env.EXPECTED_HOST,
    operationsOrigins: c.env.OPERATIONS_ORIGINS,
    configuration: {
      enabled: c.env.CLIENT_PORTAL_NATIVE_RECIPIENT_ENROLLMENT_ENABLED === "true"
        && c.env.CLIENT_PORTAL_NATIVE_RECIPIENT_OWNER_ENABLED === "true",
      issuer: c.env.TEAM_DOMAIN ?? "",
      staffAudience: c.env.OPERATIONS_AUD,
      origin: c.env.PUBLIC_BASE_URL,
      recipientOrigin: c.env.DELIVERY_BASE_URL,
      csrfSecret: c.env.OPERATIONS_SESSION_SECRET,
    },
    database: c.env.OPS_DB,
    dispatch: c.env,
  });
}
app.use("/api/native-client-portal/operations-recipient-enrollment", dispatchOperationsNativeRecipientOwner);
app.use("/api/native-client-portal/operations-recipient-enrollment/*", dispatchOperationsNativeRecipientOwner);
async function dispatchOperationsNativeDirectoryLifecycle(c: Context<{ Bindings: Env; Variables: Variables }>) {
  if (c.env.ENVIRONMENT !== "staging" || c.env.NATIVE_DIRECTORY_LIFECYCLE_ENABLED !== "true")
    return c.json({ error: "Not found" }, 404);
  return handleOperationsNativeDirectoryLifecycleOwnerHttp(c.req.raw, {
    environment: c.env.ENVIRONMENT, enabledFlag: c.env.NATIVE_DIRECTORY_LIFECYCLE_ENABLED,
    expectedHost: c.env.EXPECTED_HOST, operationsOrigins: c.env.OPERATIONS_ORIGINS,
    configuration: { enabled: true, issuer: c.env.TEAM_DOMAIN ?? "", staffAudience: c.env.OPERATIONS_AUD,
      origin: c.env.PUBLIC_BASE_URL, csrfSecret: c.env.OPERATIONS_SESSION_SECRET },
    database: c.env.OPS_DB,
  });
}
app.use(OPERATIONS_NATIVE_DIRECTORY_LIFECYCLE_OWNER_BASE, dispatchOperationsNativeDirectoryLifecycle);
app.use(`${OPERATIONS_NATIVE_DIRECTORY_LIFECYCLE_OWNER_BASE}/*`, dispatchOperationsNativeDirectoryLifecycle);
// Imported-record management verifies native staff directly, independently of
// legacy PA login admission. The handler owns exact Origin and actor-bound
// CSRF checks and remains absent outside its explicit staging-only window.
async function dispatchReviewedImportEnrollment(c: Context<{ Bindings: Env; Variables: Variables }>) {
  if (c.env.ENVIRONMENT !== "staging" || c.env.REVIEWED_IMPORT_ENROLLMENT_ENABLED !== "true")
    return c.json({ error: "Not found" }, 404);
  return handleReviewedImportEnrollmentHttp(c.req.raw, {
    environment: c.env.ENVIRONMENT ?? "", enabledFlag: c.env.REVIEWED_IMPORT_ENROLLMENT_ENABLED ?? "false",
    expectedHost: c.env.EXPECTED_HOST, operationsOrigins: c.env.OPERATIONS_ORIGINS,
    configuration: { enabled: true, issuer: c.env.TEAM_DOMAIN ?? "", staffAudience: c.env.OPERATIONS_AUD,
      origin: c.env.PUBLIC_BASE_URL, csrfSecret: c.env.OPERATIONS_SESSION_SECRET },
    database: c.env.OPS_DB,
    resolveDestinations: (_db, _actor, selection) => resolveReviewedImportEnrollmentDestinations(c.env, selection),
    readReview: (_db, _actor, input) => readReviewedImportEnrollmentReview(c.env, input),
  });
}
app.use(REVIEWED_IMPORT_ENROLLMENT_BASE, dispatchReviewedImportEnrollment);
app.use(`${REVIEWED_IMPORT_ENROLLMENT_BASE}/*`, dispatchReviewedImportEnrollment);
// This is intentionally before staff authentication. A disabled staging
// fixture must be indistinguishable from an absent route, even to a request
// without a valid Operations session.
app.use(PROJECT_ALPHA_DIRECTORY_V2_BOOTSTRAP_ACCEPTANCE_ROUTE, async (c, next) => {
  if (c.req.path === PROJECT_ALPHA_DIRECTORY_V2_BOOTSTRAP_ACCEPTANCE_ROUTE && !projectAlphaDirectoryV2BootstrapAcceptanceEnabled(c.env))
    return c.json({ error: "Not found" }, 404);
  await next();
});
// Keep the default-off write surface absent before ordinary staff
// authentication, matching other rollout-gated authenticated route families.
app.use(`${DIRECTORY_BINDING_REFRESH_ROUTE}/*`,async(c,next)=>{
  if(!directoryBindingRefreshEnabled(c.env))return c.json({error:'Not found'},404);
  await next();
});
app.use(`${NATIVE_DIRECTORY_PROFILE_ROUTE}/*`, async (c, next) => {
  if (!nativeDirectoryProfileWritesEnabled(c.env)) return c.json({ error: "Not found" }, 404);
  if (isDirectoryRelationshipRecoveryPath(c.req.path) && !directoryRelationshipRecoveryEnabled(c.env))
    return c.json({ error: "Not found" }, 404);
  await next();
});
app.use(NATIVE_DIRECTORY_STAGING_EMPTY_ENROLLMENT_FIXTURE_ROUTE, async (c, next) => {
  if (c.req.path === NATIVE_DIRECTORY_STAGING_EMPTY_ENROLLMENT_FIXTURE_ROUTE
    && !nativeDirectoryStagingEmptyEnrollmentFixtureEnabled(c.env)) return c.json({ error: "Not found" }, 404);
  await next();
});
// Viewer is a separate origin. This exact route family performs its own
// credentialed CORS, bound-staff authentication, CSRF challenge, and rate
// limiting, so it must terminate before the generic same-origin API guard.
app.use("/api/viewer/workspace/session-renewal", async c =>
  dispatchViewerWorkspaceRenewal(c.req.raw, c.env));
app.use("/api/viewer/workspace/session-renewal/*", async c =>
  dispatchViewerWorkspaceRenewal(c.req.raw, c.env));
// Both gates must be open: 0225 needs a reviewed native cohort transfer, while
// invitations are separately default-off and can only reserve pending rows.
async function dispatchOperationsNativeStaffLifecycle(c: Context<{ Bindings: Env; Variables: Variables }>) {
  return handleOperationsNativeStaffLifecycleHttp(c.req.raw, {
    enabledFlag: "true", environment: c.env.ENVIRONMENT, expectedHost: c.env.EXPECTED_HOST,
    onboardingEnabledFlag: c.env.NATIVE_STAFF_ONBOARDING_CREATE_ENABLED ?? "false",
    onboardingClaimEnabledFlag: c.env.NATIVE_STAFF_ONBOARDING_CLAIM_ENABLED ?? "false",
    onboardingClaimantAudience: c.env.NATIVE_STAFF_ONBOARDING_CLAIM_AUD ?? "",
    onboardingApprovalEnabledFlag: c.env.NATIVE_STAFF_ONBOARDING_APPROVE_ENABLED ?? "false",
    onboardingCancelEnabledFlag: c.env.NATIVE_STAFF_ONBOARDING_CANCEL_ENABLED ?? "false",
    handoffKeyringJson: c.env.NATIVE_STAFF_HANDOFF_KEYRING,
    operationsOrigins: c.env.OPERATIONS_ORIGINS,
    configuration: { enabled: true, issuer: c.env.TEAM_DOMAIN ?? "",
      staffAudience: c.env.OPERATIONS_AUD, origin: c.env.PUBLIC_BASE_URL, csrfSecret: c.env.OPERATIONS_SESSION_SECRET },
    database: c.env.OPS_DB,
  });
}
app.use(OPERATIONS_NATIVE_STAFF_LIFECYCLE_BASE, dispatchOperationsNativeStaffLifecycle);
app.use(`${OPERATIONS_NATIVE_STAFF_LIFECYCLE_BASE}/*`, dispatchOperationsNativeStaffLifecycle);
registerStaffLoginClaimRoute(app);
registerNativeStaffCohortReviewRoute(app);
registerLogsDeviceEligibilityRoutes(app);
registerStaffOperationsAccessRoutes(app);
app.use("/api/*", async (c, next) => {
  if (viewerMachineEventRequest(c.req.method, c.req.path) || projectAlphaDeliveryMachineRequest(c.req.method, c.req.path)) {
    await next();
    return;
  }
  const principal = await authenticateStaff(c.req.raw, c.env),
    administrator = await isAdministrator(c.env, principal);
  c.set("principal", principal);
  c.set("administrator", administrator);
  // Reconcile only workflows that can expose Project Alpha projections. A
  // malformed connector deployment must fail those reads closed without
  // taking down unrelated Operations APIs such as session, airspace, raw file
  // delivery, diagnostics, or staff administration.
  if (projectAlphaProjectionApiRequest(c.req.path, c.req.method))
    await ensureDeploymentConfiguredProjectAlphaConnectors(c.env);
  if (["POST", "PUT", "PATCH", "DELETE"].includes(c.req.method)) {
    if (
      requiresAdministratorForMutation(c.req.method, c.req.path) &&
      !administrator
    )
      throw new HTTPException(403, {
        message: "Administrator access required for this change",
      });
    await requireMutationSecurity(c.req.raw, c.env, principal);
    if (notificationMigrationMaintenanceActive(c.env) &&
      ((c.req.path.startsWith("/api/client-service-requests/") && ["POST", "PATCH"].includes(c.req.method)) ||
        /^\/api\/client-portal\/accounts\/[^/]+\/folder-grants(?:\/|$)/.test(c.req.path)))
      return notificationMigrationMaintenanceResponse();
  }
  await next();
});
app.use("/api/admin/*", async (c, next) => {
  if (!c.get("administrator"))
    throw new HTTPException(403, { message: "Administrator access required" });
  await next();
});
registerStaffLoginOwnerRoutes(app);
registerOwnerIntelRoutes(app);
registerOperationsAppReleaseRoutes(app);

async function body<T>(c: any, schema: z.ZodType<T>): Promise<T> {
  const value = await c.req.json().catch(() => {
    throw new HTTPException(400, { message: "Request body must be JSON" });
  });
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new HTTPException(400, {
      message: parsed.error.issues.map((issue) => issue.message).join("; "),
    });
  return parsed.data;
}
async function requireGlobal(
  env: Env,
  principal: StaffPrincipal,
  permission: Permission,
) {
  const scope = await sqlScope(env, principal, permission);
  if (!scope.global || scope.deniedGlobal)
    throw new HTTPException(403, {
      message: `Global ${permission} permission required`,
    });
}
function placeholders(values: unknown[]): string {
  return values.map(() => "?").join(",");
}

const staffAccessSchema = z
  .object(
    Object.fromEntries(
      Object.keys(STAFF_ACCESS_CONTROLS).map((key) => [key, z.boolean()]),
    ) as Record<StaffAccessControl, z.ZodBoolean>,
  )
  .strict();
const clientRequestTriageSchema = z
  .object({
    status: z.enum([
      "under_review",
      "accepted_pending_pa_linkage",
      "declined",
      "completed",
    ]),
  })
  .strict();
const portalAccountSchema = z
  .object({
    displayName: z.string().trim().min(1).max(200),
    projectAlphaClientId: z.string().trim().min(1).max(128),
    projectAlphaOrganizationId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .nullable()
      .optional(),
    identity: z
      .object({
        issuer: z.string().url().max(512),
        subject: z.string().trim().min(1).max(512),
        email: z.string().email().max(320),
        role: z.enum(["manager", "member"]).default("manager"),
        canViewBilling: z.boolean().default(false),
      })
      .optional(),
  })
  .strict();
const portalProjectLinkSchema = z
  .object({
    accountId: z.string().min(1).max(128),
    projectAlphaProjectId: z.string().min(1).max(128),
    canRequestService: z.boolean().default(true),
  })
  .strict();
const folderAssociationSchema = z
  .object({
    divisionId: z.string().min(1),
    r2Prefix: z.string().min(1).max(1000),
    accountId: z.string().min(1).max(128).optional(),
  })
  .strict();
const clientFolderGrantSchema = z
  .object({
    divisionId: z.string().trim().min(1).max(128),
    r2Prefix: z.string().trim().min(1).max(1000),
    grantId: z.string().trim().min(1).max(128).optional(),
    recipientIdentityId: z.string().trim().min(1).max(128).nullable().optional(),
    recipientIdentityIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
    notificationMode: z.enum(["off", "added", "removed", "both"]).optional(),
  })
  .strict();
const clientAccountRootActivationSchema = z.object({
  projectAlphaClientId: z.string().trim().min(1).max(128),
  expectedUpdatedAt: z.string().trim().min(1).max(64),
}).strict();
const delegatedShareTargetSchema = z.object({
  workspaceId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/),
  folderBindingId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/),
  folderRef: z.string().regex(/^[A-Za-z0-9_-]{2,1400}$/),
  displayName: z.string().trim().min(1).max(160),
  exactRootApproved: z.boolean().default(false),
}).strict();
const delegatedShareDelegationSchema = z.object({
  workspaceId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/),
  identityId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/),
  entitlementId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/),
  rootTargetId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/),
  allowExactRoot: z.boolean().default(false),
  maximumLinkLifetimeSeconds: z.number().int().min(300).max(2592000).default(604800),
  requirePassword: z.boolean().default(false),
  imageLocationMapEnabled: z.boolean().default(false),
  expiresAt: z.iso.datetime({ offset: true }),
}).strict();
const delegatedShareTransferSchema = z.object({
  identityId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/),
  entitlementId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/),
  expectedVersion: z.number().int().positive(),
}).strict();
const clientWorkspaceManagerTransferSchema = z.object({
  targetIdentityId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  previousManagerIdentityId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/).optional(),
  suspendPrevious: z.boolean().default(false),
}).strict();
const identityDenialSchema = z.object({
  identityId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  workspaceId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/).nullable().optional(),
  scopeType: z.enum(["global", "workspace", "organization", "standalone_client", "department", "client", "project", "folder", "contact"]),
  scopePublicId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/).nullable().optional(),
  reasonCode: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
}).strict();
const identityDenialRevokeSchema = z.object({
  expectedUpdatedAt: z.iso.datetime({ offset: true }),
  reasonCode: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/),
}).strict();
const identityEligibilityBlockSchema = z.object({
  matchType: z.enum(["issuer_subject", "email"]),
  issuer: z.string().min(1).max(512).optional(),
  subject: z.string().min(1).max(512).optional(),
  email: z.email().max(254).optional(),
  reasonCode: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
}).strict();
const identityEligibilityBlockRevokeSchema = z.object({
  reasonCode: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/),
}).strict();
const authenticatedGrantSchema = z.object({
  // Exactly one: a linked folder, or a file (itemRef) whose nearest linked folder the server resolves.
  folderBindingId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/).optional(),
  itemRef: z.string().regex(/^[A-Za-z0-9_-]{2,1400}$/).optional(),
  audienceType: z.enum(["organization", "department", "client", "project", "principal"]),
  audiencePublicId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  reasonCode: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  accessTerms: projectAccessTermsInputSchema.optional(),
  expectedContextVersion: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();
const authenticatedGrantRevokeSchema = z.object({
  expectedVersion: z.number().int().positive(),
  reasonCode: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/),
}).strict();
const authenticatedGrantRestoreSchema = authenticatedGrantRevokeSchema.extend({
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  accessTerms: projectAccessTermsInputSchema.optional(),
  expectedContextVersion: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();
const paQuoteLinkSchema = z
  .object({ artifactId: z.coerce.number().int().positive() })
  .strict();
const operationalEstimateSchema = z
  .object({
    version: z.number().int().positive().optional(),
    scope: z.string().trim().min(1).max(5000),
    amount: z
      .number()
      .finite()
      .nonnegative()
      .max(100000000)
      .nullable()
      .optional(),
    currency: z
      .string()
      .trim()
      .length(3)
      .transform((value) => value.toUpperCase())
      .nullable()
      .optional(),
    proposedFields: z.record(z.string(), z.unknown()).nullable().optional(),
    status: z.enum(["draft", "ready"]),
  })
  .strict();
const workflowIdempotencyKey = z.string().trim().min(16).max(128);
function legacyClientRequestPaQuoteLinkEnabled(env: Env): boolean {
  return env.LEGACY_CLIENT_REQUEST_PA_QUOTE_LINK_ENABLED === "true";
}
const staffWorkAreaSchema = z
  .object({
    expectedUpdatedAt: z.string().trim().min(1).max(64),
    expectedRevision: z.number().int().min(0),
    areaGeoJson: z.unknown().nullable(),
    poiPoints: z.array(z.object({
      longitude: z.number().finite().min(-180).max(180),
      latitude: z.number().finite().min(-90).max(90),
      label: z.string().trim().min(1).max(100).nullable().optional(),
    }).strict()).max(20),
    reason: z.string().trim().min(3).max(2000),
  })
  .strict()
  .superRefine((value, context) => {
    try {
      validateStaffRequestArea(value.areaGeoJson);
      validateStaffRequestPois(value.poiPoints);
    } catch {
      context.addIssue({ code: "custom", message: "The work-area geometry is invalid" });
    }
  });
const paVerifiedArtifactSchema = z
  .object({
    artifact: z
      .object({
        id: z.number().int().positive(),
        type: z.literal("quote"),
        client_id: z.number().int().positive(),
        project_id: z.number().int().positive().nullable(),
        status: z.string().min(1).max(80),
        document_number: z.string().max(120).nullable(),
        total: z.string().regex(/^\d+(?:\.\d{1,2})?$/),
        currency: z.string().length(3),
        updated_at: z.string().nullable(),
      })
      .strict(),
    request_id: z.string(),
  })
  .strict();

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
async function verifyProjectAlphaQuote(
  env: Env,
  input: { artifactId: number; clientId: string; projectId: string | null; accountSourceId: string | null; projectSourceId: string | null },
) {
  const provenance = await provePrimaryBusinessReferences(env, { clientId: input.clientId, projectId: input.projectId,
    accountSourceId: input.accountSourceId, projectSourceId: input.projectSourceId });
  if (!provenance.available) throw new HTTPException(409, { message: provenance.reason === "unsupported_source"
    ? "unsupported_source: This business source has no configured artifact connection"
    : "mapping_unavailable: Refresh the primary Alpha projection before verifying this artifact" });
  if (!env.PROJECT_ALPHA_BASE_URL || !env.PROJECT_ALPHA_API_KEY)
    throw new HTTPException(503, {
      message: "Project Alpha artifact verification is not configured",
    });
  const base = new URL(env.PROJECT_ALPHA_BASE_URL),
    local = ["localhost", "127.0.0.1", "::1"].includes(base.hostname);
  if (
    (base.protocol !== "https:" && !(local && base.protocol === "http:")) ||
    base.username ||
    base.password
  )
    throw new HTTPException(503, {
      message: "Project Alpha artifact verification is not configured",
    });
  const url = new URL("/api/v1/ops/artifacts/verify", base);
  url.searchParams.set("type", "quote");
  url.searchParams.set("id", String(input.artifactId));
  url.searchParams.set("client_id", input.clientId);
  if (input.projectId) url.searchParams.set("project_id", input.projectId);
  const response = await globalThis.fetch(url.toString(), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${env.PROJECT_ALPHA_API_KEY}`,
      Accept: "application/json",
    },
  });
  if (response.status === 404)
    throw new HTTPException(404, {
      message:
        "The Project Alpha quote was not found for this client and project",
    });
  if (!response.ok)
    throw new HTTPException(502, {
      message: "Project Alpha could not verify this quote",
    });
  const parsed = paVerifiedArtifactSchema.safeParse(await response.json());
  if (!parsed.success)
    throw new HTTPException(502, {
      message: "Project Alpha returned an invalid artifact response",
    });
  const artifact = parsed.data.artifact;
  if (
    String(artifact.client_id) !== input.clientId ||
    (input.projectId !== null &&
      String(artifact.project_id) !== input.projectId)
  )
    throw new HTTPException(404, {
      message:
        "The Project Alpha quote was not found for this client and project",
    });
  if (artifact.status.trim().toLowerCase() !== "approved")
    throw new HTTPException(409, {
      message: "The Project Alpha quote is not approved",
    });
  return artifact;
}

app.get("/health", (c) => c.json({ status: "ok", service: "ltds-ops" }));
app.get("/api/session/status", (c) => {
  c.header("Cache-Control", "no-store");
  return c.json(staffSessionStatus(c.get("principal")));
});
app.get("/api/session", async (c) => {
  const principal = c.get("principal"),
    administrator = c.get("administrator");
  const [permissions, globalScope, deliveryBrowseScope, integrationsManageScope, displayUnits, clientFeedbackEnabled, financeSummaryAuthority, intelEnabled] = await Promise.all([
    permissionKeys(c.env, principal),
    sqlScope(c.env, principal, "dashboard.view"),
    sqlScope(c.env, principal, "delivery.browse"),
    sqlScope(c.env, principal, "integrations.manage"),
    resolveViewerUnits(c.env, principal.id),
    staffFeedbackEntryEnabled(c.env, principal),
    readFinanceSummaryAuthority(c.env.OPS_DB, principal),
    ownerIntelCapability(c.env, principal),
  ]);
  const divisions =
    administrator && globalScope.global
      ? await c.env.OPS_DB.prepare(
          "SELECT id,name,code FROM divisions WHERE active=1 ORDER BY name",
        ).all()
      : await c.env.OPS_DB.prepare(
          "SELECT d.id,d.name,d.code FROM divisions d JOIN staff_divisions sd ON sd.division_id=d.id WHERE sd.staff_id=? AND d.active=1 ORDER BY sd.is_primary DESC,d.name",
        )
          .bind(principal.id)
          .all();
  return c.json({
    user: {
      id: principal.id,
      email: principal.email,
      displayName: principal.displayName,
      status: "Active",
      profileType: administrator ? "Administrator" : "Employee",
      isAdministrator: administrator,
      permissions: employeePermissions(permissions, administrator),
      divisions: divisions.results,
    },
    csrfToken: await csrfToken(c.env, principal),
    timezone: c.env.DISPLAY_TIMEZONE,
    mapStyleUrl: c.env.MAP_STYLE_URL || null,
    mapboxPublicToken: c.env.MAPBOX_PUBLIC_TOKEN || null,
    units: { default: defaultViewerUnits(c.env), resolved: displayUnits },
    capabilities: {
      intel: { enabled: intelEnabled, readOnly: true },
      financeSummary: { enabled: financeSummaryAuthority !== null },
      projectAlphaPrivateAdminTransport: {
        enabled: c.env.PROJECT_ALPHA_PRIVATE_ADMIN_TRANSPORT_ENABLED === "true" && administrator
          && integrationsManageScope.global && !integrationsManageScope.deniedGlobal,
      },
      nativeDirectoryProfileWrites: { enabled: nativeDirectoryProfileWritesEnabled(c.env) },
      nativeDirectorySharedProfiles: { enabled: nativeDirectoryProfileWritesEnabled(c.env) },
      reviewedImportEnrollment: { enabled: c.env.ENVIRONMENT === "staging" && c.env.REVIEWED_IMPORT_ENROLLMENT_ENABLED === "true" },
      nativeDirectoryBindingRefresh: { enabled: directoryBindingRefreshEnabled(c.env) && principal.id===DIRECTORY_BINDING_REFRESH_PROTECTED_OWNER
        && administrator && integrationsManageScope.global && !integrationsManageScope.deniedGlobal,
        recoveryEnabled: directoryBindingRefreshRecoveryEnabled(c.env) && principal.id===DIRECTORY_BINDING_REFRESH_PROTECTED_OWNER
          && administrator && integrationsManageScope.global && !integrationsManageScope.deniedGlobal },
      clientFeedback: { enabled: clientFeedbackEnabled },
      dropboxImport: dropboxImportCapability(c.env),
      incomingUploads: incomingUploadsCapability(c.env),
      directDeliveryUploads: directDeliveryUploadsCapability(c.env),
      deliveryJobsRoot: {
        enabled: !deliveryBrowseScope.deniedGlobal && deliveryBrowseScope.global && deliveryBrowseScope.deniedDivisions.length === 0,
      },
      shareDirectoryRecipients: {
        enabled: shareDirectoryRecipientsEnabled(c.env),
      },
      delegatedShareProvisioning: {
        enabled: delegatedShareProvisioningEnabled(c.env),
      },
      clientWorkspaceManagerRecovery: {
        enabled: clientWorkspaceManagerRecoveryEnabled(c.env),
      },
      portalIdentityDenials: {
        enabled: portalDenyPolicyManagementEnabled(c.env),
      },
      authenticatedDeliveryGrants: await authenticatedDeliveryPilotReadiness(c.env),
      viewerProcessing: {
        enabled: viewerProcessingEnabled(c.env),
      },
    },
  });
});

async function visibilityScope(
  env: Env,
  principal: StaffPrincipal,
  administrator: boolean,
  permission: Permission,
) {
  const scope = await sqlScope(env, principal, permission);
  return administrator ? scope : { ...scope, divisions: [] };
}
async function hasExplicitAllOperations(
  env: Env,
  principal: StaffPrincipal,
  administrator: boolean,
) {
  return (
    administrator ||
    (await hasLocalGlobalAllow(env, principal, "operations.view_all"))
  );
}
async function paScopeWhere(
  env: Env,
  principal: StaffPrincipal,
  administrator: boolean,
  permission: Permission,
  alias: string,
  kind: "operation" | "task",
) {
  const [scope, allOperations] = await Promise.all([
    visibilityScope(env, principal, administrator, permission),
    hasExplicitAllOperations(env, principal, administrator),
  ]);
  return paResourceFilter(
    scope,
    principal,
    administrator,
    alias,
    kind,
    allOperations,
  );
}
function managedInProjectAlpha(): never {
  throw new HTTPException(405, { message: "Managed in Project Alpha" });
}

app.get("/api/dashboard", async (c) => {
  const principal = c.get("principal"),
    administrator = c.get("administrator");
  await requirePermission(c.env, principal, "dashboard.view");
  const op = await paScopeWhere(
      c.env,
      principal,
      administrator,
      "operations.view",
      "o",
      "operation",
    ),
    task = await paScopeWhere(
      c.env,
      principal,
      administrator,
      "tasks.view",
      "t",
      "task",
    );
  const [operations, tasks, airspace, sync, shares] = await Promise.all([
    c.env.OPS_DB.prepare(
      `SELECT o.id,o.title,o.status,o.scheduled_start_at scheduled_start,o.business_unit_id,d.name division_name FROM pa_operations o ${localDivisionJoin("o", "operation")} WHERE ${op.sql} AND o.status NOT IN ('completed','cancelled') ORDER BY o.scheduled_start_at LIMIT 8`,
    )
      .bind(...op.values)
      .all(),
    c.env.OPS_DB.prepare(
      `SELECT t.id,t.title,t.status,t.due_at,t.business_unit_id FROM pa_tasks t WHERE ${task.sql} AND t.status NOT IN ('completed','cancelled') ORDER BY t.due_at LIMIT 8`,
    )
      .bind(...task.values)
      .all(),
    airspaceView(c.env, op),
    c.env.OPS_DB.prepare(
      `SELECT integration,status,last_success_at,last_error_code,updated_at FROM integration_health WHERE projection_source_id='project-alpha:primary' ${administrator ? "" : "AND integration='project-alpha'"} ORDER BY integration`,
    ).all(),
    administrator
      ? listDeliveryShares(c.env, principal, { limit: 6 }).then(page => page.shares).catch(() => [])
      : Promise.resolve([]),
  ]);
  const now = Date.now();
  const integrations = sync.results.map((row: any) => ({
    ...row,
    stale: projectAlphaHealthIsStale(row, now),
  }));
  const projectAlphaConfigured = Boolean(c.env.PROJECT_ALPHA_BASE_URL && c.env.PROJECT_ALPHA_API_KEY);
  const viewerConfigured = viewerIntegrationEnabled(c.env) && Boolean(c.env.VIEWER_BASE_URL);
  const deliveryConfigured = Boolean(c.env.DELIVERY_BASE_URL && c.env.R2_BUCKET_NAME);
  const connections = buildConnectionSummaries({ integrations, projectAlphaConfigured, viewerConfigured, deliveryConfigured });
  return c.json({
    operations: operations.results,
    tasks: tasks.results,
    airspace: {
      sources: airspace.sources,
      activeTfrs: airspace.tfrs.filter((row: any) => row.status === "active")
        .length,
      scheduledTfrs: airspace.tfrs.filter(
        (row: any) => row.status === "scheduled",
      ).length,
      activeSua: airspace.sua.filter((row: any) => row.status === "active")
        .length,
    },
    integrations,
    connections,
    recentShares: shares.slice(0, 6),
  });
});

app.get("/api/projects", async (c) => {
  const principal = c.get("principal"),
    administrator = c.get("administrator");
  await requirePermission(c.env, principal, "projects.view");
  const [scope, allOperations] = await Promise.all([
    visibilityScope(c.env, principal, administrator, "projects.view"),
    hasExplicitAllOperations(c.env, principal, administrator),
  ]);
  const access = paProjectFilter(
    scope,
    principal,
    administrator,
    allOperations,
  );
  const search = (c.req.query("search") || "").trim();
  let sql = `SELECT p.id,p.name,p.status,p.start_date,p.end_date,p.client_id,p.organization_id,p.manager_user_id,pm.display_name manager_name,COALESCE(c.name,o.name,'Unassigned') customer_name,CASE WHEN ?=1 THEN pf.r2_prefix ELSE NULL END r2_prefix,CASE WHEN ?=1 THEN pf.division_id ELSE NULL END division_id,local_div.id local_division_id,local_div.name local_division_name,CASE WHEN local_div.id IS NULL THEN 'unassigned' ELSE 'assigned' END local_division_status FROM pa_projects p LEFT JOIN pa_clients c ON c.id=p.client_id LEFT JOIN pa_organizations o ON o.id=p.organization_id LEFT JOIN pa_users pm ON pm.id=p.manager_user_id LEFT JOIN project_folders pf ON pf.project_id=p.id ${localDivisionJoin("p", "project", "local_div")} WHERE ${access.sql}`;
  const values: unknown[] = [
    administrator ? 1 : 0,
    administrator ? 1 : 0,
    ...access.values,
  ];
  if (search) {
    sql +=
      " AND (p.name LIKE ? OR c.name LIKE ? OR o.name LIKE ? OR pm.display_name LIKE ?)";
    values.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
  }
  sql += " ORDER BY COALESCE(p.start_date,p.updated_at) DESC LIMIT 200";
  const projects = (
    await c.env.OPS_DB.prepare(sql)
      .bind(...values)
      .all<{ id: string } & Record<string, unknown>>()
  ).results;
  return c.json({
    projects: await decorateWorkContextsWithSops(c.env, principal, "project", projects),
  });
});
app.get("/api/projects/:id", async (c) => {
  const principal = c.get("principal"),
    administrator = c.get("administrator");
  await requirePermission(c.env, principal, "projects.view");
  const [scope, allOperations] = await Promise.all([
    visibilityScope(c.env, principal, administrator, "projects.view"),
    hasExplicitAllOperations(c.env, principal, administrator),
  ]);
  const access = paProjectFilter(
    scope,
    principal,
    administrator,
    allOperations,
  );
  const project = await c.env.OPS_DB.prepare(
    `SELECT p.*,pm.display_name manager_name,COALESCE(c.name,o.name,'Unassigned') customer_name,CASE WHEN ?=1 THEN pf.r2_prefix ELSE NULL END r2_prefix,CASE WHEN ?=1 THEN pf.division_id ELSE NULL END division_id,local_div.id local_division_id,local_div.name local_division_name,CASE WHEN local_div.id IS NULL THEN 'unassigned' ELSE 'assigned' END local_division_status FROM pa_projects p LEFT JOIN pa_clients c ON c.id=p.client_id LEFT JOIN pa_organizations o ON o.id=p.organization_id LEFT JOIN pa_users pm ON pm.id=p.manager_user_id LEFT JOIN project_folders pf ON pf.project_id=p.id ${localDivisionJoin("p", "project", "local_div")} WHERE p.id=? AND ${access.sql}`,
  )
    .bind(
      administrator ? 1 : 0,
      administrator ? 1 : 0,
      c.req.param("id"),
      ...access.values,
    )
    .first();
  if (!project) throw new HTTPException(404, { message: "Project not found" });
  return c.json({ project });
});
app.get("/api/client-portal/accounts", async (c) => {
  await requireGlobal(c.env, c.get("principal"), "operations.manage");
  return c.json({ accounts: await listLegacyClientAccountsForAdministration(c.env) });
});
app.get("/api/admin/client-account-activation", async (c) => {
  await requireGlobal(c.env, c.get("principal"), "operations.manage");
  return c.json(await listClientAccountRootActivation(c.env));
});
app.post("/api/admin/client-account-activation/reconcile", async (c) => {
  await requireGlobal(c.env, c.get("principal"), "operations.manage");
  const result = await reconcileClientPortalWorkspaces(c.env);
  console.log(JSON.stringify({ event: "client_portal.workspace_reconciliation", ...result }));
  return c.json(result);
});
app.post("/api/admin/client-account-activation/:accountId", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "operations.manage");
  return c.json(await activateClientAccountRoot(
    c.env,
    principal,
    c.req.param("accountId"),
    await body(c, clientAccountRootActivationSchema),
  ));
});
app.get("/api/client-portal/source-accounts", async (c) => {
  await requireGlobal(c.env, c.get("principal"), "operations.manage");
  const [clients, organizations] = await Promise.all([
    c.env.OPS_DB.prepare(
      "SELECT id,name,organization_id FROM pa_clients WHERE active=1 AND projection_source_id='project-alpha:primary' ORDER BY name",
    ).all(),
    c.env.OPS_DB.prepare(
      "SELECT id,name FROM pa_organizations WHERE active=1 AND projection_source_id='project-alpha:primary' ORDER BY name",
    ).all(),
  ]);
  return c.json({
    clients: clients.results,
    organizations: organizations.results,
  });
});
app.post("/api/client-portal/accounts", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "operations.manage");
  const value = await body(c, portalAccountSchema);
  const projectAlphaClient = await c.env.OPS_DB.prepare(
    "SELECT id,organization_id FROM pa_clients WHERE id=? AND active=1 AND projection_source_id='project-alpha:primary'",
  )
    .bind(value.projectAlphaClientId)
    .first<{ id: string; organization_id: string | null }>();
  if (!projectAlphaClient)
    throw new HTTPException(404, { message: "Project Alpha client not found" });
  if (
    value.projectAlphaOrganizationId &&
    !(await c.env.OPS_DB.prepare(
      "SELECT 1 ok FROM pa_organizations WHERE id=? AND active=1 AND projection_source_id='project-alpha:primary'",
    )
      .bind(value.projectAlphaOrganizationId)
      .first())
  )
    throw new HTTPException(404, {
      message: "Project Alpha organization not found",
    });
  if (
    value.projectAlphaOrganizationId &&
    projectAlphaClient.organization_id !== value.projectAlphaOrganizationId
  )
    throw new HTTPException(409, {
      message: "The Project Alpha client does not belong to that organization",
    });
  const db = c.env.DELIVERY_DB.withSession("first-primary"),
    accountId = crypto.randomUUID(),
    identityId = crypto.randomUUID(),
    statements = [
      db
        .prepare(
          "INSERT INTO client_accounts(id,display_name,status,project_alpha_client_id,project_alpha_organization_id,project_alpha_source_id) VALUES (?,?,'active',?,?,'project-alpha:primary')",
        )
        .bind(
          accountId,
          value.displayName,
          value.projectAlphaClientId || null,
          value.projectAlphaOrganizationId || null,
        ),
      db
        .prepare(
          "INSERT INTO audit_log(actor_type,actor_id,action,entity_type,entity_id,details_json) VALUES ('staff',?,'client.account.provisioned','client_account',?,?)",
        )
        .bind(
          principal.id,
          accountId,
          JSON.stringify({
            projectAlphaClientId: value.projectAlphaClientId || null,
            projectAlphaOrganizationId:
              value.projectAlphaOrganizationId || null,
          }),
        ),
    ];
  if (value.identity) {
    statements.splice(
      1,
      0,
      db
        .prepare(
          "INSERT INTO client_identity_links(id,account_id,issuer,subject,email) VALUES (?,?,?,?,?)",
        )
        .bind(
          identityId,
          accountId,
          value.identity.issuer,
          value.identity.subject,
          value.identity.email.toLowerCase(),
        ),
      db
        .prepare(
          "INSERT INTO client_account_members(account_id,identity_id,role,can_view_billing) VALUES (?,?,?,?)",
        )
        .bind(
          accountId,
          identityId,
          value.identity.role,
          value.identity.canViewBilling ? 1 : 0,
        ),
    );
  }
  await db.batch(statements);
  return c.json({ id: accountId, status: "active" }, 201);
});
app.post("/api/client-portal/accounts/:accountId/folder-grants", async (c) => {
  const value = await body(c, clientFolderGrantSchema);
  const grant = await createClientFolderGrant(
    c.env,
    c.req.raw,
    c.get("principal"),
    { ...value, accountId: c.req.param("accountId") },
    c.req.header("Idempotency-Key") || "",
  );
  return c.json({ grant }, grant.idempotentReplay || grant.unchanged ? 200 : 201);
});
app.get("/api/client-portal/folder-grant-targets", async (c) => {
  const divisionId = c.req.query("divisionId") || "";
  const r2Prefix = c.req.query("r2Prefix") || "";
  const query = c.req.query("q") || "";
  if (!r2Prefix || divisionId.length > 128 || r2Prefix.length > 1000 || query.length > 200)
    throw new HTTPException(400, { message: "Folder and search query are required" });
  return c.json(await findClientFolderGrantTargets(c.env, c.get("principal"), { divisionId, r2Prefix, query }));
});
app.delete("/api/client-portal/accounts/:accountId/folder-grants/:grantId", async (c) => {
  await revokeClientFolderGrant(c.env, c.req.raw, c.get("principal"), c.req.param("accountId"), c.req.param("grantId"));
  return c.json({ success: true });
});
app.get("/api/client-portal/identity-denials/identities", async (c) => c.json(
  await searchPortalDenyIdentities(c.env, c.get("principal"), c.req.query("q") || "", c.req.query("workspaceId") || null),
));
app.get("/api/client-portal/identity-denials", async (c) => c.json(
  await listPortalIdentityDenials(c.env, c.get("principal")),
));
app.get("/api/client-portal/identity-denials/scopes", async (c) => {
  const parsed = z.enum(["workspace", "organization", "department", "client", "project"])
    .safeParse(c.req.query("scopeType"));
  if (!parsed.success) throw new HTTPException(400, { message: "Denial scope type is invalid" });
  return c.json(await searchPortalDenyScopes(c.env, c.get("principal"), parsed.data, c.req.query("q") || ""));
});
app.post("/api/client-portal/identity-denials", async (c) => {
  const result = await createPortalIdentityDenial(
    c.env, c.get("principal"), await body(c, identityDenialSchema), c.req.header("Idempotency-Key") || "",
  );
  return c.json(result, result.replayed ? 200 : 201);
});
app.post("/api/client-portal/identity-denials/:denialId/revoke", async (c) => {
  const input = await body(c, identityDenialRevokeSchema);
  return c.json(await revokePortalIdentityDenial(
    c.env, c.get("principal"), c.req.param("denialId"), input.expectedUpdatedAt,
    input.reasonCode, c.req.header("Idempotency-Key") || "",
  ));
});
app.get("/api/team/clients", async c => c.json(
  await listPortalIdentityPage(c.env, c.get("principal"), { kind: "global" }, portalIdentityQuery(new URL(c.req.url).searchParams)),
));
app.get("/api/team/clients/:workspaceId/:principalPublicId/:collection", async c => {
  const collection = c.req.param("collection");
  if (!isPortalIdentityCollection(collection)) throw new HTTPException(400, { message: "Portal identity collection is invalid" });
  const query = portalIdentityQuery(new URL(c.req.url).searchParams);
  return c.json(await listPortalIdentityCollection(c.env, c.get("principal"), { kind: "global" },
    { workspaceId: c.req.param("workspaceId"), publicId: c.req.param("principalPublicId") }, collection,
    { expectedPrincipalContext: c.req.query("expectedPrincipalContext") ?? "", cursor: query.cursor, limit: query.limit }));
});
app.post("/api/team/clients/:workspaceId/:principalPublicId/invitation/retry", async c => c.json(
  await retryClientPortalInvitation(c.env,c.get("principal"),c.req.param("workspaceId"),
    c.req.param("principalPublicId"),c.req.header("Idempotency-Key") || ""),
));
app.post("/api/team/clients/eligibility-blocks", async c => {
  const result = await createEligibilityBlock(c.env, c.get("principal"),
    await body(c, identityEligibilityBlockSchema), c.req.header("Idempotency-Key") || "");
  return c.json(result, result.replayed ? 200 : 201);
});
app.post("/api/team/clients/eligibility-blocks/:blockId/revoke", async c => {
  const input = await body(c, identityEligibilityBlockRevokeSchema);
  return c.json(await revokeEligibilityBlock(c.env, c.get("principal"), c.req.param("blockId"),
    input.reasonCode, c.req.header("Idempotency-Key") || ""));
});
app.get('/api/delivery/folder-authority-mutations',async c=>{
  await requireGlobal(c.env,c.get('principal'),'delivery.share.revoke');
  const rows=await c.env.DELIVERY_DB.withSession('first-primary').prepare(`SELECT operation_id,kind,actor_id,witness_json,phase,created_at,updated_at
    FROM portal_primary_folder_authority_mutations WHERE phase<>'completed' ORDER BY created_at LIMIT 2`).all();
  return c.json({operations:rows.results});
});
app.post('/api/delivery/folder-authority-mutations/:operationId/reconcile',async c=>{
  await requireGlobal(c.env,c.get('principal'),'delivery.share.revoke');
  const input=await body(c,z.union([z.object({action:z.enum(['reconcile','cancel_reserved'])}).strict(),
    z.object({action:z.literal('retry_same_operation'),expectedContextVersion:z.string().regex(/^[a-f0-9]{64}$/)}).strict()]));
  if(input.action==='retry_same_operation'){
    await requireGlobal(c.env,c.get('principal'),'operations.manage');
    await requireGlobal(c.env,c.get('principal'),'delivery.share.create');
    const review=await readPrimaryFolderMutationReview(c.env,c.req.param('operationId'));
    if(review.kind!=='division_deactivation')throw new HTTPException(409,{message:'Project folder recovery never redispatches a generic write'});
    for(const divisionId of (review.witness as DivisionMutationWitness).divisionIds){
      await requirePermission(c.env,c.get('principal'),'delivery.share.create',{divisionId},true);
      await requirePermission(c.env,c.get('principal'),'delivery.share.revoke',{divisionId},true);
    }
    return c.json(await retryPrimaryDivisionMutation(c.env,c.req.param('operationId'),input.expectedContextVersion));
  }
  return c.json(await reconcilePrimaryFolderMutation(c.env,c.req.param('operationId'),input.action));
});
app.get('/api/delivery/folder-authority-mutations/:operationId',async c=>{
  await requireGlobal(c.env,c.get('principal'),'delivery.share.revoke');
  return c.json(await readPrimaryFolderMutationReview(c.env,c.req.param('operationId')));
});
app.get("/api/delivery/authenticated-grants/audiences", async (c) => c.json(
  await searchAuthenticatedDeliveryGrantAudiences(
    c.env, c.get("principal"), c.req.query("folderBindingId") || "", c.req.query("q") || "",
    (c.req.query("audienceType")||undefined) as AuthenticatedGrantAudienceType|undefined,
  ),
));
app.get("/api/delivery/client-share-recipients", async c => {
  // itemRef: a single file, shared through its nearest linked folder.
  const {ref,file}=shareTargetRef(c),q=c.req.query("q")||"";
  const key=await authorizeItem(c.env,c.get("principal"),ref);
  c.header("Cache-Control","no-store");
  return c.json(await searchClientShareRecipients(c.env,c.get("principal"),ref,key,q,undefined,file));
});
app.get("/api/delivery/client-share-recipients/projects", async c => {
  const value={folderRef:c.req.query("folderRef")||"",sourceId:c.req.query("sourceId")||"",workspaceId:c.req.query("workspaceId")||"",
    principalPublicId:c.req.query("principalPublicId")||"",q:c.req.query("q")||""};
  if(!/^[A-Za-z0-9_-]{2,1400}$/.test(value.folderRef))throw new HTTPException(400,{message:"Folder reference is invalid"});
  await authorizeItem(c.env,c.get("principal"),value.folderRef);
  c.header("Cache-Control","no-store");
  return c.json(await searchNativeShareProjects(c.env,c.get("principal"),value));
});
app.get("/api/delivery/authenticated-grants/binding-targets", async c => {
  const folderRef=c.req.query("folderRef")||"",q=c.req.query("q")||"";
  if(!/^[A-Za-z0-9_-]{2,1400}$/.test(folderRef))throw new HTTPException(400,{message:"Folder reference is invalid"});
  const folderKey=await authorizeItem(c.env,c.get("principal"),folderRef);
  const divisionId=c.req.query('divisionId');
  return c.json(await searchPrimaryWorkspaceBindingTargets(c.env,c.get("principal"),folderKey,q,divisionId?{divisionId}:undefined));
});
app.post("/api/delivery/authenticated-grants/bindings",async c=>{
  const input=await body(c,primaryWorkspaceBindingInputSchema),folderKey=await authorizeItem(c.env,c.get("principal"),input.folderRef);
  const result=await createPrimaryWorkspaceBinding(c.env,c.get("principal"),folderKey,input,c.req.header("Idempotency-Key")||"");
  return c.json(result,result.replayed?200:201);
});
app.post("/api/delivery/authenticated-grants/bindings/:bindingId/revoke",async c=>{
  const input=await body(c,primaryWorkspaceBindingRevokeSchema),folderKey=await authorizeItem(c.env,c.get("principal"),input.folderRef);
  return c.json(await revokePrimaryWorkspaceBinding(c.env,c.get("principal"),c.req.param("bindingId"),folderKey,input,c.req.header("Idempotency-Key")||""));
});
app.get("/api/delivery/authenticated-grants", async (c) => {
  const {ref,file}=shareTargetRef(c);
  return c.json(await listAuthenticatedDeliveryGrants(c.env, c.get("principal"), await authorizeItem(c.env, c.get("principal"), ref), {file}));
});
/** Exactly one of folderRef (a folder) or itemRef (a file). */
function shareTargetRef(c:Context<{Bindings:Env;Variables:Variables}>):{ref:string;file:boolean}{
  const folderRef=c.req.query("folderRef"),itemRef=c.req.query("itemRef"),ref=itemRef??folderRef??"";
  if(!folderRef===!itemRef||!/^[A-Za-z0-9_-]{2,1400}$/.test(ref))throw new HTTPException(400,{message:itemRef===undefined?"Folder reference is invalid":"Reference is invalid"});
  return {ref,file:itemRef!==undefined};
}
async function authenticatedGrantInput(c:Context<{Bindings:Env;Variables:Variables}>):Promise<AuthenticatedDeliveryGrantInput>{
  const {itemRef,folderBindingId,...rest}=await body(c,authenticatedGrantSchema);
  if(!itemRef===!folderBindingId)throw new HTTPException(400,{message:"Choose a folder or a file"});
  if(folderBindingId)return {...rest,folderBindingId};
  return {...rest,...await resolveFileGrantTarget(c.env,await authorizeItem(c.env,c.get("principal"),itemRef!))};
}
app.post('/api/delivery/authenticated-grants/preview',async c=>c.json(await previewAuthenticatedDeliveryGrant(c.env,c.get('principal'),await authenticatedGrantInput(c))));
app.post("/api/delivery/authenticated-grants", async (c) => {
  const result = await createAuthenticatedDeliveryGrant(
    c.env, c.get("principal"), await authenticatedGrantInput(c), c.req.header("Idempotency-Key") || "",
  );
  return c.json(result, result.replayed ? 200 : 201);
});
app.post("/api/delivery/authenticated-grants/:grantId/revoke", async (c) => {
  const input = await body(c, authenticatedGrantRevokeSchema);
  return c.json(await revokeAuthenticatedDeliveryGrant(
    c.env, c.get("principal"), c.req.param("grantId"), input.expectedVersion,
    input.reasonCode, c.req.header("Idempotency-Key") || "",
  ));
});
app.post("/api/delivery/authenticated-grants/:grantId/restore", async (c) => {
  const input = await body(c, authenticatedGrantRestoreSchema);
  const result = await restoreAuthenticatedDeliveryGrant(
    c.env, c.get("principal"), c.req.param("grantId"), input.expectedVersion,
    input.reasonCode, input.expiresAt, c.req.header("Idempotency-Key") || "",{accessTerms:input.accessTerms,expectedContextVersion:input.expectedContextVersion},
  );
  return c.json(result, result.replayed ? 200 : 201);
});
app.get("/api/admin/client-delegated-shares", async (c) => {
  await requireGlobal(c.env, c.get("principal"), "delivery.share.audit");
  return c.json(await listDelegatedShareProvisioning(c.env));
});
app.get("/api/admin/client-delegated-shares/folder-context", async (c) => {
  await requireGlobal(c.env, c.get("principal"), "delivery.share.audit");
  const folderRef = c.req.query("folderRef") || "";
  if (!/^[A-Za-z0-9_-]{2,1400}$/.test(folderRef))
    throw new HTTPException(400, { message: "Folder reference is invalid" });
  const folderKey = await authorizeItem(c.env, c.get("principal"), folderRef);
  const context = await delegatedShareFolderContext(c.env, folderKey);
  if (!context) throw new HTTPException(404, { message: "This folder is not bound to a client workspace" });
  return c.json({ context });
});
app.post("/api/admin/client-delegated-shares/targets", async (c) => {
  await requireGlobal(c.env, c.get("principal"), "delivery.share.create");
  const input = await body(c, delegatedShareTargetSchema);
  await authorizeItem(c.env, c.get("principal"), input.folderRef);
  const result = await createDelegatedShareTarget(
    c.env, c.get("principal"), input,
    c.req.header("Idempotency-Key") || "",
  );
  return c.json({ target: result }, result.replayed ? 200 : 201);
});
app.delete("/api/admin/client-delegated-shares/targets/:targetId", async (c) => {
  await requireGlobal(c.env, c.get("principal"), "delivery.share.revoke");
  return c.json({ target: await revokeDelegatedShareProvisioningEntity(
    c.env, c.get("principal"), "target", c.req.param("targetId"),
    c.req.header("Idempotency-Key") || "",
  ) });
});
app.post("/api/admin/client-delegated-shares/delegations", async (c) => {
  await requireGlobal(c.env, c.get("principal"), "delivery.share.create");
  const result = await createDelegatedShareDelegation(
    c.env, c.get("principal"), await body(c, delegatedShareDelegationSchema),
    c.req.header("Idempotency-Key") || "",
  );
  return c.json({ delegation: result }, result.replayed ? 200 : 201);
});
app.post("/api/admin/client-delegated-shares/delegations/:delegationId/transfer", async (c) => {
  await requireGlobal(c.env, c.get("principal"), "delivery.share.revoke");
  return c.json({ delegation: await transferDelegatedShareDelegation(
    c.env, c.get("principal"), c.req.param("delegationId"),
    await body(c, delegatedShareTransferSchema), c.req.header("Idempotency-Key") || "",
  ) });
});
app.delete("/api/admin/client-delegated-shares/delegations/:delegationId", async (c) => {
  await requireGlobal(c.env, c.get("principal"), "delivery.share.revoke");
  return c.json({ delegation: await revokeDelegatedShareProvisioningEntity(
    c.env, c.get("principal"), "delegation", c.req.param("delegationId"),
    c.req.header("Idempotency-Key") || "",
  ) });
});
app.get("/api/admin/client-workspaces/recovery", async (c) => {
  await requireGlobal(c.env, c.get("principal"), "operations.manage");
  return c.json(await listClientWorkspaceManagerRecovery(c.env));
});
app.post("/api/admin/client-workspaces/:workspaceId/manager-transfer", async (c) => {
  await requireGlobal(c.env, c.get("principal"), "operations.manage");
  return c.json(await transferClientWorkspaceManager(
    c.env,
    c.get("principal"),
    c.req.param("workspaceId"),
    await body(c, clientWorkspaceManagerTransferSchema),
  ));
});
app.post("/api/client-portal/projects", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "operations.manage");
  const value = await body(c, portalProjectLinkSchema),
    project = await c.env.OPS_DB.prepare(
      "SELECT p.id,p.name,p.status,p.client_id,p.organization_id,p.updated_at,COALESCE(client.name,organization.name,'Client') client_name FROM pa_projects p LEFT JOIN pa_clients client ON client.id=p.client_id AND client.projection_source_id=p.projection_source_id LEFT JOIN pa_organizations organization ON organization.id=p.organization_id AND organization.projection_source_id=p.projection_source_id WHERE p.id=? AND p.active=1 AND p.projection_source_id='project-alpha:primary'",
    )
      .bind(value.projectAlphaProjectId)
      .first<any>(),
    account = await c.env.DELIVERY_DB.withSession("first-primary")
      .prepare(
        `SELECT client_accounts.id,project_alpha_client_id,project_alpha_organization_id
         FROM client_accounts WHERE id=? AND status='active'
           AND project_alpha_source_id='project-alpha:primary'
           AND ${excludesNativeRequestStorageAccount("client_accounts")}`,
      )
      .bind(value.accountId)
      .first<any>();
  if (!project || !account)
    throw new HTTPException(404, {
      message: "Client account or Project Alpha project not found",
    });
  if (value.canRequestService && !account.project_alpha_client_id)
    throw new HTTPException(409, {
      message: "Service-request access requires a concrete Project Alpha client link",
    });
  const clientMatches =
      project.client_id === account.project_alpha_client_id,
    organizationMatches =
      Boolean(account.project_alpha_organization_id) &&
      project.organization_id === account.project_alpha_organization_id;
  if (
    (value.canRequestService && !clientMatches) ||
    (!value.canRequestService && !clientMatches && !organizationMatches)
  )
    throw new HTTPException(409, {
      message:
        "The Project Alpha project does not belong to this client account",
    });
  const db = c.env.DELIVERY_DB.withSession("first-primary"),
    portalProjectId = `portal-pa-${project.id}`;
  await db.batch([
    db
      .prepare(
        `INSERT INTO projects(id,external_ref,client_name,project_name,r2_prefix,active,project_alpha_project_id,status,source_updated_at,project_alpha_source_id) VALUES (?,?,?,?,?,1,?,?,?,'project-alpha:primary') ON CONFLICT(id) DO UPDATE SET client_name=excluded.client_name,project_name=excluded.project_name,active=1,status=excluded.status,source_updated_at=excluded.source_updated_at,updated_at=datetime('now') WHERE projects.project_alpha_source_id=excluded.project_alpha_source_id`,
      )
      .bind(
        portalProjectId,
        project.id,
        project.client_name,
        project.name,
        `portal-unassociated/${project.id}/`,
        project.id,
        project.status,
        project.updated_at,
      ),
    db
      .prepare(
        `INSERT INTO client_project_grants(account_id,project_id,can_request_service,granted_by,revoked_at) VALUES (?,?,?,?,NULL) ON CONFLICT(account_id,project_id) DO UPDATE SET can_request_service=excluded.can_request_service,granted_by=excluded.granted_by,granted_at=datetime('now'),revoked_at=NULL`,
      )
      .bind(account.id, portalProjectId, value.canRequestService ? 1 : 0, null),
    db
      .prepare(
        "INSERT INTO audit_log(actor_type,actor_id,action,entity_type,entity_id,details_json) VALUES ('staff',?,'client.project.linked','project',?,?)",
      )
      .bind(
        principal.id,
        portalProjectId,
        JSON.stringify({
          accountId: account.id,
          projectAlphaProjectId: project.id,
        }),
      ),
  ]);
  return c.json(
    {
      id: portalProjectId,
      accountId: account.id,
      projectAlphaProjectId: project.id,
    },
    201,
  );
});
app.post("/api/projects/:id/folder", async (c) => {
  const principal = c.get("principal"),
    value = await body(c, folderAssociationSchema);
  await requirePermission(
    c.env,
    principal,
    "delivery.browse",
    { divisionId: value.divisionId },
    true,
  );
  if (!await c.env.OPS_DB.prepare("SELECT 1 ok FROM pa_projects WHERE id=? AND active=1 AND projection_source_id='project-alpha:primary'")
    .bind(c.req.param("id")).first("ok"))
    throw new HTTPException(404, { message: "A primary Project Alpha project is required for delivery provisioning" });
  const prefix = value.r2Prefix
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/{2,}/g, "/");
  if (
    !prefix ||
    prefix
      .split("/")
      .some(
        (part) =>
          !part ||
          part === ".." ||
          ["dump", "_ltds", ".previews"].includes(part.toLowerCase()),
      )
  )
    throw new HTTPException(400, { message: "Folder prefix is invalid" });
  const normalized = prefix.endsWith("/") ? prefix : `${prefix}/`,
    previous = await c.env.OPS_DB.withSession("first-primary").prepare(
      "SELECT division_id,r2_prefix FROM project_folders WHERE project_id=?",
    ).bind(c.req.param("id")).first<{ division_id: string; r2_prefix: string }>(),
    associationChanged = !previous || previous.division_id !== value.divisionId || normalizePrefix(previous.r2_prefix) !== normalized,
    db = c.env.DELIVERY_DB.withSession("first-primary"),
    links = await db
      .prepare(
        `SELECT g.account_id,p.id project_id FROM projects p
         JOIN client_project_grants g ON g.project_id=p.id AND g.revoked_at IS NULL
         JOIN client_accounts a ON a.id=g.account_id AND a.project_alpha_source_id='project-alpha:primary'
           AND ${excludesNativeRequestStorageAccount("a")}
         WHERE p.project_alpha_source_id='project-alpha:primary' AND p.project_alpha_project_id=?
           AND (? IS NULL OR g.account_id=?)`,
      )
      .bind(c.req.param("id"), value.accountId || null, value.accountId || null)
      .all<{ account_id: string; project_id: string }>();
  if (links.results.length !== 1)
    throw new HTTPException(409, {
      message: links.results.length
        ? "Select one client account for this project"
        : "Link this Project Alpha project to a client account first",
    });
  await requirePermission(c.env, principal, "delivery.share.create", { divisionId: value.divisionId }, true);
  if (previous)
    await requirePermission(c.env, principal, "delivery.share.revoke", { divisionId: previous.division_id }, true);
  const link = links.results[0]!,
    associationId = crypto.randomUUID();
  const ownershipMutation=associationChanged?await reservePrimaryFolderMutation(c.env,principal.id,'project_folder',{
    projectId:c.req.param('id'),previous:previous?{divisionId:previous.division_id,r2Prefix:previous.r2_prefix}:null,
    next:{divisionId:value.divisionId,r2Prefix:normalized},confirmedBy:principal.id}):null;
  const suspended = associationChanged
    ? await suspendPrimaryWorkspaceBindingsForFolderReassignment(c.env,principal,{
      opsProjectId:c.req.param("id"),previousPrefix:previous?.r2_prefix??null,nextPrefix:normalized,
      previousDivisionId:previous?.division_id??null,nextDivisionId:value.divisionId,
    })
    : {bindingIds:[]};
  try{
    await attemptPrimaryFolderMutation(c.env,ownershipMutation);
    await compareAndSwapProjectFolderAssociation(c.env,{
      projectId:c.req.param("id"),
      previous:previous?{divisionId:previous.division_id,r2Prefix:previous.r2_prefix}:null,
      next:{divisionId:value.divisionId,r2Prefix:normalized},confirmedBy:principal.id,
    });
    await completePrimaryFolderMutation(c.env,ownershipMutation);
    await (await auditStatement(c.env,c.req.raw,principal,"project.folder.confirmed","project",c.req.param("id"),value.divisionId,
      {r2Prefix:normalized,accountId:link.account_id,suspendedWorkspaceBindingIds:suspended.bindingIds})).run();
    await db.batch([
      db.prepare(
        "UPDATE client_folder_associations SET revoked_at=datetime('now') WHERE scope_type='project' AND account_id=? AND project_id=? AND revoked_at IS NULL",
      ).bind(link.account_id, link.project_id),
      db.prepare(
        "INSERT INTO client_folder_associations(id,scope_type,project_id,account_id,r2_prefix,created_by) VALUES (?,'project',?,?,?,?)",
      ).bind(associationId,link.project_id,link.account_id,normalized,principal.id),
      db.prepare(
        "INSERT INTO audit_log(actor_type,actor_id,action,entity_type,entity_id,details_json) VALUES ('staff',?,'client.folder.associated','project',?,?)",
      ).bind(principal.id,link.project_id,JSON.stringify({accountId:link.account_id,r2Prefix:normalized,
        projectAlphaProjectId:c.req.param("id"),suspendedWorkspaceBindingIds:suspended.bindingIds})),
    ]);
  }catch(error){
    if(associationChanged||suspended.bindingIds.length)throw new HTTPException(503,{message:
      "The previous Client Workspace access was suspended safely, but the folder move did not finish. Retry the folder association before sharing it again.",cause:error});
    throw error;
  }
  return c.json({
    success: true,
    r2Prefix: normalized,
    accountId: link.account_id,
    associationId,
  });
});

app.get("/api/operations", async (c) => {
  const principal = c.get("principal");
  await requirePermission(c.env, principal, "operations.view");
  const where = await paScopeWhere(
    c.env,
    principal,
    c.get("administrator"),
    "operations.view",
    "o",
    "operation",
  );
  const result = await c.env.OPS_DB.prepare(
    `SELECT o.*,o.scheduled_start_at scheduled_start,o.scheduled_end_at scheduled_end,d.name division_name,p.name project_name FROM pa_operations o ${localDivisionJoin("o", "operation")} LEFT JOIN pa_projects p ON p.id=o.project_id WHERE ${where.sql} ORDER BY COALESCE(o.scheduled_start_at,o.updated_at) DESC LIMIT 250`,
  )
    .bind(...where.values)
    .all();
  return c.json({ operations: result.results });
});
app.post("/api/operations", () => managedInProjectAlpha());
app.patch("/api/operations/:id", () => managedInProjectAlpha());
registerJobBriefRoutes(app);
registerSopRoutes(app);
registerWorkContextSopRoutes(app);
registerClientRequestAttachmentRoutes(app);
registerProjectAlphaDraftQuoteRoutes(app);
registerTeamAssignedWorkRoutes(app);
registerNativeDirectoryExistingImportRoutes(app);
registerNativeDirectoryProfileRoutes(app);
registerAdminFinanceSummaryRoutes(app);
registerNativeDirectorySharedProfileRoutes(app);
registerNativeDirectoryBindingRefreshRoutes(app);
registerDirectoryRelationshipGenerationRecoveryRoutes(app);
registerClientHubRoutes(app);
registerOpsServiceManagementRoutes(app);
registerNativeDirectoryStagingEmptyEnrollmentFixtureRoutes(app);
registerBusinessPartyRoutes(app);
registerNotificationCenterRoutes(app);
registerStaffInboxRequestRoutes(app);
registerNativeDeliveryBindingRoutes(app);
registerInvitationReviewRoutes(app);
registerClientFeedbackRoutes(app);
registerViewerIntegrationRoutes(app);
registerDirectViewerClientRoutes(app);
registerViewerProcessingRoutes(app);
registerFlightLogsRoutes(app);
app.post("/api/internal/project-alpha/delivery-intents/preflight", handleProjectAlphaDeliveryPreflight);
app.post("/api/internal/project-alpha/delivery-intents", handleProjectAlphaDeliveryIntent);
app.post("/api/internal/project-alpha/delivery-intents/revoke",handleProjectAlphaDeliveryIntentRevoke);

app.get("/api/tasks", async (c) => {
  const principal = c.get("principal");
  await requirePermission(c.env, principal, "tasks.view");
  const where = await paScopeWhere(
    c.env,
    principal,
    c.get("administrator"),
    "tasks.view",
    "t",
    "task",
  );
  const result = await c.env.OPS_DB.prepare(
    `SELECT t.*,t.notes description,d.name division_name,o.title operation_title,p.name project_name,(SELECT GROUP_CONCAT(s.display_name, ', ') FROM pa_task_assignments ta JOIN staff_users s ON s.project_alpha_user_id=ta.user_id WHERE ta.task_id=t.id AND ta.active=1) assigned_name FROM pa_tasks t ${localDivisionJoin("t", "task")} LEFT JOIN pa_operations o ON o.id=t.operation_id LEFT JOIN pa_projects p ON p.id=t.project_id WHERE ${where.sql} ORDER BY CASE t.status WHEN 'blocked' THEN 0 WHEN 'in_progress' THEN 1 WHEN 'todo' THEN 2 ELSE 3 END,t.due_at LIMIT 300`,
  )
    .bind(...where.values)
    .all<{ id: string } & Record<string, unknown>>();
  return c.json({
    tasks: await decorateWorkContextsWithSops(c.env, principal, "task", result.results),
  });
});

// Client requests live with their portal grants in DELIVERY_DB. PA remains the
// authority for quotes/contracts/invoices; LTDS only stores a verified summary.
app.get("/api/client-service-requests", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "operations.manage");
  const db = c.env.DELIVERY_DB.withSession("first-primary");
  const baseQuery = `SELECT r.id,r.account_id,r.project_id,r.parent_request_id,r.request_type,r.title,r.details,r.location_text,r.preferred_start_at,r.service_category,r.deliverables_text,r.site_contact_name,r.site_contact_email,r.site_contact_phone,r.desired_completion_at,r.latitude,r.longitude,r.area_geojson,r.poi_points_json,r.status,r.created_at,r.updated_at,a.display_name account_name,p.project_name,p.client_name,quote.project_alpha_artifact_id quote_id,quote.document_number quote_document_number,quote.artifact_status quote_status,quote.total_minor quote_total_minor,quote.currency quote_currency,quote.verified_at quote_verified_at,__CATALOG_MARKER__ uses_catalog_v2 FROM client_service_requests r JOIN client_accounts a ON a.id=r.account_id LEFT JOIN projects p ON p.id=r.project_id LEFT JOIN request_pa_artifacts quote ON quote.request_id=r.id AND quote.artifact_type='quote' AND quote.superseded_at IS NULL WHERE a.status='active' ORDER BY CASE r.status WHEN 'submitted' THEN 0 WHEN 'under_review' THEN 1 WHEN 'accepted_pending_pa_linkage' THEN 2 WHEN 'accepted_linked' THEN 3 ELSE 4 END,r.created_at ASC,r.id ASC LIMIT 200`;
  let result: D1Result<Record<string, unknown>>;
  try {
    result = await db.prepare(baseQuery.replace(
      "__CATALOG_MARKER__",
      "EXISTS(SELECT 1 FROM client_service_request_services service WHERE service.request_id=r.id)",
    )).all<Record<string, unknown>>();
  } catch (error) {
    if (!missingD1SchemaObject(error, "client_service_request_services")) throw error;
    result = await db.prepare(baseQuery.replace("__CATALOG_MARKER__", "0")).all<Record<string, unknown>>();
  }
  return c.json({
    requests: result.results.map((raw) => {
      const row = { ...raw } as Record<string, unknown>;
      const usesCatalogV2 = Number(row.uses_catalog_v2 || 0) === 1;
      delete row.uses_catalog_v2;
      if (usesCatalogV2) {
        row.quote_id = null;
        row.quote_document_number = null;
        row.quote_status = null;
        row.quote_total_minor = null;
        row.quote_currency = null;
        row.quote_verified_at = null;
      }
      return row;
    }),
  });
});
app.get("/api/client-service-requests/pending-count", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "operations.manage");
  const row = await c.env.DELIVERY_DB.withSession("first-primary")
    .prepare(
      "SELECT COUNT(*) count FROM client_service_requests r JOIN client_accounts a ON a.id=r.account_id AND a.status='active' WHERE r.status='submitted'",
    )
    .first<{ count: number }>();
  return c.json({ count: Number(row?.count || 0) });
});
app.get("/api/client-service-requests/:id", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "operations.manage");
  const db = c.env.DELIVERY_DB.withSession("first-primary"),
    id = c.req.param("id");
  const detailQuery = `SELECT r.*,a.display_name account_name,p.project_name,p.client_name,
          quote.document_number quote_document_number,quote.artifact_status quote_status,
          quote.total_minor quote_total_minor,quote.currency quote_currency,
          quote.verified_at quote_verified_at,__SCOPE_STALE__ quote_scope_stale_at
         FROM client_service_requests r JOIN client_accounts a ON a.id=r.account_id
         LEFT JOIN projects p ON p.id=r.project_id
         LEFT JOIN request_pa_artifacts quote ON quote.request_id=r.id
           AND quote.artifact_type='quote' AND quote.superseded_at IS NULL
         WHERE r.id=? AND a.status='active'`;
  let request: Record<string, unknown> | null;
  try {
    request = await db.prepare(detailQuery.replace("__SCOPE_STALE__", "quote.scope_stale_at"))
      .bind(id).first<Record<string, unknown>>();
  } catch (error) {
    if (!missingD1SchemaObject(error, "scope_stale_at")) throw error;
    request = await db.prepare(detailQuery.replace("__SCOPE_STALE__", "NULL"))
      .bind(id).first<Record<string, unknown>>();
  }
  if (!request)
    throw new HTTPException(404, { message: "Client request not found" });
  const [revisions, estimates, history, children, areaRevisions, serviceRows] = await Promise.all([
    db.prepare(
      "SELECT revision_number,author_type,author_id,action,snapshot_json,note,created_at FROM request_revisions WHERE request_id=? ORDER BY revision_number DESC",
    ).bind(id).all().then(result => result.results),
    db.prepare(
      "SELECT id,version,scope_text,estimate_amount_minor,currency,proposed_fields_json,status,client_response_note,created_at,updated_at,responded_at FROM request_operational_estimates WHERE request_id=? ORDER BY version DESC",
    ).bind(id).all().then(result => result.results),
    db.prepare(
      "SELECT actor_id,action,details_json,created_at FROM request_admin_audit WHERE request_id=? ORDER BY created_at DESC,id DESC",
    ).bind(id).all().then(result => result.results),
    db.prepare(
      "SELECT id,title,status,created_at FROM client_service_requests WHERE parent_request_id=? ORDER BY created_at DESC",
    ).bind(id).all().then(result => result.results),
    optionalClientRequestRows<Record<string, unknown>>(
      db,
      "client_service_request_area_revisions",
      `SELECT id,revision_number,base_request_updated_at,area_geojson,poi_points_json,
       reason,change_summary,created_by,created_at
       FROM client_service_request_area_revisions WHERE request_id=?
       ORDER BY revision_number DESC`,
      id,
    ),
    optionalClientRequestRows<ClientRequestServiceReviewRow>(
      db,
      "client_service_request_services",
      `SELECT service_public_id,service_source_version,service_snapshot_json,answers_json
       FROM client_service_request_services service WHERE request_id=? AND service_source_id=(
         SELECT catalog_source_id FROM client_service_requests WHERE id=service.request_id
       ) ORDER BY ordinal`,
      id,
    ),
  ]);
  const effectiveArea = areaRevisions[0] as {
    revision_number: number;
    area_geojson: string | null;
    poi_points_json: string;
    reason: string;
    change_summary: string;
    created_by: string;
    created_at: string;
  } | undefined;
  const usesCatalogV2 = serviceRows.length > 0;
  const responseRequest = { ...request };
  if (usesCatalogV2) {
    responseRequest.quote_document_number = null;
    responseRequest.quote_status = null;
    responseRequest.quote_total_minor = null;
    responseRequest.quote_currency = null;
    responseRequest.quote_verified_at = null;
    responseRequest.quote_scope_stale_at = null;
  }
  // Connection health is read from Operations' monitor state, never from a
  // client-delivery row. A missing/newer monitor schema simply yields unknown
  // availability; it must not make the request detail unavailable.
  let incidentStateJson: string | undefined;
  if (typeof responseRequest.catalog_source_id === "string") {
    try {
      const health = await c.env.OPS_DB.withSession("first-primary").prepare(
        `SELECT incident.state_json FROM project_alpha_api_v2_incident_heads incident
         JOIN project_alpha_api_v2_monitor_lifecycle_heads lifecycle
           ON lifecycle.lifecycle_id=1 AND lifecycle.enabled=1
         JOIN json_each(lifecycle.identities_json) pin
           ON json_extract(pin.value,'$.sourceId')=incident.source_id
          AND json_extract(pin.value,'$.applicationId')=incident.application_id
          AND json_extract(pin.value,'$.baseUrl')=incident.base_url
          AND json_extract(pin.value,'$.expectedSourceInstanceId')=incident.expected_source_instance_id
          AND json_extract(pin.value,'$.expectedHistoryEpoch')=incident.expected_history_epoch
         WHERE incident.source_id=? ORDER BY incident.last_probe_started_at DESC LIMIT 1`,
      ).bind(responseRequest.catalog_source_id).first<{ state_json: string }>();
      incidentStateJson = health?.state_json;
    } catch { /* Existing native Operations reads retain their normal result. */ }
  }
  responseRequest.project_alpha_quote_freshness = projectAlphaQuoteFreshness({
    sourceId: responseRequest.catalog_source_id,
    quoteVerifiedAt: responseRequest.quote_verified_at,
    incidentStateJson,
    activeIdentityMatched: incidentStateJson !== undefined,
  });
  const responseEstimates = estimates.map((raw) => {
    const estimate = { ...raw } as Record<string, unknown>;
    if (usesCatalogV2) {
      delete estimate.estimate_amount_minor;
      delete estimate.currency;
    }
    return estimate;
  });
  const responseRevisions = revisions.map((raw) => {
    const revision = { ...raw } as Record<string, unknown>;
    if (!usesCatalogV2 || typeof revision.snapshot_json !== "string") return revision;
    try {
      const snapshot = JSON.parse(revision.snapshot_json) as Record<string, unknown>;
      delete snapshot.amount;
      delete snapshot.currency;
      revision.snapshot_json = JSON.stringify(snapshot);
    } catch {
      // Immutable malformed history remains opaque; the UI never renders its body.
    }
    return revision;
  });
  return c.json({
    request: responseRequest,
    revisions: responseRevisions,
    estimates: responseEstimates,
    history,
    children,
    areaRevisions,
    services: serviceRows.map(clientRequestServiceReview),
    capabilities: {
      legacyPaQuoteLinkEnabled:
        !usesCatalogV2 && legacyClientRequestPaQuoteLinkEnabled(c.env),
    },
    effectiveWorkArea: effectiveArea
      ? {
          revisionNumber: effectiveArea.revision_number,
          areaGeoJson: effectiveArea.area_geojson,
          poiPointsJson: effectiveArea.poi_points_json,
          reason: effectiveArea.reason,
          changeSummary: effectiveArea.change_summary,
          createdBy: effectiveArea.created_by,
          createdAt: effectiveArea.created_at,
        }
      : {
          revisionNumber: 0,
          areaGeoJson: request.area_geojson as string | null,
          poiPointsJson: request.poi_points_json as string | null,
          reason: null,
          changeSummary: null,
          createdBy: null,
          createdAt: null,
        },
  });
});
app.post("/api/client-service-requests/:id/work-area", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "operations.manage");
  const parsedMutationKey = workflowIdempotencyKey.safeParse(c.req.header("Idempotency-Key"));
  if (!parsedMutationKey.success)
    throw new HTTPException(400, { message: "A valid Idempotency-Key header is required" });
  const value = await body(c, staffWorkAreaSchema), id = c.req.param("id"),
    mutationKey = parsedMutationKey.data,
    areaGeoJson = validateStaffRequestArea(value.areaGeoJson),
    poiPoints = validateStaffRequestPois(value.poiPoints),
    areaJson = areaGeoJson ? JSON.stringify(areaGeoJson) : null,
    poiJson = JSON.stringify(poiPoints),
    mutationFingerprint = await sha256Hex(JSON.stringify({
      requestId: id,
      expectedUpdatedAt: value.expectedUpdatedAt,
      expectedRevision: value.expectedRevision,
      areaGeoJson,
      poiPoints,
      reason: value.reason,
    })),
    db = c.env.DELIVERY_DB.withSession("first-primary");
  const replay = await db.prepare(
    `SELECT id,revision_number,mutation_fingerprint,change_summary,created_at
     FROM client_service_request_area_revisions WHERE request_id=? AND mutation_key=?`,
  ).bind(id, mutationKey).first<{
    id: string;
    revision_number: number;
    mutation_fingerprint: string;
    change_summary: string;
    created_at: string;
  }>();
  if (replay) {
    if (replay.mutation_fingerprint !== mutationFingerprint)
      throw new HTTPException(409, { message: "This Idempotency-Key was already used for another work-area revision" });
    return c.json({
      revision: {
        id: replay.id,
        revisionNumber: replay.revision_number,
        changeSummary: replay.change_summary,
        createdAt: replay.created_at,
      },
      idempotentReplay: true,
    });
  }
  const current = await db.prepare(
    `SELECT r.id,r.title,r.project_id,r.service_category,r.location_text,r.latitude,r.longitude,
      r.area_geojson,r.poi_points_json,r.status,r.updated_at,p.project_name,
      effective.revision_number effective_revision,effective.area_geojson effective_area_geojson,
      effective.poi_points_json effective_poi_points_json,
      EXISTS(SELECT 1 FROM request_pa_artifacts artifact WHERE artifact.request_id=r.id
        AND artifact.superseded_at IS NULL AND artifact.scope_stale_at IS NULL) has_current_pa_artifact
     FROM client_service_requests r
     JOIN client_accounts account ON account.id=r.account_id AND account.status='active'
     LEFT JOIN projects p ON p.id=r.project_id
     LEFT JOIN client_service_request_area_revisions effective ON effective.request_id=r.id
       AND effective.revision_number=(SELECT MAX(candidate.revision_number)
         FROM client_service_request_area_revisions candidate WHERE candidate.request_id=r.id)
     WHERE r.id=?`,
  ).bind(id).first<{
    id: string;
    title: string;
    project_id: string | null;
    project_name: string | null;
    service_category: string | null;
    location_text: string | null;
    latitude: number | null;
    longitude: number | null;
    area_geojson: string | null;
    poi_points_json: string | null;
    status: string;
    updated_at: string;
    effective_revision: number | null;
    effective_area_geojson: string | null;
    effective_poi_points_json: string | null;
    has_current_pa_artifact: number;
  }>();
  if (!current) throw new HTTPException(404, { message: "Client request not found" });
  if (!["submitted", "under_review", "accepted_pending_pa_linkage", "accepted_linked"].includes(current.status))
    throw new HTTPException(409, { message: "A terminal client request work area cannot be changed" });
  if (current.updated_at !== value.expectedUpdatedAt || (current.effective_revision || 0) !== value.expectedRevision)
    throw new HTTPException(409, { message: "This request changed. Refresh before editing the work area." });
  let previous;
  try {
    previous = parseStoredWorkArea(
      current.effective_revision === null ? current.area_geojson : current.effective_area_geojson,
      current.effective_revision === null ? current.poi_points_json : current.effective_poi_points_json,
    );
  } catch {
    throw new HTTPException(409, { message: "The current work area is invalid and cannot be edited safely" });
  }
  const next = { areaGeoJson, poiPoints }, changeSummary = summarizeWorkAreaChange(previous, next),
    revisionId = crypto.randomUUID(), revisionNumber = value.expectedRevision + 1,
    notificationPayload = buildServiceRequestNotificationSnapshot({
      title: current.title,
      projectId: current.project_id,
      projectName: current.project_name,
      serviceCategory: current.service_category,
      locationLabel: current.location_text,
      latitude: current.latitude,
      longitude: current.longitude,
      lifecycle: "work_area_changed",
      action: "open_client_portal",
      changeSummary,
    });
  const results = await db.batch([
    db.prepare(
      `INSERT INTO client_service_request_area_revisions
        (id,request_id,revision_number,base_request_updated_at,area_geojson,poi_points_json,
         reason,change_summary,created_by,mutation_key,mutation_fingerprint)
       SELECT ?,?,?,?,?,?,?,?,?,?,? FROM client_service_requests guarded
       WHERE guarded.id=? AND guarded.updated_at=?
         AND guarded.status IN ('submitted','under_review','accepted_pending_pa_linkage','accepted_linked')
         AND COALESCE((SELECT MAX(existing.revision_number)
           FROM client_service_request_area_revisions existing WHERE existing.request_id=guarded.id),0)=?`,
    ).bind(revisionId, id, revisionNumber, current.updated_at, areaJson, poiJson, value.reason,
      changeSummary, principal.id, mutationKey, mutationFingerprint,
      id, current.updated_at, value.expectedRevision),
    db.prepare(
      `UPDATE client_service_requests SET status='under_review',updated_at=strftime('%Y-%m-%d %H:%M:%f','now')
       WHERE id=? AND EXISTS(SELECT 1 FROM client_service_request_area_revisions WHERE id=?)`,
    ).bind(id, revisionId),
    db.prepare(
      `UPDATE request_operational_estimates SET status='superseded',updated_at=datetime('now')
       WHERE request_id=? AND status IN ('draft','ready','accepted','change_requested')
         AND EXISTS(SELECT 1 FROM client_service_request_area_revisions WHERE id=?)`,
    ).bind(id, revisionId),
    db.prepare(
      `UPDATE request_pa_artifacts SET scope_stale_at=datetime('now'),scope_stale_area_revision_id=?
       WHERE request_id=? AND superseded_at IS NULL AND scope_stale_at IS NULL
         AND EXISTS(SELECT 1 FROM client_service_request_area_revisions WHERE id=?)`,
    ).bind(revisionId, id, revisionId),
    db.prepare(
      `INSERT INTO audit_log(actor_type,actor_id,action,entity_type,entity_id,details_json)
       SELECT 'staff',?,'client.service_request.work_area_revised','client_service_request',?,?
       WHERE EXISTS(SELECT 1 FROM client_service_request_area_revisions WHERE id=?)`,
    ).bind(principal.id, id, JSON.stringify({ revisionId, revisionNumber, changeSummary,
      projectAlphaScopeMarkedStale: Boolean(current.has_current_pa_artifact) }), revisionId),
    db.prepare(
      `INSERT INTO request_admin_audit(request_id,actor_id,action,details_json)
       SELECT ?,?,'work_area_revised',? WHERE EXISTS(
         SELECT 1 FROM client_service_request_area_revisions WHERE id=?)`,
    ).bind(id, principal.id, JSON.stringify({ revisionId, revisionNumber, reason: value.reason,
      changeSummary, projectAlphaScopeMarkedStale: Boolean(current.has_current_pa_artifact) }), revisionId),
    db.prepare(
      `INSERT OR IGNORE INTO client_portal_notification_outbox
        (id,request_id,event_type,status_value,recipient_kind,dedupe_key,payload_json)
       SELECT ?,?,'request_work_area_changed','under_review','client_requester',?,?
       WHERE EXISTS(SELECT 1 FROM client_service_request_area_revisions WHERE id=?)`,
    ).bind(crypto.randomUUID(), id, `request_work_area_changed:${revisionId}:client_requester`,
      JSON.stringify(notificationPayload), revisionId),
  ]);
  if (!results[0]?.meta.changes)
    throw new HTTPException(409, { message: "This request changed. Refresh before editing the work area." });
  const persisted = await db.prepare(
    "SELECT updated_at FROM client_service_requests WHERE id=?",
  ).bind(id).first<{ updated_at: string }>();
  c.executionCtx.waitUntil(
    (async () => c.env.OPS_DB.batch([
      await auditStatement(c.env, c.req.raw, principal,
        "client.service_request.work_area_revised", "client_service_request", id, null,
        { revisionNumber, changeSummary, projectAlphaScopeMarkedStale: Boolean(current.has_current_pa_artifact) }),
    ]))().catch(error => console.error(JSON.stringify({
      event: "secondary_ops_audit_failed",
      requestId: id,
      action: "client.service_request.work_area_revised",
      error: error instanceof Error ? error.message : "unknown",
    }))),
  );
  return c.json({
    revision: { id: revisionId, revisionNumber, changeSummary, createdAt: new Date().toISOString() },
    requestUpdatedAt: persisted?.updated_at || current.updated_at,
    projectAlphaScopeMarkedStale: Boolean(current.has_current_pa_artifact),
    idempotentReplay: false,
  }, 201);
});
app.get("/api/client-service-requests/:id/area.kml", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "operations.manage");
  const revision = c.req.query("revision") || "effective";
  if (revision !== "original" && revision !== "effective")
    throw new HTTPException(400, { message: "Choose the original or effective work-area revision" });
  const db = c.env.DELIVERY_DB.withSession("first-primary"),
    id = c.req.param("id"),
    currentAreaQuery = `SELECT r.title,
        CASE WHEN effective.id IS NULL THEN r.area_geojson ELSE effective.area_geojson END area_geojson,
        CASE WHEN effective.id IS NULL THEN r.poi_points_json ELSE effective.poi_points_json END poi_points_json
       FROM client_service_requests r
       JOIN client_accounts a ON a.id=r.account_id AND a.status='active'
       LEFT JOIN client_service_request_area_revisions effective ON effective.request_id=r.id
         AND effective.revision_number=(SELECT MAX(candidate.revision_number)
           FROM client_service_request_area_revisions candidate WHERE candidate.request_id=r.id)
       WHERE r.id=?`;
  let request: { title: string; area_geojson: string | null; poi_points_json: string | null } | null;
  try {
    request = await db.prepare(currentAreaQuery).bind(id)
      .first<{ title: string; area_geojson: string | null; poi_points_json: string | null }>();
  } catch (error) {
    if (!missingD1SchemaObject(error, "client_service_request_area_revisions")) throw error;
    request = await db.prepare(
      `SELECT r.title,r.area_geojson,r.poi_points_json
       FROM client_service_requests r
       JOIN client_accounts a ON a.id=r.account_id AND a.status='active'
       WHERE r.id=?`,
    ).bind(id).first<{ title: string; area_geojson: string | null; poi_points_json: string | null }>();
  }
  if (!request)
    throw new HTTPException(404, { message: "Client request not found" });
  let areaGeoJson = request.area_geojson,
    poiPointsJson = request.poi_points_json;
  if (revision === "original") {
    const original = await db.prepare(
      `SELECT snapshot_json FROM request_revisions
       WHERE request_id=? AND author_type='client'
         AND action IN ('submitted','change_request')
       ORDER BY revision_number ASC LIMIT 1`,
    ).bind(id).first<{ snapshot_json: string }>();
    if (!original)
      throw new HTTPException(404, { message: "The original client work area is unavailable" });
    try {
      const snapshot = JSON.parse(original.snapshot_json) as { areaGeoJson?: unknown; poiPoints?: unknown };
      areaGeoJson = snapshot.areaGeoJson == null ? null : JSON.stringify(snapshot.areaGeoJson);
      poiPointsJson = snapshot.poiPoints == null ? "[]" : JSON.stringify(snapshot.poiPoints);
    } catch {
      throw new HTTPException(409, { message: "The original client work area is invalid" });
    }
  }
  const kml = requestAreaKml({
    title: request.title,
    revisionLabel: revision === "original" ? "Original client submission" : "Current effective work area",
    areaGeoJson,
    poiPointsJson,
  });
  if (!kml)
    throw new HTTPException(404, { message: "This request does not have an exportable work area" });
  try {
    const audit = await c.env.DELIVERY_DB.prepare(
      `INSERT INTO request_admin_audit(request_id,actor_id,action,details_json)
       VALUES(?,?,'work_area_kml_exported',?)`,
    ).bind(id, principal.id, JSON.stringify({ revision })).run();
    if (audit.meta.changes !== 1) throw new Error("KML export audit was not persisted");
  } catch {
    throw new HTTPException(503, {
      message: "The KML export audit could not be recorded; no file was returned",
    });
  }
  return new Response(kml, {
    headers: {
      "Content-Type": "application/vnd.google-earth.kml+xml; charset=utf-8",
      "Content-Disposition": `attachment; filename="${requestAreaKmlFilename(request.title, revision)}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
});
app.post("/api/client-service-requests/:id/estimate", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "operations.manage");
  const parsedMutationKey = workflowIdempotencyKey.safeParse(
    c.req.header("Idempotency-Key"),
  );
  if (!parsedMutationKey.success)
    throw new HTTPException(400, {
      message: "A valid Idempotency-Key header is required",
    });
  const value = await body(c, operationalEstimateSchema),
    db = c.env.DELIVERY_DB.withSession("first-primary"),
    id = c.req.param("id"),
    mutationKey = parsedMutationKey.data;
  const requestQuery = `SELECT id,project_id,status,__CATALOG_MARKER__ uses_catalog_v2
    FROM client_service_requests WHERE id=?`;
  let request: { id: string; project_id: string | null; status: string; uses_catalog_v2: number } | null;
  try {
    request = await db.prepare(requestQuery.replace(
      "__CATALOG_MARKER__",
      "EXISTS(SELECT 1 FROM client_service_request_services service WHERE service.request_id=client_service_requests.id)",
    )).bind(id).first<{ id: string; project_id: string | null; status: string; uses_catalog_v2: number }>();
  } catch (error) {
    if (!missingD1SchemaObject(error, "client_service_request_services")) throw error;
    request = await db.prepare(requestQuery.replace("__CATALOG_MARKER__", "0"))
      .bind(id).first<{ id: string; project_id: string | null; status: string; uses_catalog_v2: number }>();
  }
  if (!request)
    throw new HTTPException(404, { message: "Client request not found" });
  const usesCatalogV2 = Number(request.uses_catalog_v2 || 0) === 1;
  if (
    usesCatalogV2 &&
    (Object.prototype.hasOwnProperty.call(value, "amount") ||
      Object.prototype.hasOwnProperty.call(value, "currency"))
  )
    throw new HTTPException(422, {
      message:
        "Catalog-backed requests accept scope only; pricing is created in Project Alpha",
    });
  const mutationFingerprint = await sha256Hex(
      JSON.stringify({ requestId: id, ...value }),
    ),
    replay = await db
      .prepare(
        "SELECT id,request_id,version,status,mutation_fingerprint FROM request_operational_estimates WHERE mutation_key=?",
      )
      .bind(mutationKey)
      .first<{
        id: string;
        request_id: string;
        version: number;
        status: string;
        mutation_fingerprint: string;
      }>();
  if (replay) {
    if (
      replay.request_id !== id ||
      replay.mutation_fingerprint !== mutationFingerprint
    )
      throw new HTTPException(409, {
        message: "This Idempotency-Key was already used for another estimate",
      });
    return c.json({
      id: replay.id,
      version: replay.version,
      status: replay.status,
      idempotentReplay: true,
    });
  }
  if (!["submitted", "under_review"].includes(request.status))
    throw new HTTPException(409, {
      message: "This request is no longer open for an operational estimate",
    });
  const current = await db
    .prepare(
      "SELECT id,version,status FROM request_operational_estimates WHERE request_id=? AND status IN ('draft','ready','accepted','change_requested')",
    )
    .bind(id)
    .first<{ id: string; version: number; status: string }>();
  if (current && !["draft", "change_requested"].includes(current.status))
    throw new HTTPException(409, {
      message:
        "The current estimate already requires a client or staff response",
    });
  if (
    value.version !== undefined &&
    current &&
    value.version !== current.version
  )
    throw new HTTPException(409, {
      message: "This estimate changed. Refresh and try again.",
    });
  const readyNotificationPayload =
    value.status === "ready"
      ? await requestNotificationSnapshot(
          db,
          id,
          "estimate_ready",
          "open_client_portal",
        )
      : null;
  const estimateId = crypto.randomUUID(),
    version = current ? current.version + 1 : 1,
    previousVersion = current?.version || 0,
    amountMinor = value.amount == null ? null : Math.round(value.amount * 100),
    proposed = value.proposedFields
      ? JSON.stringify(value.proposedFields)
      : null,
    guard = `EXISTS (SELECT 1 FROM request_operational_estimates WHERE id=? AND mutation_key=?)`,
    statements = [
      current
        ? db
            .prepare(
              "UPDATE request_operational_estimates SET status='superseded',updated_at=datetime('now') WHERE id=? AND status IN ('draft','change_requested') AND version=?",
            )
            .bind(current.id, previousVersion)
        : db
            .prepare(
              "INSERT INTO request_operational_estimates(id,request_id,version,scope_text,estimate_amount_minor,currency,proposed_fields_json,status,created_by,mutation_key,mutation_fingerprint) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            )
            .bind(
              estimateId,
              id,
              version,
              value.scope,
              amountMinor,
              value.currency || null,
              proposed,
              value.status,
              principal.id,
              mutationKey,
              mutationFingerprint,
            ),
      ...(current
        ? [
            db
              .prepare(
                "INSERT INTO request_operational_estimates(id,request_id,version,scope_text,estimate_amount_minor,currency,proposed_fields_json,status,created_by,mutation_key,mutation_fingerprint) SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE changes()=1",
              )
              .bind(
                estimateId,
                id,
                version,
                value.scope,
                amountMinor,
                value.currency || null,
                proposed,
                value.status,
                principal.id,
                mutationKey,
                mutationFingerprint,
              ),
          ]
        : []),
      db
        .prepare(
          `UPDATE client_service_requests SET status='under_review',updated_at=datetime('now') WHERE id=? AND status='submitted' AND ${guard}`,
        )
        .bind(id, estimateId, mutationKey),
      db
        .prepare(
          `INSERT INTO request_revisions(id,request_id,revision_number,author_type,author_id,action,snapshot_json,note,mutation_key,mutation_fingerprint) SELECT ?,?,COALESCE((SELECT MAX(revision_number)+1 FROM request_revisions WHERE request_id=?),1),'staff',?,'staff_proposal',?,?,?,? WHERE ${guard}`,
        )
        .bind(
          crypto.randomUUID(),
          id,
          id,
          principal.id,
          JSON.stringify({
            estimateId,
            version,
            status: value.status,
            scope: value.scope,
            ...(usesCatalogV2
              ? {}
              : {
                  amount: value.amount ?? null,
                  currency: value.currency ?? null,
                }),
            proposedFields: value.proposedFields ?? null,
          }),
          value.scope,
          mutationKey,
          mutationFingerprint,
          estimateId,
          mutationKey,
        ),
      db
        .prepare(
          `INSERT INTO audit_log(actor_type,actor_id,action,entity_type,entity_id,details_json) SELECT 'staff',?,'client.service_request.estimate_proposed','client_service_request',?,? WHERE ${guard}`,
        )
        .bind(
          principal.id,
          id,
          JSON.stringify({ estimateId, version, status: value.status }),
          estimateId,
          mutationKey,
        ),
      db
        .prepare(
          `INSERT INTO request_admin_audit(request_id,actor_id,action,details_json) SELECT ?,?,'estimate_proposed',? WHERE ${guard}`,
        )
        .bind(
          id,
          principal.id,
          JSON.stringify({ estimateId, version, status: value.status }),
          estimateId,
          mutationKey,
        ),
      ...(value.status === "ready"
        ? [
            db
              .prepare(
                `INSERT OR IGNORE INTO client_portal_notification_outbox(id,request_id,event_type,status_value,recipient_kind,dedupe_key,payload_json) SELECT ?,?,'request_confirmation_requested',NULL,'client_requester',?,? WHERE ${guard}`,
              )
              .bind(
                crypto.randomUUID(),
                id,
                `request_confirmation_requested:${estimateId}:client_requester`,
                JSON.stringify(readyNotificationPayload),
                estimateId,
                mutationKey,
              ),
          ]
        : []),
    ];
  let results: D1Result<unknown>[];
  try {
    results = await db.batch(statements);
  } catch {
    const raced = await db
      .prepare(
        "SELECT id,request_id,version,status,mutation_fingerprint FROM request_operational_estimates WHERE mutation_key=?",
      )
      .bind(mutationKey)
      .first<{
        id: string;
        request_id: string;
        version: number;
        status: string;
        mutation_fingerprint: string;
      }>();
    if (
      raced?.request_id === id &&
      raced.mutation_fingerprint === mutationFingerprint
    )
      return c.json({
        id: raced.id,
        version: raced.version,
        status: raced.status,
        idempotentReplay: true,
      });
    throw new HTTPException(409, {
      message: "This estimate changed. Refresh and try again.",
    });
  }
  if (!results[0]?.meta.changes)
    throw new HTTPException(409, {
      message: "This estimate changed. Refresh and try again.",
    });
  return c.json(
    { id: estimateId, version, status: value.status, idempotentReplay: false },
    201,
  );
});
app.patch("/api/client-service-requests/:id", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "operations.manage");
  const value = await body(c, clientRequestTriageSchema),
    id = c.req.param("id"),
    db = c.env.DELIVERY_DB.withSession("first-primary"),
    request = await db
      .prepare(
        "SELECT id,account_id,project_id,parent_request_id,status FROM client_service_requests WHERE id=?",
      )
      .bind(id)
      .first<{
        id: string;
        account_id: string;
        project_id: string | null;
        parent_request_id: string | null;
        status: string;
      }>();
  if (!request)
    throw new HTTPException(404, { message: "Client request not found" });
  const allowed =
    request.status === "submitted"
      ? ["under_review", "declined"]
      : request.status === "under_review"
        ? ["accepted_pending_pa_linkage", "declined"]
        : request.status === "accepted_linked"
          ? ["completed"]
          : [];
  if (!allowed.includes(value.status))
    throw new HTTPException(409, {
      message: "This client request cannot transition to that status",
    });
  if (
    value.status === "accepted_pending_pa_linkage" &&
    !(await db
      .prepare(
        "SELECT 1 ok FROM request_operational_estimates WHERE request_id=? AND status='accepted'",
      )
      .bind(id)
      .first())
  )
    throw new HTTPException(409, {
      message:
        "The client must accept the current operational estimate before final approval",
    });
  const statusNotificationPayload = await requestNotificationSnapshot(
    db,
    id,
    value.status as ServiceRequestNotificationLifecycle,
    "open_client_portal",
  );
  const transitionKey = crypto.randomUUID(),
    parentHasQuote =
      value.status === "accepted_pending_pa_linkage" &&
      request.parent_request_id
        ? Boolean(
            await db
              .prepare(
                "SELECT 1 ok FROM request_pa_artifacts WHERE request_id=? AND artifact_type='quote' AND superseded_at IS NULL",
              )
              .bind(request.parent_request_id)
              .first(),
          )
        : false,
    guard =
      "EXISTS (SELECT 1 FROM audit_log WHERE actor_id=? AND action='client.service_request.transition_guard' AND entity_id=? AND details_json=?)",
    guardJson = JSON.stringify({ transitionKey }),
    results = await db.batch([
      db
        .prepare(
          "INSERT INTO audit_log(actor_type,actor_id,action,entity_type,entity_id,details_json) SELECT 'staff',?,'client.service_request.transition_guard','client_service_request',?,? WHERE EXISTS (SELECT 1 FROM client_service_requests WHERE id=? AND status=?)",
        )
        .bind(principal.id, id, guardJson, id, request.status),
      db
        .prepare(
          `UPDATE client_service_requests SET status=?,updated_at=datetime('now') WHERE id=? AND status=? AND ${guard}`,
        )
        .bind(value.status, id, request.status, principal.id, id, guardJson),
      ...(parentHasQuote
        ? [
            db
              .prepare(
                `UPDATE request_pa_artifacts SET superseded_at=datetime('now') WHERE request_id=? AND artifact_type='quote' AND superseded_at IS NULL AND ${guard}`,
              )
              .bind(request.parent_request_id, principal.id, id, guardJson),
          ]
        : []),
      db
        .prepare(
          `INSERT OR IGNORE INTO client_portal_notification_outbox(id,request_id,event_type,status_value,recipient_kind,dedupe_key,payload_json) SELECT ?,?,'request_status_changed',?,'client_requester',?,? WHERE ${guard}`,
        )
        .bind(
          crypto.randomUUID(),
          id,
          value.status,
          `request_status_changed:${value.status}:client_requester`,
          JSON.stringify(statusNotificationPayload),
          principal.id,
          id,
          guardJson,
        ),
      db
        .prepare(
          `INSERT INTO audit_log(actor_type,actor_id,action,entity_type,entity_id,details_json) SELECT 'staff',?,'client.service_request.status_changed','client_service_request',?,? WHERE ${guard}`,
        )
        .bind(
          principal.id,
          id,
          JSON.stringify({
            from: request.status,
            to: value.status,
            parentQuoteSuperseded: parentHasQuote,
          }),
          principal.id,
          id,
          guardJson,
        ),
      db
        .prepare(
          `INSERT INTO request_admin_audit(request_id,actor_id,action,details_json) SELECT ?,?,'status_changed',? WHERE ${guard}`,
        )
        .bind(
          id,
          principal.id,
          JSON.stringify({
            from: request.status,
            to: value.status,
            parentQuoteSuperseded: parentHasQuote,
          }),
          principal.id,
          id,
          guardJson,
        ),
      db
        .prepare(
          `INSERT INTO request_revisions(id,request_id,revision_number,author_type,author_id,action,snapshot_json) SELECT ?,?,COALESCE((SELECT MAX(revision_number)+1 FROM request_revisions WHERE request_id=?),1),'staff',?,'status_changed',? WHERE ${guard}`,
        )
        .bind(
          crypto.randomUUID(),
          id,
          id,
          principal.id,
          JSON.stringify({
            from: request.status,
            to: value.status,
            parentQuoteSuperseded: parentHasQuote,
          }),
          principal.id,
          id,
          guardJson,
        ),
    ]);
  if (!results[1]?.meta.changes)
    throw new HTTPException(409, {
      message: "This client request changed. Refresh and try again.",
    });
  c.executionCtx.waitUntil(
    (async () => c.env.OPS_DB.batch([
      await auditStatement(
        c.env,
        c.req.raw,
        principal,
        "client.service_request.status_changed",
        "client_service_request",
        id,
        null,
        { from: request.status, to: value.status },
      ),
    ]))().catch((error) =>
      console.error(
        JSON.stringify({
          event: "secondary_ops_audit_failed",
          requestId: id,
          error: error instanceof Error ? error.message : "unknown",
        }),
      ),
    ),
  );
  return c.json({ id, status: value.status });
});
app.post("/api/client-service-requests/:id/pa-quote", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "operations.manage");
  if (!legacyClientRequestPaQuoteLinkEnabled(c.env))
    throw new HTTPException(404, {
      message: "Legacy Project Alpha quote linkage is not enabled",
    });
  const value = await body(c, paQuoteLinkSchema),
    id = c.req.param("id"),
    db = c.env.DELIVERY_DB.withSession("first-primary");
  const linkageQuery = `SELECT r.id,r.catalog_source_id,r.status,r.project_id,a.project_alpha_client_id,p.project_alpha_project_id,
          a.project_alpha_source_id account_source_id,p.project_alpha_source_id project_source_id,
          __CATALOG_MARKER__ uses_catalog_v2
         FROM client_service_requests r JOIN client_accounts a ON a.id=r.account_id
         LEFT JOIN projects p ON p.id=r.project_id WHERE r.id=?`;
  type LinkageRequest = {
    id: string;
    catalog_source_id: string;
    status: string;
    project_id: string | null;
    project_alpha_client_id: string | null;
    project_alpha_project_id: string | null;
    account_source_id: string | null;
    project_source_id: string | null;
    uses_catalog_v2: number;
  };
  let request: LinkageRequest | null;
  try {
    request = await db.prepare(linkageQuery.replace(
      "__CATALOG_MARKER__",
      "EXISTS(SELECT 1 FROM client_service_request_services service WHERE service.request_id=r.id)",
    )).bind(id).first<LinkageRequest>();
  } catch (error) {
    if (!missingD1SchemaObject(error, "client_service_request_services")) throw error;
    request = await db.prepare(linkageQuery.replace("__CATALOG_MARKER__", "0"))
      .bind(id).first<LinkageRequest>();
  }
  if (!request)
    throw new HTTPException(404, { message: "Client request not found" });
  if (request.catalog_source_id !== PRIMARY_ALPHA_SOURCE_ID)
    throw new HTTPException(409, { message: "This request's catalog source has no configured quote connection" });
  if (Number(request.uses_catalog_v2 || 0) === 1)
    throw new HTTPException(409, {
      message:
        "Catalog-backed requests use the Project Alpha draft public-ID handoff; numeric quote linkage is unavailable",
    });
  if (request.status !== "accepted_pending_pa_linkage")
    throw new HTTPException(409, {
      message: "Accept the client request before linking a Project Alpha quote",
    });
  if (!request.project_alpha_client_id)
    throw new HTTPException(409, {
      message: "This client account is not linked to a Project Alpha client",
    });
  const artifact = await verifyProjectAlphaQuote(c.env, {
    artifactId: value.artifactId,
    clientId: request.project_alpha_client_id,
    projectId: request.project_alpha_project_id,
    accountSourceId: request.account_source_id,
    projectSourceId: request.project_source_id,
  });
  const totalMinor = Math.round(Number(artifact.total) * 100);
  if (!Number.isSafeInteger(totalMinor) || totalMinor < 0)
    throw new HTTPException(502, {
      message: "Project Alpha returned an invalid quote total",
    });
  const fingerprint = await sha256Hex(
      JSON.stringify([
        artifact.id,
        artifact.client_id,
        artifact.project_id,
        artifact.status,
        artifact.document_number,
        artifact.total,
        artifact.currency,
        artifact.updated_at,
      ]),
    ),
    artifactRecordId = crypto.randomUUID(),
    verifiedAt = new Date().toISOString();
  const acceptedNotificationPayload = await requestNotificationSnapshot(
    db,
    id,
    "accepted_linked",
    "open_client_portal",
  );
  const results = await db.batch([
    db
      .prepare(
        "UPDATE client_service_requests SET status='accepted_linked',updated_at=datetime('now') WHERE id=? AND status='accepted_pending_pa_linkage'",
      )
      .bind(id),
    db
      .prepare(
        `INSERT INTO request_pa_artifacts(id,request_id,artifact_type,project_alpha_artifact_id,document_number,artifact_status,total_minor,currency,verification_fingerprint,verified_at,verified_by) SELECT ?,?,'quote',?,?,?,?,?,?,?,? WHERE changes()=1`,
      )
      .bind(
        artifactRecordId,
        id,
        String(artifact.id),
        artifact.document_number,
        artifact.status,
        totalMinor,
        artifact.currency.toUpperCase(),
        fingerprint,
        verifiedAt,
        principal.id,
      ),
    db
      .prepare(
        "INSERT OR IGNORE INTO client_portal_notification_outbox(id,request_id,event_type,status_value,recipient_kind,dedupe_key,payload_json) SELECT ?,?,'request_status_changed','accepted_linked','client_requester','request_status_changed:accepted_linked:client_requester',? WHERE changes()=1",
      )
      .bind(
        crypto.randomUUID(),
        id,
        JSON.stringify(acceptedNotificationPayload),
      ),
    db
      .prepare(
        "INSERT INTO audit_log(actor_type,actor_id,action,entity_type,entity_id,details_json) SELECT 'staff',?,'client.service_request.pa_quote_verified','client_service_request',?,? WHERE changes()=1",
      )
      .bind(
        principal.id,
        id,
        JSON.stringify({
          projectAlphaQuoteId: artifact.id,
          documentNumber: artifact.document_number,
          fingerprint,
        }),
      ),
    db
      .prepare(
        "INSERT INTO request_admin_audit(request_id,actor_id,action,details_json) SELECT ?,?,'pa_quote_verified',? WHERE changes()=1",
      )
      .bind(
        id,
        principal.id,
        JSON.stringify({ projectAlphaQuoteId: artifact.id, fingerprint }),
      ),
    db.prepare(`INSERT INTO request_revisions(id,request_id,revision_number,author_type,author_id,action,snapshot_json)
      SELECT ?,?,COALESCE((SELECT MAX(revision_number)+1 FROM request_revisions WHERE request_id=?),1),'staff',?,'pa_quote_linked',? WHERE changes()=1`)
      .bind(crypto.randomUUID(),id,id,principal.id,JSON.stringify({projectAlphaQuoteId:artifact.id,documentNumber:artifact.document_number,status:artifact.status})),
  ]);
  if (!results[0]?.meta.changes)
    throw new HTTPException(409, {
      message: "This client request changed. Refresh and try again.",
    });
  c.executionCtx.waitUntil((async()=>c.env.OPS_DB.batch([
    await auditStatement(
      c.env,
      c.req.raw,
      principal,
      "client.service_request.pa_quote_verified",
      "client_service_request",
      id,
      null,
      {
        projectAlphaQuoteId: artifact.id,
        documentNumber: artifact.document_number,
      },
    ),
  ]))().catch(error=>console.error(JSON.stringify({event:"secondary_ops_audit_failed",requestId:id,error:error instanceof Error?error.message:"unknown"}))));
  return c.json({
    id,
    status: "accepted_linked",
    quote: {
      documentNumber: artifact.document_number,
      total: Number(artifact.total),
      currency: artifact.currency,
      verifiedAt,
    },
  });
});
app.post("/api/tasks", () => managedInProjectAlpha());
app.patch("/api/tasks/:id", () => managedInProjectAlpha());

app.get("/api/calendar", async (c) => {
  const principal = c.get("principal"),
    administrator = c.get("administrator");
  await requirePermission(c.env, principal, "operations.view");
  const [scope, allOperations] = await Promise.all([
    visibilityScope(c.env, principal, administrator, "operations.view"),
    hasExplicitAllOperations(c.env, principal, administrator),
  ]);
  const where = paCalendarFilter(
    scope,
    principal,
    administrator,
    "e",
    allOperations,
  );
  const result = await c.env.OPS_DB.prepare(
    `SELECT e.*,p.name project_name FROM pa_calendar_events e LEFT JOIN pa_projects p ON p.id=e.project_id WHERE ${where.sql} ORDER BY e.start_at LIMIT 500`,
  )
    .bind(...where.values)
    .all();
  return c.json({ events: result.results });
});

app.get("/api/airspace/tfrs", async (c) => {
  const principal = c.get("principal");
  await requirePermission(c.env, principal, "airspace.view");
  const operationFilter = await paScopeWhere(
    c.env,
    principal,
    c.get("administrator"),
    "operations.view",
    "o",
    "operation",
  );
  return c.json(await airspaceView(c.env, operationFilter));
});
app.get("/api/delivery/folders", async (c) =>
  c.json(
    await listDeliveryFolder(
      c.env,
      c.get("principal"),
      c.req.query("prefix") || "",
      c.req.query("cursor"),
    ),
  ),
);
app.get("/api/delivery/folders/media", async (c) =>
  c.json(
    await listDeliveryFolderMedia(
      c.env,
      c.get("principal"),
      c.req.query("prefix") || "",
      c.req.query("cursor"),
    ),
  ),
);
app.get("/api/delivery/search", async (c) =>
  c.json(await searchDeliveryItems(
    c.env,
    c.get("principal"),
    c.req.query("q") || "",
    c.req.query("cursor"),
  )),
);
app.get("/api/delivery/access-revision", async (c) =>
  c.json({ revision: await deliveryBrowseRevision(c.env, c.get("principal")) }),
);
app.get("/api/delivery/thumbnail-queue", async (c) => {
  // The aggregate is operational telemetry, so keep it restricted to global
  // Operations administrators rather than exposing work volume across scopes.
  if (!c.get("administrator")) throw new HTTPException(404, { message: "Not found" });
  return c.json(await thumbnailQueueSummary(c.env, c.get("principal")));
});
app.get("/api/delivery/folders/locations", async (c) =>
  c.json(await listDeliveryFolderLocations(
    c.env,
    c.get("principal"),
    c.req.query("prefix") || "",
  )),
);
app.get("/api/delivery/folders/location-assets/:assetRef", async (c) =>
  c.json(await resolveDeliveryLocationAsset(
    c.env,
    c.get("principal"),
    c.req.query("prefix") || "",
    c.req.param("assetRef"),
  )),
);
app.get("/api/delivery/shares", async (c) => {
  const limitValue=c.req.query("limit");
  const limit=limitValue===undefined?undefined:/^\d+$/.test(limitValue)?Number(limitValue):Number.NaN;
  return c.json(await listDeliveryShares(c.env,c.get("principal"),{
    q:c.req.query("q"),
    prefix:c.req.query("prefix"),
    folderScope:c.req.query("folderScope") as "tree"|"exact"|undefined,
    cursor:c.req.query("cursor"),
    limit,
  }));
});
app.get("/api/delivery/trash", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "delivery.delete");
  return c.json({ items: await listTrash(c.env) });
});
app.post("/api/delivery/trash/:id/restore", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "delivery.delete");
  await restoreTombstone(c.env, principal, c.req.param("id"));
  return c.json({ success: true });
});
app.get("/api/delivery/shares/active", async (c) => {
  const prefix = c.req.query("prefix");
  if (!prefix) throw new HTTPException(400, { message: "prefix is required" });
  return c.json({
    share: await getActiveDeliveryShare(c.env, c.get("principal"), prefix, c.req.query("itemRef")),
  });
});
app.get("/api/delivery/share-recipients", async (c) => {
  const prefixValue = c.req.query("prefix") || "";
  const query = c.req.query("q") || "";
  if (!prefixValue) throw new HTTPException(400, { message: "prefix is required" });
  const prefix = normalizePrefix(prefixValue);
  await authorizeSharePrefix(c.env, c.get("principal"), prefix);
  return c.json(await searchShareRecipients(c.env, prefix, query));
});
app.post("/api/delivery/shares", async (c) => {
  const value = await c.req.json();
  return c.json(
    {
      share: await createDeliveryShare(
        c.env,
        c.req.raw,
        c.get("principal"),
        value,
        c.req.header("Idempotency-Key") || "",
      ),
    },
    201,
  );
});
app.delete("/api/delivery/shares/:id", async (c) => {
  await revokeDeliveryShare(
    c.env,
    c.req.raw,
    c.get("principal"),
    c.req.param("id"),
  );
  return c.json({ success: true });
});
app.patch("/api/delivery/items/:itemRef/display-name", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "delivery.rename");
  const key = await authorizeItem(c.env, principal, c.req.param("itemRef"));
  const value = await body(
    c,
    z.object({ displayName: z.string().min(1).max(160) }),
  );
  const alias = await upsertAlias(c.env, principal, key, value.displayName);
  await c.env.OPS_DB.batch([
    await auditStatement(
      c.env,
      c.req.raw,
      principal,
      "delivery.alias.updated",
      "file",
      alias.physical_key,
      null,
      { displayName: alias.display_name },
    ),
  ]);
  return c.json({ alias });
});
app.delete("/api/delivery/items/:itemRef/display-name", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "delivery.rename");
  const authorized = await authorizeItem(
    c.env,
    principal,
    c.req.param("itemRef"),
  );
  const key = await resolveAliasKey(c.env, authorized);
  await deleteAlias(c.env, key);
  await c.env.OPS_DB.batch([
    await auditStatement(
      c.env,
      c.req.raw,
      principal,
      "delivery.alias.deleted",
      "file",
      key,
      null,
    ),
  ]);
  return c.json({ success: true });
});
app.post("/api/delivery/items/:itemRef/source/delete-preview", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "delivery.delete");
  await authorizeItem(c.env, principal, c.req.param("itemRef"));
  return c.json(await previewSourceDelete(c.env, c.req.param("itemRef")));
});
app.delete("/api/delivery/items/:itemRef/source", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "delivery.delete");
  await authorizeItem(c.env, principal, c.req.param("itemRef"));
  const value = await body(
    c,
    z.object({ confirmation: z.string().min(1).max(160) }),
  );
  return c.json({
    deleted: await executeSourceDelete(
      c.env,
      principal,
      c.req.param("itemRef"),
      value.confirmation,
    ),
  });
});

async function opsFile(
  c: any,
  disposition: "inline" | "attachment",
  raw = false,
): Promise<Response> {
  const key = await authorizeItem(
    c.env,
    c.get("principal"),
    c.req.param("itemRef"),
  );
  const kind = mediaKind(key);
  if (
    disposition === "inline" &&
    !["image", "video", "audio", "pdf", "text"].includes(kind)
  )
    throw new HTTPException(415, { message: "Preview unavailable" });
  if (!raw && disposition === "inline" && kind === "pdf")
    return servePdfSourceFile(c.env.DATA_BUCKET, key, c.req);
  if (!raw && disposition === "inline" && kind === "video")
    throw new HTTPException(409, {
      message: "Video preview uses Stream or the original source",
    });
  return serveSourceFile(c.env.DATA_BUCKET, key, c.req, disposition);
}
app.on(["GET", "HEAD"], "/api/delivery/items/:itemRef/preview", (c) =>
  opsFile(c, "inline"),
);
app.on(["GET", "HEAD"], "/api/delivery/items/:itemRef/download", (c) =>
  opsFile(c, "attachment"),
);
app.on(["GET", "HEAD"], "/api/delivery/items/:itemRef/source", (c) =>
  opsFile(c, "inline", true),
);
app.on(["GET", "HEAD"], "/api/delivery/items/:itemRef/pdf", async (c) =>
  servePdfSourceFile(
    c.env.DATA_BUCKET,
    await authorizeItem(c.env, c.get("principal"), c.req.param("itemRef")),
    c.req,
  ),
);
app.on(["GET", "HEAD"], "/api/delivery/items/:itemRef/thumbnail", async (c) => {
  const key = await authorizeItem(
    c.env,
    c.get("principal"),
    c.req.param("itemRef"),
  );
  const source = await c.env.DATA_BUCKET.head(key);
  if (!source||isMovedSourceMarker(source)) throw new HTTPException(404,{message:"File not found"});
  if (!thumbnailSourceEligible(key, source.size, source.httpMetadata?.contentType)) {
    return c.json({ state: "not_applicable" }, 409);
  }
  const thumbnail = await getThumbnailForAuthorizedSource(c.env, key, source);
  if (thumbnail.state !== "ready") return c.json({ state: thumbnail.state, errorCode: thumbnail.errorCode }, 409);
  const headers = new Headers({
    "Content-Type": "image/webp",
    "Content-Disposition": "inline",
    "Content-Length": String(thumbnail.object.size),
    "Cache-Control": "private, no-store",
    "ETag": thumbnail.object.httpEtag,
    "X-Content-Type-Options": "nosniff",
  });
  return new Response(c.req.method === "HEAD" ? null : thumbnail.object.body, { headers });
});
registerR2CrudRoutes(app);
registerDropboxImportRoutes(app);
app.route("/api/delivery/incoming-link", createIncomingStaffRouter());
app.post("/api/delivery/items/:itemRef/stream-ticket", async (c) => {
  const key = await authorizeItem(
    c.env,
    c.get("principal"),
    c.req.param("itemRef"),
  );
  if (mediaKind(key) !== "video")
    throw new HTTPException(415, { message: "Stream preview unavailable" });
  const row = await c.env.DELIVERY_DB.withSession("first-primary")
    .prepare("SELECT stream_uid,stream_status FROM file_index WHERE r2_key=?")
    .bind(key)
    .first<{ stream_uid: string | null; stream_status: string | null }>();
  if (
    row?.stream_status !== "ready" ||
    !row.stream_uid ||
    !c.env.STREAM_CUSTOMER_CODE
  )
    throw new HTTPException(404, { message: "Video preview unavailable" });
  const token = await c.env.STREAM.video(row.stream_uid).generateToken();
  return c.json({
    url: `https://customer-${c.env.STREAM_CUSTOMER_CODE}.cloudflarestream.com/${token}/iframe?autoplay=true&muted=true`,
    expiresIn: 3600,
  });
});

const globalOwnerSql = (staff: string) => `(EXISTS(SELECT 1 FROM staff_role_assignments owner_assignment WHERE owner_assignment.staff_id=${staff}.id
        AND owner_assignment.role_id='role-owner' AND owner_assignment.scope='global')
       OR EXISTS(SELECT 1 FROM local_staff_role_assignments owner_assignment WHERE owner_assignment.staff_id=${staff}.id
        AND owner_assignment.role_id='role-owner' AND owner_assignment.scope='global'))`;
const FIXED_PROTECTED_OWNER_ID = "staff-beau-koltz";
// Single decision shared by the access-controls PUT and the roster flag.
// Any global owner (either role table) is protected whatever its sync flag, and
// every sync_protected row (including Ops-native hires) stays out of this
// legacy global override writer.
function staffAccessControlsDecision(
  target: { id: string; status: string; sync_protected: number; any_owner_role: number },
  principalId: string,
): "ok" | "missing" | "self" | "protected" {
  if (!["active", "inactive"].includes(target.status)) return "missing";
  if (target.id === principalId) return "self";
  if (target.id === FIXED_PROTECTED_OWNER_ID || target.any_owner_role) return "protected";
  if (target.sync_protected) return "protected";
  return "ok";
}
// The same decision as SQL, evaluated inside the write batch so a role, link or
// status change after the read cannot slip through. Binds: target id, principal id, fixed owner id.
const staffAccessControlsEditableSql = `EXISTS(SELECT 1 FROM staff_users staff WHERE staff.id=?
  AND staff.status IN ('active','inactive') AND staff.id<>? AND staff.id<>?
  AND NOT ${globalOwnerSql("staff")}
  AND coalesce(staff.sync_protected,0)=0)`;

app.get("/api/team/staff", async (c) => {
  const principal = c.get("principal"),
    administrator = c.get("administrator");
  await requirePermission(c.env, principal, "team.view");
  const scope = await sqlScope(c.env, principal, "team.view"),
    conditions: string[] = [],
    values: unknown[] = [];
  if (!scope.global) {
    const divisions = scope.divisions.filter(
      (id) => !scope.deniedDivisions.includes(id),
    );
    if (!divisions.length) return c.json({ staff: [], can_manage_staff: false });
    conditions.push(
      `EXISTS (SELECT 1 FROM staff_divisions visible_staff_division WHERE visible_staff_division.staff_id=s.id AND visible_staff_division.division_id IN (${placeholders(divisions)}))`,
    );
    values.push(...divisions);
  }
  if (scope.deniedDivisions.length) {
    conditions.push(
      `NOT EXISTS (SELECT 1 FROM staff_divisions denied_staff_division WHERE denied_staff_division.staff_id=s.id AND denied_staff_division.division_id IN (${placeholders(scope.deniedDivisions)}))`,
    );
    values.push(...scope.deniedDivisions);
  }
  const where = conditions.length ? conditions.join(" AND ") : "1=1";
  // Same gate as PUT /api/admin/staff/:id/access-controls (administrator + global roles.manage).
  const rolesManageScope = administrator ? await sqlScope(c.env, principal, "roles.manage") : null;
  const canManageAccess = Boolean(rolesManageScope?.global && !rolesManageScope.deniedGlobal);
  // Same gate as POST/PATCH /api/admin/staff: also false once the native cutover switch is on.
  const canManageStaff = canManageAccess && await legacyStaffPreCutover(c.env.OPS_DB.withSession("first-primary"));
  const viewerIsOwner = canManageStaff && await legacyStaffActorIsOwner(c.env.OPS_DB.withSession("first-primary"), principal.id);
  const result = await c.env.OPS_DB.prepare(
    `SELECT s.id,s.email,s.display_name,s.status,s.last_seen_at,s.updated_at,s.provisioning_source,s.sync_protected,
      ${nativeLifecycleSql("s")} native_lifecycle, ${anyGlobalAdministratorRoleSql("s")} administrator_role,
      (EXISTS(SELECT 1 FROM staff_role_assignments owner_assignment WHERE owner_assignment.staff_id=s.id
        AND owner_assignment.role_id='role-owner' AND owner_assignment.scope='global')
       OR EXISTS(SELECT 1 FROM local_staff_role_assignments owner_assignment WHERE owner_assignment.staff_id=s.id
        AND owner_assignment.role_id='role-owner' AND owner_assignment.scope='global')) owner_role,
      GROUP_CONCAT(DISTINCT d.name) divisions,GROUP_CONCAT(DISTINCT r.name) roles,(SELECT GROUP_CONCAT(permission_key) FROM (SELECT rp.permission_key FROM staff_role_assignments inherited_assignment JOIN role_permissions rp ON rp.role_id=inherited_assignment.role_id WHERE inherited_assignment.staff_id=s.id UNION SELECT rp.permission_key FROM local_staff_role_assignments local_assignment JOIN role_permissions rp ON rp.role_id=local_assignment.role_id WHERE local_assignment.staff_id=s.id)) inherited_permissions,GROUP_CONCAT(DISTINCT CASE WHEN po.effect='allow' AND po.scope='global' THEN po.permission_key END) direct_allows,GROUP_CONCAT(DISTINCT CASE WHEN po.effect='deny' AND po.scope='global' THEN po.permission_key END) global_denies FROM staff_users s LEFT JOIN staff_divisions sd ON sd.staff_id=s.id LEFT JOIN divisions d ON d.id=sd.division_id LEFT JOIN staff_role_assignments a ON a.staff_id=s.id LEFT JOIN roles r ON r.id=a.role_id LEFT JOIN staff_permission_overrides po ON po.staff_id=s.id WHERE ${where} GROUP BY s.id ORDER BY s.display_name`,
  )
    .bind(...values)
    .all<any>();
  return c.json({
    staff: result.results.map((row) => {
      const { inherited_permissions, direct_allows, global_denies, owner_role, native_lifecycle, administrator_role, ...roster } =
        row;
      return administrator
        ? {
            ...roster,
            owner_role: Boolean(owner_role),
            // Same decision as PATCH /api/admin/staff/:id (create uses can_manage_staff).
            profile_editable:
              canManageStaff &&
              legacyStaffProfileDecision(
                { id: row.id, status: row.status, sync_protected: Number(row.sync_protected),
                  any_owner_role: Number(owner_role), native_lifecycle: Number(native_lifecycle) },
                principal.id,
              ) === "ok",
            // Same rule as the PATCH reactivation check: an inactive administrator needs an owner to reactivate.
            reactivate_requires_owner: row.status === "inactive" && Boolean(administrator_role) && !viewerIsOwner,
            access_controls_editable:
              canManageAccess &&
              staffAccessControlsDecision(
                { id: row.id, status: row.status, sync_protected: Number(row.sync_protected),
                  any_owner_role: Number(owner_role) },
                principal.id,
              ) === "ok",
            localControls: effectiveStaffAccessControls({
              inheritedPermissions: inherited_permissions,
              directAllows: direct_allows,
              globalDenies: global_denies,
            }),
          }
        : (({ updated_at: _updatedAt, ...visible }) => visible)(roster);
    }),
    can_manage_staff: canManageStaff,
  });
});

app.put("/api/admin/staff/:id/access-controls", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "roles.manage");
  const value = await body(c, staffAccessSchema);
  const target = await c.env.OPS_DB.prepare(
    `SELECT staff.id,staff.email,staff.status,staff.sync_protected,
      EXISTS(SELECT 1 FROM staff_role_assignments assignment WHERE assignment.staff_id=staff.id
        AND assignment.role_id='role-owner' AND assignment.scope='global') owner_role,
      ${globalOwnerSql("staff")} any_owner_role
      FROM staff_users staff WHERE staff.id=?`,
  )
    .bind(c.req.param("id"))
    .first<{
      id: string;
      email: string;
      status: string;
      sync_protected: number;
      owner_role: number;
      any_owner_role: number;
    }>();
  const decision = target ? staffAccessControlsDecision(target, principal.id) : "missing";
  if (!target || decision === "missing")
    throw new HTTPException(404, { message: "Staff member not found" });
  if (decision === "self")
    throw new HTTPException(409, {
      message: "Administrators cannot change their own access controls",
    });
  if (decision === "protected")
    throw new HTTPException(409, {
      message: "Protected staff access controls cannot be changed",
    });
  if (value.viewerStoragePurge && !target.owner_role)
    throw new HTTPException(403, {
      message: "Permanent Viewer storage purge is restricted to a global owner",
    });
  // First statement of the atomic batch: json('') raises when the target is no
  // longer editable, which aborts and rolls back every write below.
  const statements = [
    c.env.OPS_DB.prepare(
      `SELECT CASE WHEN ${staffAccessControlsEditableSql} THEN 1 ELSE json('') END guard`,
    ).bind(target.id, principal.id, FIXED_PROTECTED_OWNER_ID),
  ] as ReturnType<Env["OPS_DB"]["prepare"]>[];
  for (const [control, permissions] of Object.entries(
    STAFF_ACCESS_CONTROLS,
  ) as [StaffAccessControl, readonly Permission[]][]) {
    for (const permission of permissions) {
      const effect = staffAccessControlEffect(value[control]);
      statements.push(
        c.env.OPS_DB.prepare(
          "DELETE FROM staff_permission_overrides WHERE staff_id=? AND permission_key=? AND scope='global'",
        ).bind(target.id, permission),
      );
      statements.push(
        c.env.OPS_DB.prepare(
          "INSERT INTO staff_permission_overrides(id,staff_id,permission_key,effect,scope,division_id,scope_key,created_by) VALUES(?,?,?,?, 'global',NULL,'global',?)",
        ).bind(
          `staff-control-${target.id}-${permission}`,
          target.id,
          permission,
          effect,
          principal.id,
        ),
      );
    }
  }
  statements.push(
    await auditStatement(
      c.env,
      c.req.raw,
      principal,
      "staff.access_controls.updated",
      "staff",
      target.id,
      null,
      { controls: value, email: target.email },
    ),
  );
  try {
    await c.env.OPS_DB.batch(statements);
  } catch (error) {
    const editable = await c.env.OPS_DB.prepare(`SELECT ${staffAccessControlsEditableSql} editable`)
      .bind(target.id, principal.id, FIXED_PROTECTED_OWNER_ID)
      .first<{ editable: number }>();
    if (editable && !editable.editable)
      throw new HTTPException(409, {
        message: "Protected staff access controls cannot be changed",
      });
    throw error;
  }
  return c.json({ success: true, controls: value });
});
// Legacy staff create + name/status edit (pre-cutover staff system). Same gate as the
// access-controls PUT: administrator (middleware) + global roles.manage with deny precedence,
// rechecked for the actor inside the write batch. Both routes refuse once the native cutover
// switch is on. Profile edits also refuse every row that belongs to the native lifecycle
// (admission, profile or native onboarding provenance); those change only through native routes.
function legacyStaffProfileDecision(
  target: { id: string; status: string; sync_protected: number; any_owner_role: number; native_lifecycle: number },
  principalId: string,
): "ok" | "missing" | "self" | "protected" | "native" {
  const base = staffAccessControlsDecision(target, principalId);
  if (base !== "ok") return base;
  return target.native_lifecycle ? "native" : "ok";
}
// Binds: target id, principal id, fixed owner id.
const legacyStaffProfileEditableSql = `EXISTS(SELECT 1 FROM staff_users staff WHERE staff.id=?
  AND staff.status IN ('active','inactive') AND staff.id<>? AND staff.id<>?
  AND NOT ${globalOwnerSql("staff")}
  AND coalesce(staff.sync_protected,0)=0
  AND NOT ${nativeLifecycleSql("staff")})`;
const LEGACY_STAFF_COMMAND_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
// ASCII only, one @, no spaces, at least one dot in the domain.
const LEGACY_STAFF_EMAIL = /^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/u;
const legacyStaffDisplayName = z.string().trim().min(1, "Name is required").max(200, "Name is too long")
  .refine((value) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value), "Name contains invalid characters");
const legacyStaffCreateSchema = z.object({
  commandId: z.string().regex(LEGACY_STAFF_COMMAND_ID, "commandId must be a lower-case UUID v4"),
  displayName: legacyStaffDisplayName,
  email: z.string().max(254, "Email is too long").transform((value) => value.trim().toLowerCase())
    .refine((value) => value.length >= 6 && value.length <= 254 && LEGACY_STAFF_EMAIL.test(value), "A valid email is required"),
}).strict();
const legacyStaffEditSchema = z.object({
  expectedUpdatedAt: z.string().min(1).max(64),
  displayName: legacyStaffDisplayName.optional(),
  status: z.enum(["active", "inactive"]).optional(),
}).strict().refine((value) => value.displayName !== undefined || value.status !== undefined, "Nothing to change");
const LEGACY_STAFF_FORBIDDEN_KEYS = ["email", "role", "roles", "roleId", "role_id", "roleIds", "owner", "accessSubject", "syncProtected"];
function parseLegacyStaffBody<T>(value: unknown, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new HTTPException(400, { message: parsed.error.issues.map((issue) => issue.message).join("; ") });
  return parsed.data;
}
async function legacyStaffJson(c: any): Promise<unknown> {
  return c.req.json().catch(() => {
    throw new HTTPException(400, { message: "Request body must be JSON" });
  });
}
type LegacyStaffRow = { id: string; email: string; display_name: string; status: string; updated_at: string };
const legacyStaffDto = (row: LegacyStaffRow) => ({ id: row.id, email: row.email, display_name: row.display_name,
  status: row.status, updated_at: row.updated_at });
class LegacyStaffCutoverActive extends Error {}
// Owner decision: reactivating a row that holds a global admin/owner role needs a global owner actor.
class LegacyStaffOwnerRequired extends Error {}
const legacyStaffOwnerRequiredResponse = (c: any) => c.json({ error: "Only an owner can reactivate an administrator",
  code: "owner_required_to_reactivate_admin" }, 409);
async function legacyStaffActorIsOwner(db: D1DatabaseSession, principalId: string): Promise<boolean> {
  return (await db.prepare(`SELECT 1 ok FROM staff_role_assignments WHERE staff_id=? AND role_id='role-owner' AND scope='global' LIMIT 1`)
    .bind(principalId).first("ok")) === 1;
}
// A pre-0225 schema (no control table) is pre-cutover, as in auth.ts; any value other than 0 is cutover.
async function legacyStaffControlTable(db: D1DatabaseSession): Promise<boolean> {
  let enabled: unknown;
  try { enabled = await db.prepare("SELECT enabled FROM native_staff_access_reconciliation WHERE singleton=1").first("enabled"); }
  catch (error) {
    if (error instanceof Error && error.message.includes("no such table: native_staff_access_reconciliation")) return false;
    throw error;
  }
  if (enabled !== 0) throw new LegacyStaffCutoverActive();
  return true;
}
async function legacyStaffPreCutover(db: D1DatabaseSession): Promise<boolean> {
  try { await legacyStaffControlTable(db); return true; }
  catch (error) { if (error instanceof LegacyStaffCutoverActive) return false; throw error; }
}
const legacyStaffCutoverResponse = (c: any) => c.json({ error: "Staff are managed by employee management in this environment",
  code: "native_cutover_active" }, 409);
// Binds: actor id (the cutover clause has no binds).
const legacyStaffAuthoritySql = (controlTablePresent: boolean) => `${legacyStaffActorSql} AND ${legacyStaffPreCutoverSql(controlTablePresent)}`;
// After a failed batch: classify a cutover or a lost actor authority before anything else.
async function legacyStaffAuthorityFailure(db: D1DatabaseSession, principalId: string): Promise<void> {
  await legacyStaffControlTable(db);
  const actor = await db.prepare(`SELECT ${legacyStaffActorSql} ok`).bind(principalId).first("ok");
  if (actor !== 1) throw new HTTPException(403, { message: "Global roles.manage permission required" });
}

app.post("/api/admin/staff", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "roles.manage");
  const value = parseLegacyStaffBody(await legacyStaffJson(c), legacyStaffCreateSchema);
  const id = `staff-local-${value.commandId}`;
  const db = c.env.OPS_DB.withSession("first-primary");
  // A retried command returns its original result; any other use of the same id is a conflict.
  const replay = async () => {
    const row = await db.prepare("SELECT id,email,display_name,status,updated_at FROM staff_users WHERE id=?")
      .bind(id).first<LegacyStaffRow>();
    if (!row) return null;
    const original = await db.prepare(`SELECT 1 ok FROM audit_events WHERE action='staff.created' AND entity_type='staff'
      AND entity_id=? AND actor_id=? AND json_extract(details_json,'$.commandId')=? AND json_extract(details_json,'$.email')=?
      AND json_extract(details_json,'$.displayName')=? LIMIT 1`)
      .bind(id, principal.id, value.commandId, value.email, value.displayName).first("ok");
    if (original !== 1 || row.email !== value.email)
      throw new HTTPException(409, { message: "This command was already used for a different request" });
    return c.json({ success: true, replayed: true, staff: legacyStaffDto(row) }, 200);
  };
  const conflict = async () => {
    const existing = await db.prepare(`SELECT
        EXISTS(SELECT 1 FROM staff_users WHERE email=? COLLATE NOCASE) staff,
        EXISTS(SELECT 1 FROM staff_login_bindings WHERE status='active' AND login_email=? COLLATE NOCASE) alias,
        ${nativeReservedEmailSql} native`)
      .bind(value.email, value.email, value.email, value.email).first<{ staff: number; alias: number; native: number }>();
    if (existing?.staff) throw new HTTPException(409, { message: "A staff member with this email already exists" });
    if (existing?.alias) throw new HTTPException(409, { message: "This email is already a sign-in email for another staff member" });
    if (existing?.native) throw new HTTPException(409, { message: "This email is reserved by employee onboarding" });
  };
  try {
    const controlTable = await legacyStaffControlTable(db);
    const replayed = await replay();
    if (replayed) return replayed;
    await conflict();
    try {
      await c.env.OPS_DB.batch([
        c.env.OPS_DB.prepare(`SELECT CASE WHEN ${legacyStaffAuthoritySql(controlTable)} AND NOT ${nativeReservedEmailSql}
          THEN 1 ELSE json('') END guard`).bind(principal.id, value.email, value.email),
        c.env.OPS_DB.prepare(`INSERT INTO staff_users(id,email,display_name,access_subject,project_alpha_user_id,status,
          provisioning_source,sync_protected,updated_at) VALUES(?,?,?,NULL,NULL,'active','local',0,strftime('%Y-%m-%d %H:%M:%f','now'))`)
          .bind(id, value.email, value.displayName),
        await auditStatement(c.env, c.req.raw, principal, "staff.created", "staff", id, null,
          { commandId: value.commandId, email: value.email, displayName: value.displayName, status: "active" }),
      ]);
    } catch (error) {
      await legacyStaffAuthorityFailure(db, principal.id);
      const again = await replay();
      if (again) return again;
      await conflict();
      if (error instanceof Error && error.message.includes("staff_login_identity_collision"))
        throw new HTTPException(409, { message: "This email is already a sign-in email for another staff member" });
      throw error;
    }
  } catch (error) {
    if (error instanceof LegacyStaffCutoverActive) return legacyStaffCutoverResponse(c);
    throw error;
  }
  const created = await db.prepare("SELECT id,email,display_name,status,updated_at FROM staff_users WHERE id=?")
    .bind(id).first<LegacyStaffRow>();
  return c.json({ success: true, replayed: false, staff: legacyStaffDto(created!) }, 201);
});

app.patch("/api/admin/staff/:id", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "roles.manage");
  const raw = await legacyStaffJson(c);
  if (raw && typeof raw === "object" && !Array.isArray(raw)
    && LEGACY_STAFF_FORBIDDEN_KEYS.some((key) => Object.hasOwn(raw, key)))
    throw new HTTPException(400, { message: "Only the name and status can be changed here" });
  const value = parseLegacyStaffBody(raw, legacyStaffEditSchema);
  try {
    return await legacyStaffEdit(c, c.env.OPS_DB.withSession("first-primary"), principal, value);
  } catch (error) {
    if (error instanceof LegacyStaffCutoverActive) return legacyStaffCutoverResponse(c);
    if (error instanceof LegacyStaffOwnerRequired) return legacyStaffOwnerRequiredResponse(c);
    throw error;
  }
});
async function legacyStaffEdit(c: any, db: D1DatabaseSession, principal: StaffPrincipal,
  value: z.infer<typeof legacyStaffEditSchema>) {
  const controlTable = await legacyStaffControlTable(db);
  const readTarget = () => db.prepare(
    `SELECT staff.id,staff.email,staff.display_name,staff.status,staff.updated_at,staff.sync_protected,
      ${globalOwnerSql("staff")} any_owner_role, ${nativeLifecycleSql("staff")} native_lifecycle
      FROM staff_users staff WHERE staff.id=?`,
  ).bind(c.req.param("id")).first<LegacyStaffRow & { sync_protected: number; any_owner_role: number; native_lifecycle: number }>();
  const target = await readTarget();
  const refuse = (decision: ReturnType<typeof legacyStaffProfileDecision>) => {
    if (decision === "missing") throw new HTTPException(404, { message: "Staff member not found" });
    if (decision === "self") throw new HTTPException(409, { message: "Administrators cannot change their own profile here" });
    if (decision === "protected") throw new HTTPException(409, { message: "Protected staff profiles cannot be changed" });
    if (decision === "native") throw new HTTPException(409, { message: "This staff member is managed by employee management" });
  };
  if (!target) throw new HTTPException(404, { message: "Staff member not found" });
  refuse(legacyStaffProfileDecision(target, principal.id));
  const displayName = value.displayName ?? target.display_name, status = value.status ?? target.status;
  // An exact repeat of an applied edit is harmless: it reports the current row and writes nothing.
  if (displayName === target.display_name && status === target.status)
    return c.json({ success: true, unchanged: true, staff: legacyStaffDto(target) });
  const stale = () => new HTTPException(409, { message: "This staff member changed since it was loaded. Reload and try again." });
  if (target.updated_at !== value.expectedUpdatedAt) throw stale();
  const deactivating = status === "inactive" && target.status === "active";
  const reactivating = status === "active" && target.status === "inactive";
  const lastAdministrator = async () => deactivating && (await db.prepare(`SELECT ${legacyStaffAnotherAdministratorSql} ok`)
    .bind(target.id, target.id).first("ok")) !== 1;
  const lastAdministratorError = () => new HTTPException(409, { message: "The last active administrator cannot be deactivated" });
  if (await lastAdministrator()) throw lastAdministratorError();
  const reactivationRefused = async () => reactivating && (await db.prepare(`SELECT ${legacyStaffReactivationAllowedSql} ok`)
    .bind(target.id, principal.id).first("ok")) !== 1;
  if (await reactivationRefused()) throw new LegacyStaffOwnerRequired();
  const statements = [
    // Atomic guard: json('') raises and rolls back the batch when the actor lost authority, the
    // cutover switch turned on, the row became protected/native, the version changed, or
    // deactivation would leave no administrator.
    c.env.OPS_DB.prepare(`SELECT CASE WHEN ${legacyStaffAuthoritySql(controlTable)} AND ${legacyStaffProfileEditableSql}
        AND EXISTS(SELECT 1 FROM staff_users versioned WHERE versioned.id=? AND versioned.updated_at=?)
        AND (? = 0 OR ${legacyStaffAnotherAdministratorSql})
        AND (? = 0 OR ${legacyStaffReactivationAllowedSql})
      THEN 1 ELSE json('') END guard`)
      .bind(principal.id, target.id, principal.id, FIXED_PROTECTED_OWNER_ID, target.id, value.expectedUpdatedAt,
        deactivating ? 1 : 0, target.id, target.id, reactivating ? 1 : 0, target.id, principal.id),
    c.env.OPS_DB.prepare(`UPDATE staff_users SET display_name=?,status=?,updated_at=strftime('%Y-%m-%d %H:%M:%f','now')
      WHERE id=? AND updated_at=?`).bind(displayName, status, target.id, value.expectedUpdatedAt),
  ] as ReturnType<Env["OPS_DB"]["prepare"]>[];
  if (displayName !== target.display_name)
    statements.push(await auditStatement(c.env, c.req.raw, principal, "staff.profile.updated", "staff", target.id, null,
      { email: target.email, from: { displayName: target.display_name }, to: { displayName } }));
  if (status !== target.status)
    statements.push(await auditStatement(c.env, c.req.raw, principal, "staff.status.changed", "staff", target.id, null,
      { email: target.email, from: { status: target.status }, to: { status } }));
  try {
    await c.env.OPS_DB.batch(statements);
  } catch (error) {
    await legacyStaffAuthorityFailure(db, principal.id);
    const current = await readTarget();
    if (!current) throw new HTTPException(404, { message: "Staff member not found" });
    refuse(legacyStaffProfileDecision(current, principal.id));
    if (current.updated_at !== value.expectedUpdatedAt) throw stale();
    if (await lastAdministrator()) throw lastAdministratorError();
    if (await reactivationRefused()) throw new LegacyStaffOwnerRequired();
    if (error instanceof Error && error.message.includes("staff_login_identity_collision"))
      throw new HTTPException(409, { message: "This staff member's email or sign-in is also an active alternate sign-in" });
    throw error;
  }
  const updated = await readTarget();
  // Reactivation restores everything the row kept (roles, overrides, alternate sign-ins); report it.
  const retained = reactivating ? await db.prepare(`SELECT
      (SELECT count(*) FROM staff_role_assignments WHERE staff_id=?) + (SELECT count(*) FROM local_staff_role_assignments WHERE staff_id=?) roles,
      (SELECT count(*) FROM staff_permission_overrides WHERE staff_id=?) overrides,
      (SELECT count(*) FROM staff_login_bindings WHERE staff_id=? AND status='active') alternateLogins`)
    .bind(target.id, target.id, target.id, target.id).first<{ roles: number; overrides: number; alternateLogins: number }>() : null;
  return c.json({ success: true, unchanged: false, staff: legacyStaffDto(updated!), ...(retained ? { retained } : {}) });
}
app.get("/api/admin/roles", async (c) => {
  await requireGlobal(c.env, c.get("principal"), "roles.manage");
  const [roles, permissions] = await Promise.all([
    c.env.OPS_DB.prepare(
      "SELECT r.id,r.name,r.description,r.immutable,GROUP_CONCAT(rp.permission_key) permissions FROM roles r LEFT JOIN role_permissions rp ON rp.role_id=r.id GROUP BY r.id ORDER BY r.name",
    ).all(),
    c.env.OPS_DB.prepare(
      "SELECT key,description FROM permissions ORDER BY key",
    ).all(),
  ]);
  return c.json({ roles: roles.results, permissions: permissions.results });
});
app.put("/api/admin/roles/:id", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "roles.manage");
  const id = c.req.param("id"),
    role = await c.env.OPS_DB.prepare("SELECT immutable FROM roles WHERE id=?")
      .bind(id)
      .first<{ immutable: number }>();
  if (!role) throw new HTTPException(404, { message: "Role not found" });
  if (role.immutable)
    throw new HTTPException(409, { message: "Built-in roles are immutable" });
  const value = await body(
    c,
    z.object({
      name: z.string().min(1).max(100),
      description: z.string().max(500),
      permissions: z.array(z.string()).max(100),
    }),
  );
  await c.env.OPS_DB.batch([
    c.env.OPS_DB.prepare(
      "UPDATE roles SET name=?,description=?,updated_at=datetime('now') WHERE id=?",
    ).bind(value.name, value.description, id),
    c.env.OPS_DB.prepare("DELETE FROM role_permissions WHERE role_id=?").bind(
      id,
    ),
    ...value.permissions.map((permission) =>
      c.env.OPS_DB.prepare(
        "INSERT INTO role_permissions (role_id,permission_key) VALUES (?,?)",
      ).bind(id, permission),
    ),
    await auditStatement(
      c.env,
      c.req.raw,
      principal,
      "role.updated",
      "role",
      id,
      null,
      { permissions: value.permissions },
    ),
  ]);
  return c.json({ success: true });
});
app.get("/api/admin/audit", async (c) => {
  return c.json(await listAdminAuditEvents(c.env, c.get("principal"), {
    actor: c.req.query("actor"), action: c.req.query("action"), category: c.req.query("category"),
    entity: c.req.query("entity"), division: c.req.query("division"), result: c.req.query("result"),
    from: c.req.query("from"), to: c.req.query("to"), cursor: c.req.query("cursor"), limit: c.req.query("limit"),
  }));
});
app.get("/api/admin/portal-workflow-readiness", async (c) => {
  await requireGlobal(c.env, c.get("principal"), "integrations.manage");
  c.header("Cache-Control", "no-store");
  return c.json(await portalWorkflowReadiness(c.env));
});
app.get("/api/admin/project-alpha-access-token-expiry", async (c) => {
  await requireGlobal(c.env, c.get("principal"), "integrations.manage");
  c.header("Cache-Control", "no-store");
  return c.json(projectAlphaAccessTokenExpiryDiagnostic(c.env));
});
app.get("/api/admin/delivery-change-recovery", async (c) => {
  await requireGlobal(c.env, c.get("principal"), "integrations.manage");
  c.header("Cache-Control", "no-store");
  return c.json(await deliveryChangeRecoveryStatus(c.env));
});
registerProjectAlphaConnectorAdminRoutes(app);
registerPortalDirectoryCorrespondenceRoutes(app);
registerProjectAlphaApiV2ReadAcceptanceRoutes(app);
registerProjectAlphaApiV2SyncRoutes(app);
registerProjectAlphaDirectoryReadAdoptionRoutes(app);
registerStagingDirectoryOwnerViewGrantRoute(app);
registerStagingDirectoryDestinationReadbackRoute(app);
registerStagingDirectoryScalarSuccessorHeadRoute(app);
registerProjectAlphaProjectV2AcceptanceRoutes(app);
registerProjectAlphaPrivateAdminRoutes(app);
registerProjectAlphaDirectoryV2BootstrapAcceptanceRoutes(app);
app.post("/api/admin/integrations/project-alpha/sync", async (c) => {
  const principal = c.get("principal");
  await requireGlobal(c.env, principal, "integrations.manage");
  const result = await syncProjectAlpha(c.env);
  const clientPortalReconciliation = result.status === "success"
    ? await reconcileClientPortalWorkspaces(c.env, "project-alpha:primary")
    : undefined;
  if (clientPortalReconciliation) console.log(JSON.stringify({
      event: "client_portal.workspace_reconciliation",
      ...clientPortalReconciliation,
    }));
  if (
    result.changedCollections.some(
      (collection) =>
        collection === "operations" || collection === "service_locations",
    )
  )
    await rebuildOperationAirspaceMatches(c.env);
  await c.env.OPS_DB.batch([
    await auditStatement(
      c.env,
      c.req.raw,
      principal,
      "integration.sync",
      "integration",
      "project-alpha",
      null,
      result,
    ),
  ]);
  return c.json(clientPortalReconciliation ? { ...result, clientPortalReconciliation } : result);
});

app.all("*", async c => {
  const presentation = await dispatchOperationsUiReleaseRequest(c.req.raw, c.env);
  return presentation ?? c.notFound();
});
app.notFound((c) => c.json({ error: "Not found" }, 404));
app.onError((error, c) => {
  if (error instanceof PortalSourceAuthorityError) {
    const { status, ...response } = portalAuthorityErrorResponse(error);
    return c.json(response, status);
  }
  if (error instanceof ClientHubSourcesChangedError)
    return c.json({ error: error.message, code: error.code }, 409);
  if (error instanceof Error && error.message.includes("pa_connector_active_revision_guard"))
    return c.json({ error: "Connection configuration changed. Refresh its status before retrying.", code: "PROJECT_ALPHA_CONNECTOR_CHANGED" }, 409);
  if (error instanceof ProjectAlphaConnectorError) {
    const status = error.code === "invalid" ? 400 : ["changed", "conflict", "capacity"].includes(error.code) ? 409 : 503;
    return c.json({ error: error.message, code: `PROJECT_ALPHA_CONNECTOR_${error.code.toUpperCase()}` }, status);
  }
  const schemaOutdated = c.req.path.startsWith("/api/client-service-requests") &&
    missingD1SchemaObject(error);
  const status = schemaOutdated
    ? 503
    : error instanceof HTTPException
      ? error.status
      : 500;
  if (status >= 500)
    console.error(
      JSON.stringify({
        event: "ops.error",
        status,
        message: error instanceof Error ? error.message : "unknown",
      }),
    );
  return c.json(schemaOutdated
    ? {
        error: "Client request data is temporarily unavailable while its database update finishes.",
        code: "CLIENT_REQUEST_SCHEMA_OUTDATED",
      }
    : { error: status >= 500 ? "An unexpected error occurred" : error.message }, status);
});

const CONSOLIDATED_CRON = "*/15 * * * *";
const CLIENT_REQUEST_NOTIFICATION_CRON = "*/5 * * * *";
const CLIENT_HUB_INDEX_CRON = "2-57/5 * * * *";
const PROJECT_ALPHA_RECOVERY_CRON = "17 * * * *";
const NATIVE_DELIVERY_NOTIFICATION_CRON = "4-59/15 * * * *";

export async function runScheduledPrimaryProjectAlphaSync(env: Env) {
  const result = await syncProjectAlpha(env);
  if (result.status === "success") {
    const clientPortalReconciliation = await reconcileClientPortalWorkspaces(env, "project-alpha:primary");
    console.log(JSON.stringify({
      event: "client_portal.workspace_reconciliation",
      ...clientPortalReconciliation,
    }));
  }
  if (
    result.changedCollections.some(
      (collection) => collection === "operations" || collection === "service_locations",
    )
  )
    await rebuildOperationAirspaceMatches(env);
  return result;
}

async function scheduled(
  event: ScheduledController,
  env: Env,
  ctx: ExecutionContext,
) {
  if (event.cron === CLIENT_ONBOARDING_PORTAL_ACTIVATION_CRON) {
    try {
      const result = await processClientOnboardingPortalActivation(env);
      console.log(JSON.stringify({ event: "client_onboarding.portal_activation.tick", processed: result.processed, active: result.active }));
    } catch {
      console.error(JSON.stringify({ event: "client_onboarding.portal_activation.error" }));
      throw new Error("Client onboarding portal activation failed");
    }
    return;
  }
  if (event.cron === CLIENT_ONBOARDING_NOTIFICATION_CRON) {
    if (!notificationMigrationMaintenanceActive(env)) {
      const result = await processClientOnboardingNotifications(env);
      console.log(JSON.stringify({ event: "client_onboarding.notifications.tick", ...result }));
    }
    return;
  }
  if (event.cron === NATIVE_DIRECTORY_RECONCILIATION_CRON) {
    try {
      const result = await runNativeDirectoryReconciliationScheduler(env);
      console.log(JSON.stringify({ event: "native_directory.reconciliation.tick", ...result }));
    } catch {
      // Never emit connection secrets, remote payloads, profile fields, or source identifiers.
      console.error(JSON.stringify({ event: "native_directory.reconciliation.error" }));
      throw new Error("Native Directory reconciliation failed");
    }
    return;
  }
  if (event.cron === NATIVE_DIRECTORY_OUTBOX_CRON) {
    try {
      const result = await drainNativeDirectoryOutboxes(env, { rotationTime: event.scheduledTime });
      console.log(JSON.stringify({ event: "native_directory.outbox.tick", ...result }));
    } catch {
      // Never emit connection secrets, command payloads or private profiles.
      console.error(JSON.stringify({ event: "native_directory.outbox.error" }));
      throw new Error("Native Directory outbox drain failed");
    }
    return;
  }
  if (event.cron === PROJECT_ALPHA_API_V2_MONITOR_CRON) {
    try {
      if (env.PROJECT_ALPHA_API_V2_MONITOR_ENABLED !== "true") {
        console.log(JSON.stringify({ event: "project_alpha_api_v2.monitor.tick", status: "disabled" }));
        return;
      }
      // Snapshot deployment-owned values before the first await. They are
      // never emitted and are revalidated by the cycle before a probe/send.
      const connections = env.PROJECT_ALPHA_API_V2_CONNECTIONS;
      const recipient = env.PROJECT_ALPHA_API_V2_MONITOR_RECIPIENT;
      const selected = await selectProjectAlphaApiV2MonitorSchedulerRevision(env.OPS_DB,
        { enabled: "true", connections });
      if (selected.status === "disabled") {
        console.log(JSON.stringify({ event: "project_alpha_api_v2.monitor.tick", status: "disabled" }));
        return;
      }
      // A missing owner address is a deployment fault, never a successful
      // no-op. Fail before a probe/claim so it is observable in cron health.
      if (typeof recipient !== "string" || recipient.length === 0 || recipient.length > 254
        || recipient.trim() !== recipient || /[\x00-\x1f\x7f]/.test(recipient)
        || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(recipient))
        throw new Error("invalid monitor recipient");
      const result = await runProjectAlphaApiV2MonitorCycle(env.OPS_DB, env,
        { enabled: "true", connections, expectedMonitorRevision: selected.revision, recipient });
      console.log(JSON.stringify({ event: "project_alpha_api_v2.monitor.tick", status: "checked",
        health: result.health, alerts: result.alerts }));
    } catch {
      console.error(JSON.stringify({ event: "project_alpha_api_v2.monitor.error" }));
      throw new Error("Project Alpha API v2 monitoring failed");
    }
    return;
  }
  if (event.cron === NATIVE_DELIVERY_NOTIFICATION_CRON) {
    // Native staged + retained direct mail share ownership, but not a budget
    // with bucket reconciliation, thumbnails, Viewer or other maintenance.
    try {
      const processed = await processProjectAlphaDeliveryPortalNotifications(env);
      console.log(JSON.stringify({ event: "native_delivery_notifications.tick", processed }));
    } catch {
      console.error(JSON.stringify({ event: "native_delivery_notifications.error" }));
      throw new Error("Native delivery notification dispatch failed");
    }
    return;
  }
  if (event.cron === PROJECT_ALPHA_RECOVERY_CRON) {
    // Secondary snapshots have their own bounded, awaited invocation. A slow
    // producer must not consume the thumbnail, notification or primary budget.
    try {
      const result = await runProjectAlphaSnapshotRecovery(env, event.scheduledTime);
      console.log(JSON.stringify({ event: "project_alpha.recovery.tick", ...result }));
    } catch {
      console.error(JSON.stringify({ event: "project_alpha.recovery.error" }));
      throw new Error("Project Alpha snapshot recovery failed");
    }
    return;
  }
  if (event.cron === CLIENT_HUB_INDEX_CRON) {
    // A separate invocation keeps directory backfill out of the existing
    // thumbnail/notification budget. Source and access tables remain read-only.
    try {
      const result = await reconcileClientHubIndex(env);
      console.log(JSON.stringify({ event: "client_hub.index.tick", ...result }));
    } catch {
      // Do not put contact data, SQL payloads, or connector secrets in logs.
      console.error(JSON.stringify({ event: "client_hub.index.error" }));
      throw new Error("Client Hub directory reconciliation failed");
    }
    return;
  }
  if (event.cron === CLIENT_REQUEST_NOTIFICATION_CRON) {
    ctx.waitUntil(drainViewerSessionRevocations(env));
    ctx.waitUntil(processThumbnailBackfills(env));
    ctx.waitUntil(processLegacyVideoThumbnailRecovery(env));
    ctx.waitUntil(republishPendingThumbnailFallbacks(env));
    try {
      const notificationMaintenance = notificationMigrationMaintenanceActive(env);
      await Promise.all([
        ...(notificationMaintenance ? [] : [
          processClientPortalRequestNotifications(env),
          processClientOpsTriageInquiryNotifications(env),
          processClientFolderGrantNotifications(env),
          processClientFolderChangeNotifications(env),
          ...(env.CLIENT_VIEWER_SESSION_ISSUER_ENABLED === "true" ? [processDirectViewerShareNotices(env)] : []),
        ]),
        processIncomingUploadNotifications(env),
        processClientFeedbackNotifications(env),
        processViewerProcessingNotifications(env),
        processProjectAccessExpiryNotifications(env),
        maintainAuthenticatedDeliveryChanges(env),
      ]);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "client_request_notifications.error",
          message: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
    return;
  }
  if (event.cron !== CONSOLIDATED_CRON) return;

  if (env.INCOMING_RCLONE_PROMOTION_ENABLED === "true") {
    ctx.waitUntil((async () => {
      try {
        const retention = await runIncomingRcloneRetention(env);
        const discovered = await backfillIncomingRcloneOutbox(env);
        const result = await drainIncomingRcloneOutbox(env);
        const reconciliation = await reconcileIncomingRcloneDispatched(env);
        console.log(JSON.stringify({ event: "incoming.promotion.tick", discovered, ...result, reconciliation, retention }));
      } catch {
        console.error(JSON.stringify({ event: "incoming.promotion.error" }));
        throw new Error("Incoming upload preparation failed");
      }
    })());
  }

  ctx.waitUntil(refreshStreamStatuses(env));
  const scheduledAt = new Date(event.scheduledTime);
  const minute = scheduledAt.getUTCMinutes();
  const hour = scheduledAt.getUTCHours();

  if (minute === 0 && hour % 2 === 0)
    ctx.waitUntil(
      (async () => {
        const [tfrs, sua] = await Promise.all([
          refreshTfrs(env),
          refreshSua(env),
        ]);
        if (tfrs.changed || sua.changed)
          await rebuildOperationAirspaceMatches(env);
        await markAirspaceStaleAndPurge(env);
      })(),
    );

  // Keep the former daily syncs on the same trigger. They run at 08:15 and
  // 08:30 UTC, preserving their order while using one account-level trigger.
  if (hour === 8 && minute === 15)
    ctx.waitUntil(runScheduledPrimaryProjectAlphaSync(env));
  if (hour === 8 && minute === 30) ctx.waitUntil(reconcileFileIndex(env));
  if (hour === 8 && minute === 45) ctx.waitUntil(runRetention(env));
  if (r2PurgeEnabled(env)) ctx.waitUntil(purgeTrash(env));
  ctx.waitUntil(processR2OperationJobs(env));
  ctx.waitUntil(purgeReplacementRecovery(env));
  ctx.waitUntil(expireBrowserUploadSessions(env));
  ctx.waitUntil(cleanupBrowserUploadSessions(env));
  ctx.waitUntil(cleanupProjectMemoryAttachmentUploads(env));
  ctx.waitUntil(drainThumbnailCleanup(env));
  ctx.waitUntil(reconcileThumbnailRegistrations(env));
  ctx.waitUntil(reconcileManagedThumbnailOrphans(env));
  ctx.waitUntil(recoverExpiredThumbnailLeases(env));
  ctx.waitUntil(recoverTransientThumbnailFailures(env));
  ctx.waitUntil(republishPendingThumbnailFallbacks(env));
  ctx.waitUntil(processThumbnailBackfills(env));
  ctx.waitUntil(processLegacyVideoThumbnailRecovery(env));
  ctx.waitUntil(enqueueImageLocationBackfill(env));
  ctx.waitUntil(
    enqueueExpiringNotifications(env).then(() =>
      processDeliveryNotifications(env),
    ),
  );
  if (env.DROPBOX_IMPORT_TOKEN_SECRET)
    ctx.waitUntil(cleanupDropboxImports(env));
  ctx.waitUntil(pruneViewerEventNonces(env));
  ctx.waitUntil(pruneViewerMachineRateLimits(env));
  ctx.waitUntil(pruneProjectAlphaDeliveryIntentRateLimits(env));
  ctx.waitUntil(pruneClientViewerShareReceipts(env));
  ctx.waitUntil(pruneViewerSessionIssuanceReceipts(env));
  ctx.waitUntil(drainViewerSessionRevocations(env));
  if (env.CLIENT_VIEWER_SESSION_ISSUER_ENABLED === "true") {
    ctx.waitUntil(drainDirectViewerClientGrantRevocations(env));
    ctx.waitUntil(pruneDirectViewerSessionIntents(env));
  }
}
async function fetch(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const intelIngest = await dispatchIntelIngest(request, env);
  if (intelIngest) return intelIngest;
  const nativeOwner = await dispatchOperationsPortalNativeOwnerRequest(request, env);
  if (nativeOwner) return nativeOwner;
  const thumbnailIngest = await dispatchThumbnailIngestRequest(request, env);
  if (thumbnailIngest) return thumbnailIngest;
  const rendererApi = await dispatchThumbnailRendererApi(request, env);
  if (rendererApi) return rendererApi;
  if (viewerMachineHostRequest(request.url, request.method, env))
    return app.fetch(request, env, ctx);
  if (projectAlphaDeliveryMachineHostRequest(request.url,request.method,env))
    return app.fetch(request,env,ctx);
  const incoming = dispatchIncomingPublicRequest(request, env, ctx);
  if (incoming) return await incoming;
  return app.fetch(request, env, ctx);
}
async function queue(batch: MessageBatch<R2Notification | ThumbnailJobMessage>, env: Env): Promise<void> {
  if (batch.queue === env.THUMBNAIL_DLQ_NAME) return consumeThumbnailDeadLetters(batch, env);
  if (batch.queue === env.THUMBNAIL_QUEUE_NAME) return consumeThumbnailJobs(batch, env);
  if (batch.queue === env.FILE_EVENTS_QUEUE_NAME) return consumeFileEvents(batch as MessageBatch<R2Notification>, env);
  throw new Error("Unrecognized queue binding");
}
export default {
  fetch,
  queue,
  scheduled,
} satisfies ExportedHandler<Env, R2Notification | ThumbnailJobMessage>;
export { R2CrudWorkflow } from "./r2-crud";
export { IncomingUploadLifecycleWorkflow } from "./incoming";
export { IncomingRclonePromotionWorkflow } from "./incoming-rclone-workflow";
export { DropboxImportWorkflow } from "./dropbox-import";
export { ThumbnailRendererContainer } from "./thumbnail-renderer-container";
export { dispatchThumbnailRendererApi } from "./thumbnail-renderer-api";
export { ClientDelegatedShareSigner } from "./client-delegated-share-signer";
export { ViewerSessionIssuer } from "./viewer-session-issuer-entrypoint";
export { ClientOnboardingRecipientBridge } from "./client-onboarding-recipient-entrypoint";
export { ClientPortalRecipientEnrollmentBridge } from "./client-portal-recipient-enrollment-entrypoint";
export { OperationsPortalNativeRecipientEnrollmentIngress } from "./operations-portal-native-recipient-enrollment-entrypoint";
export { ClientPortalServiceMetadataReader } from "./client-portal-service-metadata-entrypoint";
export { ClientPortalNativeFinancialReader } from "./client-portal-native-financial-entrypoint";
export { OperationsPortalNativeDeliveryAuthorizationReader } from "./operations-portal-native-delivery-authorization-entrypoint";
export { ProjectAlphaDeliveryIntentIngress } from "./project-alpha-delivery-intent-entrypoint";
export { ProjectAlphaCatalogPromotionWorkflow } from "./project-alpha-catalog-promotion-workflow";
export { SharedProfilePortalIngress } from './shared-profile-portal-entrypoint';
export { StaffDirectory } from "./staff-directory";
