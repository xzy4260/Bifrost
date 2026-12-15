import i18n from "@/lib/i18n";

// Types for the routing engine API (/api/routing). They mirror
// transports/bifrost-http/handlers/routing.go and the routing plugin's
// overview/health payloads.

export type RoutingStrategy = "ordered" | "round_robin" | "random" | "weighted";

export const ROUTING_STRATEGIES: RoutingStrategy[] = ["ordered", "round_robin", "random", "weighted"];

// Bounds enforced by the server (plugins/routing MinStickyTTLSeconds/MaxStickyTTLSeconds).
export const MIN_STICKY_TTL_SECONDS = 60;
export const MAX_STICKY_TTL_SECONDS = 86400;
export const DEFAULT_STICKY_TTL_SECONDS = 1800;
export const DEFAULT_STICKY_HEADER = "x-bifrost-session-id";
export const MIN_MEMBER_WEIGHT = 1;
export const MAX_MEMBER_WEIGHT = 1000;

/** Provider label catalog rows carry for a routing group's virtual model. */
export const ROUTING_GROUP_PROVIDER = "bifrost-routing";

/** A member as returned by the API. */
export interface RoutingGroupMember {
	id: string;
	group_id: string;
	provider: string;
	model: string;
	weight: number;
	position: number;
	enabled: boolean;
	/** Provider key IDs this member may use; empty means every key of the provider. */
	key_ids?: string[];
}

export interface RoutingGroup {
	id: string;
	name: string;
	model_name: string;
	model_name_key: string;
	description: string;
	strategy: RoutingStrategy;
	sticky_enabled: boolean;
	sticky_ttl_seconds: number;
	sticky_header: string;
	sticky_fingerprint: boolean;
	enabled: boolean;
	config_version: number;
	/** Context window advertised for the virtual model; absent when unset. */
	model_context?: number | null;
	/** Output ceiling advertised for the virtual model; absent when unset. */
	max_output_tokens?: number | null;
	members: RoutingGroupMember[];
	created_at: string;
	updated_at: string;
}

/** One member in a create/update payload; the server assigns ids and fills positions. */
export interface RoutingGroupMemberInput {
	provider: string;
	model: string;
	weight: number;
	position: number;
	enabled: boolean;
	/** Provider key IDs this member may use; empty means every key of the provider. */
	key_ids?: string[];
}

export interface RoutingGroupPayload {
	name: string;
	model_name: string;
	description: string;
	strategy: RoutingStrategy;
	sticky_enabled: boolean;
	sticky_ttl_seconds: number;
	sticky_header: string;
	sticky_fingerprint: boolean;
	enabled: boolean;
	model_context?: number | null;
	max_output_tokens?: number | null;
	members: RoutingGroupMemberInput[];
}

export type RoutingDecisionStatus = "pending" | "success" | "failed";

export interface RoutingDecision {
	request_id: string;
	time: string;
	group_id: string;
	group_name: string;
	requested_model: string;
	strategy: string;
	client_ip?: string;
	user_agent?: string;
	selected_provider: string;
	selected_model: string;
	served_provider?: string;
	served_model?: string;
	selected_key_id?: string;
	selected_key_name?: string;
	sticky_hit: boolean;
	sticky_eligible: boolean;
	attempts: number;
	status: RoutingDecisionStatus;
	error_class?: string;
}

export interface RoutingStats {
	requests: number;
	successes: number;
	failures: number;
	sticky_hits: number;
	sticky_misses: number;
}

export interface RoutingOverviewGroup {
	id: string;
	name: string;
	model_name: string;
	strategy: RoutingStrategy;
	enabled: boolean;
	member_count: number;
	healthy_count: number;
	sticky_enabled: boolean;
	route_count: number;
}

export interface RoutingOverview {
	groups: RoutingOverviewGroup[];
	stats: RoutingStats;
	decisions: RoutingDecision[];
	sticky_bindings: number;
	runtime_mode: string;
	total_groups: number;
	total_routes: number;
	enabled_groups: number;
}

export interface RoutingMemberHealth {
	group_id: string;
	group_name: string;
	provider: string;
	model: string;
	weight: number;
	enabled: boolean;
	cooling: boolean;
	cooling_until?: string;
	reason?: string;
	failures?: number;
}

/** One server-sent frame from /api/routing/stream: the whole board state. */
export interface RoutingStreamPayload {
	groups: RoutingGroup[];
	overview: RoutingOverview;
	members_health: RoutingMemberHealth[];
}

export interface ModelNameAvailability {
	available: boolean;
	reason?: string;
	model_name?: string;
}

export function routingStrategyLabel(strategy: RoutingStrategy | string): string {
	switch (strategy) {
		case "ordered":
			return i18n.t("routingEngine.strategies.ordered", { ns: "models" });
		case "round_robin":
			return i18n.t("routingEngine.strategies.round_robin", { ns: "models" });
		case "random":
			return i18n.t("routingEngine.strategies.random", { ns: "models" });
		case "weighted":
			return i18n.t("routingEngine.strategies.weighted", { ns: "models" });
		default:
			return strategy;
	}
}

/** Short explanation shown under the strategy picker. */
export function routingStrategyHint(strategy: RoutingStrategy | string): string {
	switch (strategy) {
		case "ordered":
			return i18n.t("routingEngine.strategies.orderedHint", { ns: "models" });
		case "round_robin":
			return i18n.t("routingEngine.strategies.round_robinHint", { ns: "models" });
		case "random":
			return i18n.t("routingEngine.strategies.randomHint", { ns: "models" });
		case "weighted":
			return i18n.t("routingEngine.strategies.weightedHint", { ns: "models" });
		default:
			return "";
	}
}

/** Success rate as a percentage, or null when nothing has been routed yet. */
export function routingSuccessRate(stats: RoutingStats | undefined): number | null {
	if (!stats || stats.requests <= 0) return null;
	const rate = (stats.successes / stats.requests) * 100;
	return Math.max(0, Math.min(100, rate));
}

/** Sticky hit rate as a percentage, or null while no sticky lookup has happened. */
export function routingStickyHitRate(stats: RoutingStats | undefined): number | null {
	if (!stats) return null;
	const lookups = stats.sticky_hits + stats.sticky_misses;
	if (lookups <= 0) return null;
	return (stats.sticky_hits / lookups) * 100;
}

export function routingPercent(value: number | null): string {
	return value === null ? "—" : `${value.toFixed(1)}%`;
}
