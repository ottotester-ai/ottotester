// `templates: IRunTemplate[]` was removed from Application.
// Generation templates are first-class RunTemplate documents now.
// `DEFAULT_TEMPLATE` is removed with it.
export { Application, type IApplication } from './Application.js'
export { TestScript, hashTestScript, type ITestScript, type IHealingHistoryEntry, type ScriptHealthStatus } from './TestScript.js'
export { TestSuite, type ITestSuite } from './TestSuite.js'
export { TestRun, type ITestRun, type ITestResult, type ITestStep } from './TestRun.js'
export { TestRunLog, type ITestRunLog, type LogLevel as TestRunLogLevel } from './TestRunLog.js'
export { TestPlan, type ITestPlan, type IPlanPage, type IPlanWorkflow, type TestIntent, type TestCategoryName, type TestCaseStatus, type TestCasePriority, type TestPlanType, type IMcpStep, type ITestCaseSnapshot } from './TestPlan.js'
export { TestCase, type ITestCase, type TestCaseRow } from './TestCase.js'
export { Variant, type IVariant, type IVariantPage, type IVariantBrowser, type VariantStatus } from './Variant.js'
export { Hint, type IHint, type HintSource, type HintCategory } from './Hint.js'
// RunTemplate replaces the former ReplayTemplate. The old
// ReplayTemplate model and its collection are gone; all call sites
// migrate to the discriminator-based RunTemplate below.
export {
  RunTemplate,
  ReplayRunTemplate,
  GenerationRunTemplate,
  ResumeRunTemplate,
  type IRunTemplate,
  type IReplayRunTemplate,
  type IGenerationRunTemplate,
  type IResumeRunTemplate,
  type AnyRunTemplate,
  type RunTemplateKind,
  type BrowserType,
  type TestDataMode,
  type CaptureMode,
} from './RunTemplate.js'
export { ScheduledRun, type IScheduledRun } from './ScheduledRun.js'
export { SystemFixture, type ISystemFixture, type ILockoutSignals } from './SystemFixture.js'
export { Workspace, type IWorkspace, MIGRATION_WORKSPACE_NAME, DEFAULT_WORKSPACE_NAME } from './Workspace.js'
export {
  WorkspaceMembership,
  type IWorkspaceMembership,
  type WorkspaceRole,
  type GrantSubjectType,
  type GrantOrigin,
  WORKSPACE_ROLES,
  WORKSPACE_ROLE_RANK,
} from './WorkspaceMembership.js'
export { Team, type ITeam } from './Team.js'
export { TeamMember, type ITeamMember } from './TeamMember.js'
export { OrganizationSettings, type IOrganizationSettings, type IRunBudgets, DEFAULT_RUN_BUDGETS } from './OrganizationSettings.js'
export { OrgUsage, type IOrgUsage, type UsagePeriod } from './OrgUsage.js'
export {
  AppSettings,
  type IAppSettings,
  type IAgentModelOverride,
  type IAgentModelDefaults,
  type IDefaultRunBudgets,
  type IEmailTemplateOverrides,
  type AppSettingsSnapshot,
  APP_SETTINGS_SINGLETON_ID,
  getAppSettings,
  getAppSetting,
  getCachedAppSettings,
  loadAppSettingsCache,
} from './AppSettings.js'
export { TestExecution, type ITestExecution, type ITestStepExecution, type TestExecutionStatus } from './TestExecution.js'
export { RunExecutionSummary, type IRunExecutionSummary } from './RunExecutionSummary.js'
export { Prompt, type IPrompt, type IPromptComment, type PromptType, PROMPT_TYPES } from './Prompt.js'
export { PromptVersion, type IPromptVersion } from './PromptVersion.js'
export { Notification, NOTIFICATION_EVENT_TYPES, type INotification, type NotificationRow, type NotificationEventType, type NotificationSeverity } from './Notification.js'
export { NotificationOutbox, TRANSPORTS, MAX_DELIVERY_ATTEMPTS, LEASE_DURATION_MS, OUTBOX_STATUSES, type INotificationOutbox, type NotificationOutboxRow, type NotificationTransport, type OutboxStatus } from './NotificationOutbox.js'
export { NotificationPreference, DEFAULT_PREFERENCES, resolveTransports, fullMatrixForUser, type INotificationPreference, type NotificationPreferenceRow, type PreferenceMatrix, type TransportPrefs } from './NotificationPreference.js'
