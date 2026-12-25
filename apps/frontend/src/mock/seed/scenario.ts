/**
 * What state the demo starts in. `healthy`: everything works, one bot was stopped by its stop-loss. `incidents`: also
 * rejected credentials, missing approvals and a balance mismatch, to show how the dashboard reports problems.
 */
export const DEMO_SCENARIOS = ["healthy", "incidents"] as const;
export type DemoScenario = (typeof DEMO_SCENARIOS)[number];
