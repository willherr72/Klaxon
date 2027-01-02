/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as activity from "../activity.js";
import type * as agenda from "../agenda.js";
import type * as agentCredentials from "../agentCredentials.js";
import type * as agentHistory from "../agentHistory.js";
import type * as agentLifecycle from "../agentLifecycle.js";
import type * as agentPlanningContext from "../agentPlanningContext.js";
import type * as agentPlans from "../agentPlans.js";
import type * as agentReferences from "../agentReferences.js";
import type * as agentReminders from "../agentReminders.js";
import type * as agentTaskActions from "../agentTaskActions.js";
import type * as agentTasks from "../agentTasks.js";
import type * as auth from "../auth.js";
import type * as autonomy from "../autonomy.js";
import type * as backups from "../backups.js";
import type * as calendar from "../calendar.js";
import type * as calendarFeed from "../calendarFeed.js";
import type * as calendarFeedSync from "../calendarFeedSync.js";
import type * as captainReplies from "../captainReplies.js";
import type * as captures from "../captures.js";
import type * as connectionFilters from "../connectionFilters.js";
import type * as connections from "../connections.js";
import type * as dayNotes from "../dayNotes.js";
import type * as delivery from "../delivery.js";
import type * as deliveryTransport from "../deliveryTransport.js";
import type * as deliveryWorker from "../deliveryWorker.js";
import type * as dispatch from "../dispatch.js";
import type * as githubAuthorization from "../githubAuthorization.js";
import type * as githubDiscovery from "../githubDiscovery.js";
import type * as githubDiscoveryAction from "../githubDiscoveryAction.js";
import type * as githubRefresh from "../githubRefresh.js";
import type * as githubRefreshAction from "../githubRefreshAction.js";
import type * as githubSync from "../githubSync.js";
import type * as githubToken from "../githubToken.js";
import type * as health from "../health.js";
import type * as http from "../http.js";
import type * as imports from "../imports.js";
import type * as integrationSecrets from "../integrationSecrets.js";
import type * as integrationSync from "../integrationSync.js";
import type * as linearApiKey from "../linearApiKey.js";
import type * as linearAuthorization from "../linearAuthorization.js";
import type * as linearPoll from "../linearPoll.js";
import type * as linearSync from "../linearSync.js";
import type * as linearWebhooks from "../linearWebhooks.js";
import type * as links from "../links.js";
import type * as model_access from "../model/access.js";
import type * as model_agentBindings from "../model/agentBindings.js";
import type * as model_agentCredentials from "../model/agentCredentials.js";
import type * as model_agentEndpoints from "../model/agentEndpoints.js";
import type * as model_agentHistory from "../model/agentHistory.js";
import type * as model_agentHttp from "../model/agentHttp.js";
import type * as model_agentLifecycle from "../model/agentLifecycle.js";
import type * as model_agentMcp from "../model/agentMcp.js";
import type * as model_agentOAuth from "../model/agentOAuth.js";
import type * as model_agentOperations from "../model/agentOperations.js";
import type * as model_agentOrdering from "../model/agentOrdering.js";
import type * as model_agentPagination from "../model/agentPagination.js";
import type * as model_agentPlanLifecycle from "../model/agentPlanLifecycle.js";
import type * as model_agentPlanningContext from "../model/agentPlanningContext.js";
import type * as model_agentPlans from "../model/agentPlans.js";
import type * as model_agentReferences from "../model/agentReferences.js";
import type * as model_agentReminders from "../model/agentReminders.js";
import type * as model_agentScopes from "../model/agentScopes.js";
import type * as model_agentTaskActions from "../model/agentTaskActions.js";
import type * as model_agentTaskPolicy from "../model/agentTaskPolicy.js";
import type * as model_agentTasks from "../model/agentTasks.js";
import type * as model_autonomy from "../model/autonomy.js";
import type * as model_autonomyValues from "../model/autonomyValues.js";
import type * as model_backupFormat from "../model/backupFormat.js";
import type * as model_backupStore from "../model/backupStore.js";
import type * as model_calendarFeedHttp from "../model/calendarFeedHttp.js";
import type * as model_calendarFeedParse from "../model/calendarFeedParse.js";
import type * as model_calendarFeedStore from "../model/calendarFeedStore.js";
import type * as model_calendarOverlap from "../model/calendarOverlap.js";
import type * as model_calendarStore from "../model/calendarStore.js";
import type * as model_calendarTime from "../model/calendarTime.js";
import type * as model_captureStore from "../model/captureStore.js";
import type * as model_connectionPolicy from "../model/connectionPolicy.js";
import type * as model_dayNoteSearchExcerpt from "../model/dayNoteSearchExcerpt.js";
import type * as model_deliverySecrets from "../model/deliverySecrets.js";
import type * as model_deliveryStore from "../model/deliveryStore.js";
import type * as model_deliveryTransport from "../model/deliveryTransport.js";
import type * as model_githubCadence from "../model/githubCadence.js";
import type * as model_githubDiscovery from "../model/githubDiscovery.js";
import type * as model_githubDiscoveryHttp from "../model/githubDiscoveryHttp.js";
import type * as model_githubOAuth from "../model/githubOAuth.js";
import type * as model_githubOAuthCallback from "../model/githubOAuthCallback.js";
import type * as model_githubPrHttp from "../model/githubPrHttp.js";
import type * as model_githubPullRequest from "../model/githubPullRequest.js";
import type * as model_githubRateLimit from "../model/githubRateLimit.js";
import type * as model_githubRefresh from "../model/githubRefresh.js";
import type * as model_githubRefreshReader from "../model/githubRefreshReader.js";
import type * as model_githubTokenHttp from "../model/githubTokenHttp.js";
import type * as model_integrationCadenceJobs from "../model/integrationCadenceJobs.js";
import type * as model_integrations from "../model/integrations.js";
import type * as model_ledger from "../model/ledger.js";
import type * as model_legacyImportFormat from "../model/legacyImportFormat.js";
import type * as model_legacyImportStore from "../model/legacyImportStore.js";
import type * as model_legacyMove from "../model/legacyMove.js";
import type * as model_legacyRehearsal from "../model/legacyRehearsal.js";
import type * as model_linearApiKeyHttp from "../model/linearApiKeyHttp.js";
import type * as model_linearAssignedIssues from "../model/linearAssignedIssues.js";
import type * as model_linearAssignedPoll from "../model/linearAssignedPoll.js";
import type * as model_linearAuthorizationProof from "../model/linearAuthorizationProof.js";
import type * as model_linearHttp from "../model/linearHttp.js";
import type * as model_linearOAuth from "../model/linearOAuth.js";
import type * as model_linearOAuthCallback from "../model/linearOAuthCallback.js";
import type * as model_linearRefresh from "../model/linearRefresh.js";
import type * as model_linearWebhookBinding from "../model/linearWebhookBinding.js";
import type * as model_linearWebhookHttp from "../model/linearWebhookHttp.js";
import type * as model_nextUp from "../model/nextUp.js";
import type * as model_oauthServerConfig from "../model/oauthServerConfig.js";
import type * as model_oauthServerHttp from "../model/oauthServerHttp.js";
import type * as model_oauthServerPages from "../model/oauthServerPages.js";
import type * as model_oauthServerProtocol from "../model/oauthServerProtocol.js";
import type * as model_oauthServerStore from "../model/oauthServerStore.js";
import type * as model_oauthServerTables from "../model/oauthServerTables.js";
import type * as model_obsidianNote from "../model/obsidianNote.js";
import type * as model_obsidianNoteUri from "../model/obsidianNoteUri.js";
import type * as model_operations from "../model/operations.js";
import type * as model_outlookDelta from "../model/outlookDelta.js";
import type * as model_outlookDeltaPoll from "../model/outlookDeltaPoll.js";
import type * as model_outlookEvents from "../model/outlookEvents.js";
import type * as model_outlookHttp from "../model/outlookHttp.js";
import type * as model_outlookOAuth from "../model/outlookOAuth.js";
import type * as model_outlookOAuthCallback from "../model/outlookOAuthCallback.js";
import type * as model_outlookRecoveryPoll from "../model/outlookRecoveryPoll.js";
import type * as model_outlookRefresh from "../model/outlookRefresh.js";
import type * as model_outlookWindowsZones from "../model/outlookWindowsZones.js";
import type * as model_pagination from "../model/pagination.js";
import type * as model_planFocus from "../model/planFocus.js";
import type * as model_planIntentValues from "../model/planIntentValues.js";
import type * as model_planPreview from "../model/planPreview.js";
import type * as model_planning from "../model/planning.js";
import type * as model_providerAuthorization from "../model/providerAuthorization.js";
import type * as model_providerAuthorizationProof from "../model/providerAuthorizationProof.js";
import type * as model_providerOAuthCallback from "../model/providerOAuthCallback.js";
import type * as model_providerOAuthHttp from "../model/providerOAuthHttp.js";
import type * as model_providerTokens from "../model/providerTokens.js";
import type * as model_reads from "../model/reads.js";
import type * as model_referenceStore from "../model/referenceStore.js";
import type * as model_referenceUrl from "../model/referenceUrl.js";
import type * as model_reminderRecurrence from "../model/reminderRecurrence.js";
import type * as model_reminderStore from "../model/reminderStore.js";
import type * as model_reminderWrites from "../model/reminderWrites.js";
import type * as model_scheduling from "../model/scheduling.js";
import type * as model_stepMove from "../model/stepMove.js";
import type * as model_t3Thread from "../model/t3Thread.js";
import type * as model_taskDomain from "../model/taskDomain.js";
import type * as model_taskDomainCommands from "../model/taskDomainCommands.js";
import type * as model_taskPlanFanout from "../model/taskPlanFanout.js";
import type * as model_taskUndo from "../model/taskUndo.js";
import type * as model_upcomingPage from "../model/upcomingPage.js";
import type * as model_values from "../model/values.js";
import type * as model_work from "../model/work.js";
import type * as nativeReminders from "../nativeReminders.js";
import type * as oauthServer from "../oauthServer.js";
import type * as obsidianCapture from "../obsidianCapture.js";
import type * as organization from "../organization.js";
import type * as outlookAuthorization from "../outlookAuthorization.js";
import type * as outlookPoll from "../outlookPoll.js";
import type * as outlookSync from "../outlookSync.js";
import type * as planning from "../planning.js";
import type * as projects from "../projects.js";
import type * as pullRequests from "../pullRequests.js";
import type * as reminders from "../reminders.js";
import type * as steps from "../steps.js";
import type * as tasks from "../tasks.js";
import type * as users from "../users.js";
import type * as workspaces from "../workspaces.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  activity: typeof activity;
  agenda: typeof agenda;
  agentCredentials: typeof agentCredentials;
  agentHistory: typeof agentHistory;
  agentLifecycle: typeof agentLifecycle;
  agentPlanningContext: typeof agentPlanningContext;
  agentPlans: typeof agentPlans;
  agentReferences: typeof agentReferences;
  agentReminders: typeof agentReminders;
  agentTaskActions: typeof agentTaskActions;
  agentTasks: typeof agentTasks;
  auth: typeof auth;
  autonomy: typeof autonomy;
  backups: typeof backups;
  calendar: typeof calendar;
  calendarFeed: typeof calendarFeed;
  calendarFeedSync: typeof calendarFeedSync;
  captainReplies: typeof captainReplies;
  captures: typeof captures;
  connectionFilters: typeof connectionFilters;
  connections: typeof connections;
  dayNotes: typeof dayNotes;
  delivery: typeof delivery;
  deliveryTransport: typeof deliveryTransport;
  deliveryWorker: typeof deliveryWorker;
  dispatch: typeof dispatch;
  githubAuthorization: typeof githubAuthorization;
  githubDiscovery: typeof githubDiscovery;
  githubDiscoveryAction: typeof githubDiscoveryAction;
  githubRefresh: typeof githubRefresh;
  githubRefreshAction: typeof githubRefreshAction;
  githubSync: typeof githubSync;
  githubToken: typeof githubToken;
  health: typeof health;
  http: typeof http;
  imports: typeof imports;
  integrationSecrets: typeof integrationSecrets;
  integrationSync: typeof integrationSync;
  linearApiKey: typeof linearApiKey;
  linearAuthorization: typeof linearAuthorization;
  linearPoll: typeof linearPoll;
  linearSync: typeof linearSync;
  linearWebhooks: typeof linearWebhooks;
  links: typeof links;
  "model/access": typeof model_access;
  "model/agentBindings": typeof model_agentBindings;
  "model/agentCredentials": typeof model_agentCredentials;
  "model/agentEndpoints": typeof model_agentEndpoints;
  "model/agentHistory": typeof model_agentHistory;
  "model/agentHttp": typeof model_agentHttp;
  "model/agentLifecycle": typeof model_agentLifecycle;
  "model/agentMcp": typeof model_agentMcp;
  "model/agentOAuth": typeof model_agentOAuth;
  "model/agentOperations": typeof model_agentOperations;
  "model/agentOrdering": typeof model_agentOrdering;
  "model/agentPagination": typeof model_agentPagination;
  "model/agentPlanLifecycle": typeof model_agentPlanLifecycle;
  "model/agentPlanningContext": typeof model_agentPlanningContext;
  "model/agentPlans": typeof model_agentPlans;
  "model/agentReferences": typeof model_agentReferences;
  "model/agentReminders": typeof model_agentReminders;
  "model/agentScopes": typeof model_agentScopes;
  "model/agentTaskActions": typeof model_agentTaskActions;
  "model/agentTaskPolicy": typeof model_agentTaskPolicy;
  "model/agentTasks": typeof model_agentTasks;
  "model/autonomy": typeof model_autonomy;
  "model/autonomyValues": typeof model_autonomyValues;
  "model/backupFormat": typeof model_backupFormat;
  "model/backupStore": typeof model_backupStore;
  "model/calendarFeedHttp": typeof model_calendarFeedHttp;
  "model/calendarFeedParse": typeof model_calendarFeedParse;
  "model/calendarFeedStore": typeof model_calendarFeedStore;
  "model/calendarOverlap": typeof model_calendarOverlap;
  "model/calendarStore": typeof model_calendarStore;
  "model/calendarTime": typeof model_calendarTime;
  "model/captureStore": typeof model_captureStore;
  "model/connectionPolicy": typeof model_connectionPolicy;
  "model/dayNoteSearchExcerpt": typeof model_dayNoteSearchExcerpt;
  "model/deliverySecrets": typeof model_deliverySecrets;
  "model/deliveryStore": typeof model_deliveryStore;
  "model/deliveryTransport": typeof model_deliveryTransport;
  "model/githubCadence": typeof model_githubCadence;
  "model/githubDiscovery": typeof model_githubDiscovery;
  "model/githubDiscoveryHttp": typeof model_githubDiscoveryHttp;
  "model/githubOAuth": typeof model_githubOAuth;
  "model/githubOAuthCallback": typeof model_githubOAuthCallback;
  "model/githubPrHttp": typeof model_githubPrHttp;
  "model/githubPullRequest": typeof model_githubPullRequest;
  "model/githubRateLimit": typeof model_githubRateLimit;
  "model/githubRefresh": typeof model_githubRefresh;
  "model/githubRefreshReader": typeof model_githubRefreshReader;
  "model/githubTokenHttp": typeof model_githubTokenHttp;
  "model/integrationCadenceJobs": typeof model_integrationCadenceJobs;
  "model/integrations": typeof model_integrations;
  "model/ledger": typeof model_ledger;
  "model/legacyImportFormat": typeof model_legacyImportFormat;
  "model/legacyImportStore": typeof model_legacyImportStore;
  "model/legacyMove": typeof model_legacyMove;
  "model/legacyRehearsal": typeof model_legacyRehearsal;
  "model/linearApiKeyHttp": typeof model_linearApiKeyHttp;
  "model/linearAssignedIssues": typeof model_linearAssignedIssues;
  "model/linearAssignedPoll": typeof model_linearAssignedPoll;
  "model/linearAuthorizationProof": typeof model_linearAuthorizationProof;
  "model/linearHttp": typeof model_linearHttp;
  "model/linearOAuth": typeof model_linearOAuth;
  "model/linearOAuthCallback": typeof model_linearOAuthCallback;
  "model/linearRefresh": typeof model_linearRefresh;
  "model/linearWebhookBinding": typeof model_linearWebhookBinding;
  "model/linearWebhookHttp": typeof model_linearWebhookHttp;
  "model/nextUp": typeof model_nextUp;
  "model/oauthServerConfig": typeof model_oauthServerConfig;
  "model/oauthServerHttp": typeof model_oauthServerHttp;
  "model/oauthServerPages": typeof model_oauthServerPages;
  "model/oauthServerProtocol": typeof model_oauthServerProtocol;
  "model/oauthServerStore": typeof model_oauthServerStore;
  "model/oauthServerTables": typeof model_oauthServerTables;
  "model/obsidianNote": typeof model_obsidianNote;
  "model/obsidianNoteUri": typeof model_obsidianNoteUri;
  "model/operations": typeof model_operations;
  "model/outlookDelta": typeof model_outlookDelta;
  "model/outlookDeltaPoll": typeof model_outlookDeltaPoll;
  "model/outlookEvents": typeof model_outlookEvents;
  "model/outlookHttp": typeof model_outlookHttp;
  "model/outlookOAuth": typeof model_outlookOAuth;
  "model/outlookOAuthCallback": typeof model_outlookOAuthCallback;
  "model/outlookRecoveryPoll": typeof model_outlookRecoveryPoll;
  "model/outlookRefresh": typeof model_outlookRefresh;
  "model/outlookWindowsZones": typeof model_outlookWindowsZones;
  "model/pagination": typeof model_pagination;
  "model/planFocus": typeof model_planFocus;
  "model/planIntentValues": typeof model_planIntentValues;
  "model/planPreview": typeof model_planPreview;
  "model/planning": typeof model_planning;
  "model/providerAuthorization": typeof model_providerAuthorization;
  "model/providerAuthorizationProof": typeof model_providerAuthorizationProof;
  "model/providerOAuthCallback": typeof model_providerOAuthCallback;
  "model/providerOAuthHttp": typeof model_providerOAuthHttp;
  "model/providerTokens": typeof model_providerTokens;
  "model/reads": typeof model_reads;
  "model/referenceStore": typeof model_referenceStore;
  "model/referenceUrl": typeof model_referenceUrl;
  "model/reminderRecurrence": typeof model_reminderRecurrence;
  "model/reminderStore": typeof model_reminderStore;
  "model/reminderWrites": typeof model_reminderWrites;
  "model/scheduling": typeof model_scheduling;
  "model/stepMove": typeof model_stepMove;
  "model/t3Thread": typeof model_t3Thread;
  "model/taskDomain": typeof model_taskDomain;
  "model/taskDomainCommands": typeof model_taskDomainCommands;
  "model/taskPlanFanout": typeof model_taskPlanFanout;
  "model/taskUndo": typeof model_taskUndo;
  "model/upcomingPage": typeof model_upcomingPage;
  "model/values": typeof model_values;
  "model/work": typeof model_work;
  nativeReminders: typeof nativeReminders;
  oauthServer: typeof oauthServer;
  obsidianCapture: typeof obsidianCapture;
  organization: typeof organization;
  outlookAuthorization: typeof outlookAuthorization;
  outlookPoll: typeof outlookPoll;
  outlookSync: typeof outlookSync;
  planning: typeof planning;
  projects: typeof projects;
  pullRequests: typeof pullRequests;
  reminders: typeof reminders;
  steps: typeof steps;
  tasks: typeof tasks;
  users: typeof users;
  workspaces: typeof workspaces;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  auth: import("@convex-dev/auth/_generated/component.js").ComponentApi<"auth">;
  authUsername: import("@convex-dev/auth/components/username/_generated/component.js").ComponentApi<"authUsername">;
  authPassword: import("@convex-dev/auth/components/password/_generated/component.js").ComponentApi<"authPassword">;
};
